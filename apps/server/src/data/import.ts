// Import (ADR-0063): a table of text, mapped to fields, converted on the server with the schema as the reader sees it,
// matched to existing records by a key column, and written as one batch with the caller's permissions (one Undo). A
// dry run makes the same checks, the batch included, and writes nothing.

import type pg from "pg";
import { isEntityRef, type EntityRef, type FieldDef } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { EntityTypeMeta, FieldMeta, LoadedSchema } from "../meta/meta.ts";
import { queryRecords, QueryError } from "./query.ts";
import { applyBatch, ConflictError, WriteError, type WriteOp } from "./write.ts";
import type { StoredRecord } from "./records.ts";

export const MAX_IMPORT_ROWS = 5000;
/** Rows described in the answer; the counts cover all of them. */
const MAX_ROWS_SHOWN = 500;
const NOT_IMPORTABLE = new Set(["file", "image"]);

export interface ImportInput {
  type: string;
  project?: number;
  /** A field key per column, or null to skip the column. */
  columns: Array<string | null>;
  rows: string[][];
  /** The field whose value finds the record a row updates. */
  match?: string;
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

export interface ImportResult {
  creates: number;
  updates: number;
  unchanged: number;
  errors: Array<{ row: number; column?: number; message: string }>;
  rows: ImportRow[];
  /** The transaction to undo, when written. */
  tx?: number;
}

/** A converted cell, or why it could not be. */
type Cell = { ok: true; value: unknown } | { ok: false; message: string };
const ok = (value: unknown): Cell => ({ ok: true, value });
const fail = (message: string): Cell => ({ ok: false, message });

/** Seconds from "90", "1h30m", "45m", "1:30:00". */
function duration(s: string): number | null {
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const clock = /^(\d+):([0-5]\d)(?::([0-5]\d))?$/.exec(s);
  if (clock) return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3] ?? 0);
  const m = /^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+(?:\.\d+)?)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?$/i.exec(s);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

/** Frames from "1001" or "HH:MM:SS:FF" (";" before the frames for drop frame is read the same) at `fps`. */
export function timecodeFrames(s: string, fps: number): number | null {
  if (/^\d+$/.test(s)) return Number(s);
  const m = /^(\d{1,2}):(\d{2}):(\d{2})[:;.](\d{2})$/.exec(s);
  if (!m) return null;
  const rate = Math.round(fps);
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * rate + Number(m[4]);
}

const list = (s: string) =>
  s
    .split(/[;,]/)
    .map((x) => x.trim())
    .filter(Boolean);

/** Choices of a choice or status field: key and label. */
function choicesOf(schema: LoadedSchema, f: FieldMeta): Array<{ key: string; label: string }> {
  if (f.def.type === "status") return (schema.statusLists.get(String(f.settings.statusList)) ?? { statuses: [] }).statuses.map((s) => ({ key: s.key, label: s.label }));
  const raw = Array.isArray(f.settings.choices) ? (f.settings.choices as Array<{ key?: unknown; label?: unknown }>) : [];
  return raw.filter((c) => typeof c?.key === "string").map((c) => ({ key: String(c.key), label: String(c.label ?? c.key) }));
}

function choice(schema: LoadedSchema, f: FieldMeta, s: string): string | null {
  const lower = s.toLowerCase();
  const found = choicesOf(schema, f).find((c) => c.key === s || c.key.toLowerCase() === lower || c.label.toLowerCase() === lower);
  return found && (f.def.values ?? []).includes(found.key) ? found.key : null;
}

/** Converts one cell for a field; links are only parsed here (`{ link }`), resolved later in bulk. */
function convert(schema: LoadedSchema, f: FieldMeta, text: string): Cell {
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
      const n = Number(s.replace(/\s/g, "").replace(",", "."));
      return Number.isFinite(n) ? ok(n) : fail(`"${s}" is not a number`);
    }
    case "duration": {
      const n = duration(s);
      return n === null ? fail(`"${s}" is not a duration (seconds, or like 1h30m)`) : ok(n);
    }
    case "timecode": {
      const n = timecodeFrames(s, Number(f.settings.fps ?? 24));
      return n === null ? fail(`"${s}" is not a frame count or a timecode HH:MM:SS:FF`) : ok(n);
    }
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) ? ok(s) : fail(`"${s}" is not a date like 2026-12-31`);
    case "datetime":
      return Number.isNaN(Date.parse(s)) || !/^\d{4}-\d{2}-\d{2}T/.test(s) ? fail(`"${s}" is not a date and time like 2026-12-31T09:00:00Z`) : ok(new Date(s).toISOString());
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
    case "tags":
      return ok(list(s));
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

const same = (a: unknown, b: unknown): boolean => {
  if (isEntityRef(a) && isEntityRef(b)) return a.type === b.type && a.id === b.id;
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
};

