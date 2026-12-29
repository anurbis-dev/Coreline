// Import (ADR-0063): a table of text, mapped to fields, converted on the server with the schema as the reader sees it,
// matched to existing records by a key column, and written as one batch with the caller's permissions (one Undo). A
// dry run makes the same checks, the batch included, and writes nothing.

import { allNames, type Names } from "@coreline/shared";
import type pg from "pg";
import { isEntityRef, parseDuration, tcToFrames, type EntityRef, type FieldDef } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { EntityTypeMeta, FieldMeta, LoadedSchema } from "../meta/meta.ts";
import { queryRecords, QueryError } from "./query.ts";
import { applyBatch, ConflictError, refusalOf, WriteError, type RefusalCode, type WriteOp } from "./write.ts";
import { canonical, type StoredRecord } from "./records.ts";

export const MAX_IMPORT_ROWS = 5000;
/** Rows described in the answer; the counts cover all of them. */
const MAX_ROWS_SHOWN = 500;
/** Refused cells described in the answer (ADR-0085); `errorsTotal` and `refusedRows` count all of them. */
const MAX_ERRORS_SHOWN = 1000;
const NOT_IMPORTABLE = new Set(["file", "image", "date_ranges", "link_terms"]);
/** The match key that maps a column of record ids (ADR-0083). */
const ID = "id";

export interface ImportInput {
  type: string;
  project?: number;
  /** A field key per column, or null to skip the column. */
  columns: Array<string | null>;
  rows: string[][];
  /**
   * The field whose value finds the record a row updates. "id" (ADR-0083: paste into the grid) maps a column of
   * record ids: every row then updates the record with that id and no row creates one.
   */
  match?: string;
  /** What an empty cell means: left as it is (the default), or cleared (a paste of empty cells, ADR-0083). */
  blanks?: "skip" | "clear";
  dryRun?: boolean;
  timeZone?: string;
}

export interface ImportRow {
  row: number;
  op: "create" | "update" | "unchanged";
  id?: number;
  /** Fields set: on an update [before, after], on a create [null, value]. */
  changes: Record<string, [unknown, unknown]>;
}

export interface ImportError {
  row: number;
  column?: number;
  /** Why, as a stable code a client can translate (ADR-0085); "invalid" for text that is not a value of the field. */
  code: RefusalCode;
  message: string;
}

export interface ImportResult {
  creates: number;
  updates: number;
  unchanged: number;
  /** Refused cells and rows, in row order; the first MAX_ERRORS_SHOWN. A dry run lists every refusal (ADR-0085). */
  errors: ImportError[];
  /** How many errors in all, and every row they refuse (row numbers, also past the described errors). */
  errorsTotal: number;
  refusedRows: number[];
  rows: ImportRow[];
  /** The transaction to undo, when written. */
  tx?: number;
}

/** A converted cell, or why it could not be. */
type Cell = { ok: true; value: unknown } | { ok: false; message: string };
const ok = (value: unknown): Cell => ({ ok: true, value });
const fail = (message: string): Cell => ({ ok: false, message });

/** Frames from "1001" or "HH:MM:SS:FF" at `fps`; ";" before the frames is drop frame, as in an EDL (shared `tcToFrames`). */
export function timecodeFrames(s: string, fps: number): number | null {
  if (/^\d+$/.test(s)) return Number(s);
  const tc = /^\d:/.test(s) ? `0${s}` : s;
  return /^\d{2}:\d{2}:\d{2}[:;.]\d{2}$/.test(tc) ? tcToFrames(tc, fps) : null;
}

/**
 * A number as spreadsheets write it: "1001", "1.5", "1,5", "1 001", "1,001.5", "1.001,5". A lone comma followed by
 * exactly three digits ("1,001") could be either a thousands or a decimal separator, so it is refused, not guessed.
 */
export function parseNumber(text: string): number | null {
  const s = text.replace(/[\s\u00a0']/g, "");
  let n: string;
  if (s.includes(",") && s.includes(".")) n = s.lastIndexOf(",") > s.lastIndexOf(".") ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  else if (s.includes(",")) {
    if ((s.match(/,/g) ?? []).length > 1) n = /^-?\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, "") : "x";
    else n = /,\d{3}$/.test(s) ? "x" : s.replace(",", ".");
  } else n = s;
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(n)) return null;
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}

/** An ISO date and time to an instant: with its own offset, else read in `timeZone`; null without either. */
export function parseDateTime(s: string, timeZone: string | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi, sec] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0)) as [number, number, number, number, number, number];
  const ms = Number((m[7] ?? "0").padEnd(3, "0"));
  const wall = Date.UTC(y, mo - 1, d, h, mi, sec, ms);
  const back = new Date(wall);
  if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || sec > 59) return null;
  if (m[8]) {
    if (/^z$/i.test(m[8])) return back.toISOString();
    const off = /^([+-])(\d{2}):?(\d{2})$/.exec(m[8])!;
    return new Date(wall - (off[1] === "-" ? -1 : 1) * (Number(off[2]) * 60 + Number(off[3])) * 60000).toISOString();
  }
  if (!timeZone) return null;
  // The zone's offset at that wall time: guess, then correct by what the zone shows (twice, for offset changes).
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  let t = wall;
  for (let i = 0; i < 2; i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]));
    t -= Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!, ms) - wall;
  }
  return new Date(t).toISOString();
}

const list = (s: string) =>
  s
    .split(/[;,]/)
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * Choices of a choice or status field: key and every name, the reader's, the stored one and each translation (ADR-0119),
 * so a file in any language imports (enum and multi_enum keep them in `settings.values`).
 */
function choicesOf(schema: LoadedSchema, f: FieldMeta): Array<{ key: string; names: string[] }> {
  type Raw = { key?: unknown; label?: unknown; primaryLabel?: unknown; names?: Names };
  const raw: Raw[] =
    f.def.type === "status"
      ? (schema.statusLists.get(String(f.settings.statusList))?.statuses ?? [])
      : Array.isArray(f.settings.values)
        ? (f.settings.values as Raw[])
        : [];
  return raw
    .filter((c) => typeof c?.key === "string")
    .map((c) => ({ key: String(c.key), names: [String(c.label ?? c.key), ...allNames(String(c.primaryLabel ?? c.label ?? c.key), c.names)].map((n) => n.toLowerCase()) }));
}

function choice(schema: LoadedSchema, f: FieldMeta, s: string): string | null {
  const lower = s.toLowerCase();
  const found = choicesOf(schema, f).find((c) => c.key === s || c.key.toLowerCase() === lower || c.names.includes(lower));
  return found && (f.def.values ?? []).includes(found.key) ? found.key : null;
}

/** Converts one cell for a field; links are only parsed here (`{ link }`), resolved later in bulk. */
function convert(schema: LoadedSchema, f: FieldMeta, text: string, timeZone: string | undefined): Cell {
  const s = text.trim();
  const def: FieldDef = f.def;
  switch (def.type) {
    case "text":
    case "longtext":
    case "url":
    case "email":
    case "color":
      return ok(def.type === "longtext" ? text : s);
    case "number":
    case "percent":
    case "currency": {
      const n = parseNumber(s);
      return n !== null ? ok(n) : fail(/^-?\d+,\d{3}$/.test(s.replace(/\s/g, "")) ? `"${s}" could be a thousand or a fraction: write it without the comma, or with a point` : `"${s}" is not a number`);
    }
    case "duration": {
      // The shared parser (packages/shared/src/duration.ts): a plain number is seconds, as the export writes them, and
      // a value is kept exact, so a stored fraction written back (fill down, paste, CSV) does not change.
      const n = parseDuration(s, { whole: false });
      return n === null ? fail(`"${s}" is not a duration (seconds, or like 1h 30m)`) : ok(n);
    }
    case "timecode": {
      const n = timecodeFrames(s, Number(f.settings.fps ?? 24));
      return n === null ? fail(`"${s}" is not a frame count or a timecode HH:MM:SS:FF`) : ok(n);
    }
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) ? ok(s) : fail(`"${s}" is not a date like 2026-12-31`);
    case "datetime": {
      const iso = parseDateTime(s, timeZone);
      if (iso) return ok(iso);
      return fail(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/i.test(s) ? `"${s}" has no time zone: add one (Z, +03:00) or import with a time zone` : `"${s}" is not a date and time like 2026-12-31T09:00:00Z`);
    }
    case "checkbox": {
      const v = s.toLowerCase();
      if (["yes", "true", "1", "x", "y"].includes(v)) return ok(true);
      if (["no", "false", "0", "n"].includes(v)) return ok(false);
      return fail(`"${s}" is not yes or no`);
    }
    case "enum":
    case "status": {
      const key = choice(schema, f, s);
      return key === null ? fail(`"${s}" is not a choice of ${f.label}`) : ok(key);
    }
    case "multi_enum": {
      const keys = list(s).map((x) => [x, choice(schema, f, x)] as const);
      const bad = keys.find(([, k]) => k === null);
      return bad ? fail(`"${bad[0]}" is not a choice of ${f.label}`) : ok(keys.map(([, k]) => k));
    }
    case "tags": {
      // A JSON list keeps tags holding a comma or a semicolon whole (the grid's exact values, ADR-0083).
      if (s.startsWith("[")) {
        try {
          const v: unknown = JSON.parse(s);
          if (Array.isArray(v) && v.every((x) => typeof x === "string")) return ok(v.map((x) => x.trim()).filter(Boolean));
        } catch {
          // Not JSON: a list as written.
        }
      }
      return ok(list(s));
    }
    case "entity":
      return ok({ link: s });
    case "multi_entity":
      return ok({ links: list(s) });
  }
  return fail(`${f.label} cannot be imported`);
}