export async function importRecords(pool: pg.Pool, schema: LoadedSchema, access: Access, input: ImportInput): Promise<ImportResult> {
  const view = access.schema;
  const type = view.types.get(input.type);
  if (!type) throw new QueryError(`unknown entity type "${input.type}"`);
  if (input.rows.length > MAX_IMPORT_ROWS) throw new QueryError(`at most ${MAX_IMPORT_ROWS} rows at once`);
  if (type.projectScoped && input.project === undefined) throw new QueryError(`"${type.key}" is project-scoped: give the project to import into`);
  const project = type.projectScoped ? (input.project as number) : null;
  // The mapped columns: a field each, visible, importable, used once.
  const fields: Array<FieldMeta | null> = input.columns.map((key, i) => {
    if (key === null) return null;
    const f = type.fields.get(key);
    if (!f || f.builtin) throw new QueryError(`column ${i + 1}: "${type.key}" has no field "${key}" you may import`);
    if (NOT_IMPORTABLE.has(f.def.type)) throw new QueryError(`column ${i + 1}: ${f.label} is a ${f.def.type} field and cannot be imported`);
    if (project !== null && !view.fieldEnabledIn(project, type.key, key)) throw new QueryError(`column ${i + 1}: ${f.label} is switched off in this project`);
    return f;
  });
  const keys = fields.filter((f): f is FieldMeta => f !== null).map((f) => f.def.key);
  if (new Set(keys).size !== keys.length) throw new QueryError("each field may be mapped to one column");
  const matchCol = input.match === undefined ? -1 : input.columns.indexOf(input.match);
  if (input.match !== undefined && matchCol < 0) throw new QueryError(`the match field "${input.match}" is not mapped to a column`);

  const errors: ImportResult["errors"] = [];
  // Converted rows: field → value (links still as text).
  const converted = input.rows.map((cells, r) => {
    const out: Record<string, unknown> = {};
    fields.forEach((f, c) => {
      const text = cells[c] ?? "";
      if (!f || !text.trim()) return;
      const cell = convert(schema, f, text);
      if (cell.ok) out[f.def.key] = cell.value;
      else errors.push({ row: r, column: c, message: cell.message });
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
          const k = JSON.stringify(rec.fields[mf.def.key] ?? null);
          existing.set(k, [...(existing.get(k) ?? []), rec]);
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
  }

  const rows: ImportRow[] = [];
  const ops: WriteOp[] = [];
  const opRow: number[] = [];
  const failed = new Set(errors.map((e) => e.row));
  converted.forEach((values, r) => {
    if (failed.has(r)) return;
    let target: StoredRecord | null = null;
    if (matchCol >= 0) {
      const mf = fields[matchCol]!;
      if (values[mf.def.key] === undefined) {
        errors.push({ row: r, column: matchCol, message: `${mf.label} is empty: the row cannot be matched` });
        return;
      }
      const found = existing.get(JSON.stringify(values[mf.def.key])) ?? [];
      if (found.length > 1) {
        errors.push({ row: r, column: matchCol, message: `${found.length} records have this ${mf.label}` });
        return;
      }
      target = found[0] ?? null;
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
    if (before !== undefined) errors.push({ row: row.row, message: `this row updates the same record as row ${before + 1}` });
    else seen.set(row.id, row.row);
  }

  const result = (tx?: number): ImportResult => ({
    creates: rows.filter((x) => x.op === "create").length,
    updates: rows.filter((x) => x.op === "update").length,
    unchanged: rows.filter((x) => x.op === "unchanged").length,
    errors: errors.sort((a, b) => a.row - b.row || (a.column ?? -1) - (b.column ?? -1)),
    rows: rows.sort((a, b) => a.row - b.row).slice(0, MAX_ROWS_SHOWN),
    ...(tx !== undefined ? { tx } : {}),
  });
  if (errors.length || !ops.length) return result();
  // The batch itself (permissions, required fields, unique values), rolled back on a dry run.
  try {
    const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_IMPORT_ROWS, ...(input.timeZone ? { timeZone: input.timeZone } : {}), ...(input.dryRun ? { dryRun: true } : {}) });
    return result(input.dryRun ? undefined : (res.seq?.first ?? undefined));
  } catch (e) {
    if (e instanceof WriteError || e instanceof ConflictError) {
      const row = opRow[e.index] ?? 0;
      errors.push({ row, message: e instanceof ConflictError ? "the record changed meanwhile; check again" : e.message.replace(/^operation \d+(, )?/, "") });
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
  errors: ImportResult["errors"],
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
    const map = new Map<string, number[]>();
    byName.set(t, map);
    if (!target?.displayField) continue;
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
            errors.push({ row: r, column: c, message: `#${it.id}: name the type, like ${types[0]}:#${it.id}` });
            continue;
          }
          refs.push({ type: types[0]!, id: it.id });
          continue;
        }
        const hits = types.flatMap((t) => (byName.get(t)?.get(it.name!) ?? []).map((id) => ({ type: t, id })));
        if (hits.length === 1) refs.push(hits[0]!);
        else errors.push({ row: r, column: c, message: hits.length ? `${hits.length} records are named "${it.name}"` : `no record named "${it.name}"` });
      }
      values[f.def.key] = f.def.type === "entity" ? (refs[0] ?? null) : refs;
    }
  });
}