/** "#12", "shot:#12", "shot:sh010" or "sh010": the target type (when named) and the id or display value. */
function parseLink(s: string, targets: readonly string[]): { type: string | null; id?: number; name?: string } {
  const typed = /^([a-z][a-z0-9_]*):(.+)$/.exec(s);
  const type = typed && targets.includes(typed[1]!) ? typed[1]! : null;
  const rest = type ? typed![2]!.trim() : s;
  const id = /^#(\d+)$/.exec(rest);
  return id ? { type, id: Number(id[1]) } : { type, name: rest };
}

/** Equal stored values: references by type and id, objects whatever their key order (jsonb keeps its own). */
const same = (a: unknown, b: unknown): boolean => {
  if (isEntityRef(a) && isEntityRef(b)) return a.type === b.type && a.id === b.id;
  return canonical(a ?? null) === canonical(b ?? null);
};

export async function importRecords(pool: pg.Pool, schema: LoadedSchema, access: Access, input: ImportInput): Promise<ImportResult> {
  const view = access.schema;
  const type = view.types.get(input.type);
  if (!type) throw new QueryError(`unknown entity type "${input.type}"`);
  if (input.rows.length > MAX_IMPORT_ROWS) throw new QueryError(`at most ${MAX_IMPORT_ROWS} rows at once`);
  if (type.projectScoped && input.project === undefined) throw new QueryError(`"${type.key}" is project-scoped: give the project to import into`);
  const project = type.projectScoped ? (input.project as number) : null;
  // The mapped columns: a field each, visible, importable, used once.
  const byId = input.match === ID;
  const idCol = byId ? input.columns.indexOf(ID) : -1;
  if (byId && idCol < 0) throw new QueryError(`the match field "${ID}" is not mapped to a column`);
  if (byId && input.columns.filter((c) => c === ID).length > 1) throw new QueryError("each field may be mapped to one column");
  const clear = input.blanks === "clear";
  const fields: Array<FieldMeta | null> = input.columns.map((key, i) => {
    if (key === null || (byId && i === idCol)) return null;
    const f = type.fields.get(key);
    if (!f || f.builtin) throw new QueryError(`column ${i + 1}: "${type.key}" has no field "${key}" you may import`);
    if (NOT_IMPORTABLE.has(f.def.type)) throw new QueryError(`column ${i + 1}: ${f.label} is a ${f.def.type} field and cannot be imported`);
    if (project !== null && !view.fieldEnabledIn(project, type.key, key)) throw new QueryError(`column ${i + 1}: ${f.label} is switched off in this project`);
    return f;
  });
  const keys = fields.filter((f): f is FieldMeta => f !== null).map((f) => f.def.key);
  if (new Set(keys).size !== keys.length) throw new QueryError("each field may be mapped to one column");
  const matchCol = input.match === undefined || byId ? -1 : input.columns.indexOf(input.match);
  if (input.match !== undefined && !byId && matchCol < 0) throw new QueryError(`the match field "${input.match}" is not mapped to a column`);

  const errors: ImportError[] = [];
  // Converted rows: field → value (links still as text).
  const converted = input.rows.map((cells, r) => {
    const out: Record<string, unknown> = {};
    fields.forEach((f, c) => {
      const text = cells[c] ?? "";
      if (!f) return;
      if (!text.trim()) {
        // Lists too: the write stores an empty list as no value. The match column is never cleared: an empty key is
        // a row that cannot be matched.
        if (clear && c !== matchCol) out[f.def.key] = null;
        return;
      }
      const cell = convert(schema, f, text, input.timeZone);
      if (cell.ok) out[f.def.key] = cell.value;
      else errors.push({ row: r + 1, column: c + 1, code: "invalid", message: cell.message });
    });
    return out;
  });

  // Links by name or id, resolved in one query per target type.
  await resolveLinks(pool, view, access, type, project, fields, converted, errors);

  // The records rows update: by the match field's value, among live records of the type (in the project).
  const existing = new Map<string, StoredRecord[]>();
  if (matchCol >= 0) {
    const mf = fields[matchCol]!;
    const values = [...new Set(converted.map((r) => r[mf.def.key]).filter((v) => v !== undefined))];
    for (let i = 0; i < values.length; i += 1000) {
      const chunk = values.slice(i, i + 1000);
      const filter = { and: [{ field: mf.def.key, op: "in", value: chunk }, ...(project !== null ? [{ field: "project", op: "is", value: { type: "project", id: project } }] : [])] };
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof queryRecords>> = await queryRecords(pool, view, { type: type.key, filter, limit: 1000, cursor }, access);
        for (const rec of page.records) {
          const k = canonical(rec.fields[mf.def.key] ?? null);
          existing.set(k, [...(existing.get(k) ?? []), rec]);
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
  }

  // Records by id (ADR-0083), among live records of the type the reader may see (in the project).
  const byIdFound = new Map<number, StoredRecord>();
  const rowIds: Array<number | null> = [];
  if (byId) {
    input.rows.forEach((cells, i) => {
      const text = (cells[idCol] ?? "").trim().replace(/^#/, "");
      const id = /^\d{1,15}$/.test(text) ? Number(text) : null;
      rowIds.push(id);
      if (id === null && (cells ?? []).some((c) => c.trim())) errors.push({ row: i + 1, column: idCol + 1, code: "invalid", message: text ? `"${text}" is not a record id` : "the record id is empty" });
    });
    const wanted = [...new Set(rowIds.filter((id): id is number => id !== null))];
    for (let i = 0; i < wanted.length; i += 1000) {
      const chunk = wanted.slice(i, i + 1000);
      const filter = { and: [{ field: "id", op: "in", value: chunk }, ...(project !== null ? [{ field: "project", op: "is", value: { type: "project", id: project } }] : [])] };
      const page = await queryRecords(pool, view, { type: type.key, filter, limit: chunk.length }, access);
      for (const rec of page.records) byIdFound.set(rec.id, rec);
    }
  }

  const rows: ImportRow[] = [];
  const ops: WriteOp[] = [];
  const opRow: number[] = [];
  const failed = new Set(errors.map((e) => e.row));
  // Rows that would create a record with the same match value: the second would be a duplicate.
  const creating = new Map<string, number>();
  converted.forEach((values, i) => {
    const r = i + 1;
    // A blank line (a spreadsheet's trailing rows) is no record.
    if (failed.has(r) || (input.rows[i] ?? []).every((c) => !c.trim())) return;
    let target: StoredRecord | null = null;
    if (byId) {
      const id = rowIds[i];
      if (id === null || id === undefined) return;
      target = byIdFound.get(id) ?? null;
      if (!target) {
        errors.push({ row: r, column: idCol + 1, code: "not_found", message: `record #${id} is not there or you may not see it` });
        return;
      }
    } else if (matchCol >= 0) {
      const mf = fields[matchCol]!;
      if (values[mf.def.key] === undefined) {
        errors.push({ row: r, column: matchCol + 1, code: "invalid", message: `${mf.label} is empty: the row cannot be matched` });
        return;
      }
      const key = canonical(values[mf.def.key]);
      const found = existing.get(key) ?? [];
      if (found.length > 1) {
        errors.push({ row: r, column: matchCol + 1, code: "invalid", message: `${found.length} records have this ${mf.label}` });
        return;
      }
      target = found[0] ?? null;
      if (!target) {
        const first = creating.get(key);
        if (first !== undefined) {
          errors.push({ row: r, column: matchCol + 1, code: "invalid", message: `row ${first} has the same ${mf.label}` });
          return;
        }
        creating.set(key, r);
      }
    }
    if (target) {
      const changes: Record<string, [unknown, unknown]> = {};
      for (const [k, v] of Object.entries(values)) if (!same(target.fields[k], v)) changes[k] = [target.fields[k] ?? null, v];
      if (!Object.keys(changes).length) {
        rows.push({ row: r, op: "unchanged", id: target.id, changes });
        return;
      }
      ops.push({ op: "update", type: type.key, id: target.id, version: target.version, fields: Object.fromEntries(Object.entries(changes).map(([k, [, v]]) => [k, v])) });
      opRow.push(r);
      rows.push({ row: r, op: "update", id: target.id, changes });
    } else {
      ops.push({ op: "create", type: type.key, fields: { ...values, ...(project !== null ? { project: { type: "project", id: project } } : {}) } });
      opRow.push(r);
      rows.push({ row: r, op: "create", changes: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, [null, v]])) });
    }
  });
  // Two rows updating one record: the second would see the first's version as stale.
  const seen = new Map<number, number>();
  for (const row of rows) {
    if (row.op !== "update" || row.id === undefined) continue;
    const before = seen.get(row.id);
    if (before !== undefined) errors.push({ row: row.row, code: "invalid", message: `this row updates the same record as row ${before}` });
    else seen.set(row.id, row.row);
  }

  const result = (tx?: number): ImportResult => {
    errors.sort((a, b) => a.row - b.row || (a.column ?? -1) - (b.column ?? -1));
    // Counts of the rows that would go through: a row the write path refused is counted among the errors only.
    const refused = new Set(errors.map((e) => e.row));
    const count = (op: ImportRow["op"]) => rows.filter((x) => x.op === op && !refused.has(x.row)).length;
    return {
      creates: count("create"),
      updates: count("update"),
      unchanged: count("unchanged"),
      errors: errors.slice(0, MAX_ERRORS_SHOWN),
      errorsTotal: errors.length,
      refusedRows: [...new Set(errors.map((e) => e.row))],
      rows: rows.sort((a, b) => a.row - b.row).slice(0, MAX_ROWS_SHOWN),
      ...(tx !== undefined ? { tx } : {}),
    };
  };
  const batchOptions = { maxOps: MAX_IMPORT_ROWS, ...(input.timeZone ? { timeZone: input.timeZone } : {}) };
  if (input.dryRun) {
    // Every refusal (ADR-0085): the rows whose cells passed are checked by the write path too, each on its own.
    const refusedRows = new Set(errors.map((e) => e.row));
    const keep = ops.map((_, i) => i).filter((i) => !refusedRows.has(opRow[i]!));
    if (!keep.length) return result();
    const res = await applyBatch(pool, schema, access.user.id, keep.map((i) => ops[i]!), access, { ...batchOptions, collect: true });
    for (const r of res.refused ?? []) {
      const column = r.field ? input.columns.indexOf(r.field) : -1;
      errors.push({ row: opRow[keep[r.index]!]!, ...(column >= 0 ? { column: column + 1 } : {}), code: r.code, message: r.message });
    }
    return result();
  }
  if (errors.length || !ops.length) return result();
  // The batch itself (permissions, required fields, unique values): all or nothing.
  try {
    const res = await applyBatch(pool, schema, access.user.id, ops, access, batchOptions);
    return result(res.seq?.first ?? undefined);
  } catch (e) {
    if (e instanceof WriteError || e instanceof ConflictError) {
      const row = opRow[e.index] ?? 1;
      const r = refusalOf(e.index, e);
      const column = r.field ? input.columns.indexOf(r.field) : -1;
      errors.push({ row, ...(column >= 0 ? { column: column + 1 } : {}), code: r.code, message: e instanceof ConflictError ? "the record changed meanwhile; check again" : r.message });
      return result();
    }
    throw e;
  }
}

/**
 * Replaces `{ link }` / `{ links }` cells with references: "#id" as given (the batch checks it exists and is visible),
 * names looked up by the target's display field, in the project for project-scoped targets.
 */
async function resolveLinks(
  pool: pg.Pool,
  view: LoadedSchema,
  access: Access,
  type: EntityTypeMeta,
  project: number | null,
  fields: Array<FieldMeta | null>,
  rows: Array<Record<string, unknown>>,
  errors: ImportError[],
): Promise<void> {
  // Names wanted per target type.
  const wanted = new Map<string, Set<string>>();
  const parsed = new Map<string, Array<{ type: string | null; id?: number; name?: string }>>();
  const linkFields = fields.map((f, c) => ({ f, c })).filter((x): x is { f: FieldMeta; c: number } => !!x.f && (x.f.def.type === "entity" || x.f.def.type === "multi_entity"));
  rows.forEach((values, r) => {
    for (const { f } of linkFields) {
      const v = values[f.def.key] as { link?: string; links?: string[] } | undefined;
      if (!v) continue;
      const items = (v.link !== undefined ? [v.link] : (v.links ?? [])).map((s) => parseLink(s, f.def.targets ?? []));
      parsed.set(`${r}:${f.def.key}`, items);
      for (const it of items) {
        if (it.name === undefined) continue;
        for (const t of it.type ? [it.type] : (f.def.targets ?? [])) wanted.set(t, (wanted.get(t) ?? new Set()).add(it.name));
      }
    }
  });
  const byName = new Map<string, Map<string, number[]>>();
  for (const [t, names] of wanted) {
    const target = view.types.get(t);
    // Names are looked up only among types the caller may read, and records of a project only within one.
    if (!target?.displayField || access.rows(t, "view") === "deny" || (target.projectScoped && project === null)) continue;
    const map = new Map<string, number[]>();
    byName.set(t, map);
    const all = [...names];
    for (let i = 0; i < all.length; i += 1000) {
      const filter = {
        and: [{ field: target.displayField, op: "in", value: all.slice(i, i + 1000) }, ...(target.projectScoped && project !== null ? [{ field: "project", op: "is", value: { type: "project", id: project } }] : [])],
      };
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof queryRecords>> = await queryRecords(pool, view, { type: t, filter, limit: 1000, cursor }, access);
        for (const rec of page.records) {
          const name = String(rec.fields[target.displayField] ?? "");
          map.set(name, [...(map.get(name) ?? []), rec.id]);
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
  }
  rows.forEach((values, r) => {
    for (const { f, c } of linkFields) {
      const items = parsed.get(`${r}:${f.def.key}`);
      if (!items) continue;
      const refs: EntityRef[] = [];
      for (const it of items) {
        const types = it.type ? [it.type] : (f.def.targets ?? []);
        if (it.id !== undefined) {
          if (types.length !== 1) {
            errors.push({ row: r + 1, column: c + 1, code: "invalid", message: `#${it.id}: name the type, like ${types[0]}:#${it.id}` });
            continue;
          }
          refs.push({ type: types[0]!, id: it.id });
          continue;
        }
        const named = types.filter((t) => byName.has(t));
        const hits = named.flatMap((t) => (byName.get(t)!.get(it.name!) ?? []).map((id) => ({ type: t, id })));
        if (hits.length === 1) refs.push(hits[0]!);
        else if (!hits.length && !named.length && types.some((t) => view.types.get(t)?.projectScoped && project === null))
          errors.push({ row: r + 1, column: c + 1, code: "invalid", message: `"${it.name}" is in a project: give it as ${types[0]}:#id` });
        else errors.push({ row: r + 1, column: c + 1, code: "invalid", message: hits.length ? `${hits.length} records are named "${it.name}"` : `no record named "${it.name}"` });
      }
      values[f.def.key] = f.def.type === "entity" ? (refs[0] ?? null) : refs;
    }
  });
}
