// Duplicating records (plan "Gap audit 2026-12-22", stage p27): copies of the selected records of one type, created in
// one transaction and one journal transaction (one Undo), through the single write path (permissions, defaults,
// validation, journal, realtime).
//
// What a copy takes (ShotGrid, Airtable and Linear compared; recorded in docs/STATUS.md):
// - the fields the reader may see and may edit, as the original holds them, links included (a copy of a task waits for
//   the same upstream tasks and points at the same shot). Records linking to the original (its tasks, notes, versions)
//   are not copied: "Apply task template" makes tasks for the copies.
// - not built-in fields (id, dates, authors), query fields (computed), file and image fields (an upload belongs to one
//   record; a copy sharing it would be deleted with the original's), nor unique fields other than the display field;
// - fields the copy does not take get their defaults, as any new record does (ADR-0030); a required one without a
//   default makes the type one that cannot be duplicated by this reader, said as such;
// - links to records in the Trash are dropped (the write refuses them); "apply on create" templates run (ADR-0058);
// - a text display field gets a suffix (" (copy)"); when that field is unique, the first free " (copy N)" is taken.

import type pg from "pg";
import { FILE_TYPES } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { PROJECT_TYPE, type EntityTypeMeta, type FieldMeta, type LoadedSchema } from "../meta/meta.ts";
import { fieldValueExpr } from "../filter/compile.ts";
import { BulkError } from "./bulk.ts";
import { queryRecords } from "./query.ts";
import { autoTemplates } from "../tasks/templates.ts";
import { applyBatch, type WriteOp } from "./write.ts";

/**
 * The most records duplicated at once. Copying is for a handful to a sequence's worth of records; more is an import or
 * a template's job. 500 copies take about 0.45 s on a laptop (duplicate.test.ts), so the limit is about a second.
 */
export const MAX_DUPLICATE = 1000;

/** Display field types that take a suffix. */
const NAME_TYPES = new Set(["text", "longtext"]);
/** How many numbered names are tried for a unique display field before the write is left to refuse it. */
const MAX_NUMBER = 50;
const CHUNK = 1000;

export interface DuplicateInput {
  type: string;
  ids: number[];
  /** How many records the person saw selected; refused when the request names another number. */
  expectedCount?: number;
  /** Appended to a text display field (the client's language); default " (copy)". */
  suffix?: string;
  /** Used instead when the display field is unique and the name is taken; "{n}" is the number. Default " (copy {n})". */
  numbered?: string;
  /** Where a "today" default counts the date (ADR-0030); UTC when omitted. */
  timeZone?: string;
}

export interface DuplicateResult {
  /** Journal transaction of the copies (pass it to undo). */
  tx: number | null;
  matched: number;
  /** The copies' ids, in the order of `ids`. */
  ids: number[];
  /** Tasks made by "apply on create" templates, when any ran (ADR-0058). */
  templates?: unknown;
}

/** The fields a copy takes: the type's own, written by people, the reader may edit, not files, not unique. */
export function copiedFields(type: EntityTypeMeta, access: Access): FieldMeta[] {
  return [...type.fields.values()].filter(
    (f) => !f.builtin && f.storage.kind !== "query" && !FILE_TYPES.has(f.def.type) && (!f.unique || f.def.key === type.displayField) && access.canEditField(type.key, f.def.key),
  );
}

/** Creates a copy of each selected record, all or nothing, with the reader's permissions. */
export async function duplicateRecords(pool: pg.Pool, schema: LoadedSchema, access: Access, input: DuplicateInput): Promise<DuplicateResult> {
  const type = access.schema.types.get(input.type);
  if (!type) throw new BulkError(400, `unknown entity type "${input.type}"`);
  // A project carries its settings, team and pipeline: a new project copies them from another (ADR-0063).
  if (type.key === PROJECT_TYPE) throw new BulkError(400, "projects are not duplicated; create a project and copy its settings from this one");
  const ids = [...new Set(input.ids)];
  if (ids.length > MAX_DUPLICATE) throw new BulkError(400, `at most ${MAX_DUPLICATE} records are duplicated at once; this selection has ${ids.length}`);
  if (input.expectedCount !== undefined && input.expectedCount !== ids.length) throw new BulkError(409, `the selection holds ${ids.length} records, not ${input.expectedCount}`, { matched: ids.length });
  if (!ids.length) return { tx: null, matched: 0, ids: [] };

  // The originals as the reader sees them: a field they may not see is not in `fields`, so it is not copied.
  const found = new Map<number, { projectId: number | null; fields: Record<string, unknown> }>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const res = await queryRecords(pool, schema, { type: type.key, filter: { field: "id", op: "in", value: chunk }, limit: chunk.length }, access);
    for (const r of res.records) found.set(r.id, { projectId: r.projectId, fields: r.fields });
  }
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw new BulkError(409, `${missing.length} of the selected records no longer exist or are hidden from you (${missing.slice(0, 10).join(", ")})`, { missing });

  const fields = copiedFields(type, access);
  // A required field the copy cannot take and that has no default would refuse every copy, whatever the record holds.
  for (const f of type.fields.values()) {
    if (!f.required || f.builtin || fields.includes(f) || f.settings.default !== undefined) continue;
    throw new BulkError(400, `"${f.label}" is required and is not copied (${f.unique ? "its values are unique" : "you may not set it"}), so these records cannot be duplicated`, { notCopied: f.def.key });
  }
  const display = type.displayField ? type.fields.get(type.displayField) : undefined;
  const named = display && NAME_TYPES.has(display.def.type) && fields.includes(display) ? display : undefined;
  const suffix = input.suffix ?? " (copy)";
  const numbered = input.numbered ?? " (copy {n})";
  const names = named ? await copyNames(pool, schema, type, named, ids.map((id) => found.get(id)!), suffix, numbered) : [];

  const ops: WriteOp[] = ids.map((id, i) => {
    const original = found.get(id)!;
    const copy: Record<string, unknown> = {};
    for (const f of fields) {
      const key = f.def.key;
      if (!(key in original.fields)) continue;
      // A field switched off in the record's project is neither shown nor written there (ADR-0031).
      if (original.projectId !== null && !schema.fieldEnabledIn(original.projectId, type.key, key)) continue;
      copy[key] = original.fields[key];
    }
    if (named && names[i] !== undefined) copy[named.def.key] = names[i];
    else if (display?.unique) delete copy[display.def.key];
    if (type.projectScoped && original.projectId !== null) copy.project = { type: PROJECT_TYPE, id: original.projectId };
    return { op: "create", type: type.key, fields: copy };
  });
  await dropTrashedLinks(pool, schema, fields, ops);
  const auto = await autoTemplates(pool, schema, access, ops);
  const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_DUPLICATE, ...(input.timeZone ? { timeZone: input.timeZone } : {}), ...(auto ? { extend: auto.extension } : {}) });
  const made = auto && (auto.report.created || auto.report.skipped.length) ? { templates: auto.report } : {};
  return { tx: res.seq?.first ?? null, matched: ids.length, ids: res.records.slice(0, ids.length).map((r) => r.id), ...made };
}

/**
 * Removes from the copies' link fields the records in the Trash or gone: a link keeps its value while its record is in
 * the Trash (ADR-0076), and a new record may not link to one. A single link becomes empty.
 */
async function dropTrashedLinks(pool: pg.Pool, schema: LoadedSchema, fields: FieldMeta[], ops: WriteOp[]): Promise<void> {
  const links = fields.filter((f) => f.def.type === "entity" || f.def.type === "multi_entity");
  if (!links.length) return;
  const isRef = (v: unknown): v is { type: string; id: number } => v !== null && typeof v === "object" && typeof (v as { type?: unknown }).type === "string" && typeof (v as { id?: unknown }).id === "number";
  const wanted = new Map<string, Set<number>>();
  for (const op of ops) {
    if (op.op !== "create") continue;
    for (const f of links) for (const r of [op.fields[f.def.key]].flat()) if (isRef(r)) wanted.set(r.type, (wanted.get(r.type) ?? new Set()).add(r.id));
  }
  const live = new Set<string>();
  for (const [target, ids] of wanted) {
    const t = schema.types.get(target);
    if (!t) continue;
    const r = await pool.query(`SELECT id FROM "${t.table}" WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`, [[...ids]]);
    for (const row of r.rows) live.add(`${target}:${Number(row.id)}`);
  }
  for (const op of ops) {
    if (op.op !== "create") continue;
    for (const f of links) {
      const v = op.fields[f.def.key];
      if (Array.isArray(v)) op.fields[f.def.key] = v.filter((r) => !isRef(r) || live.has(`${r.type}:${r.id}`));
      else if (isRef(v) && !live.has(`${v.type}:${v.id}`)) op.fields[f.def.key] = null;
    }
  }
}

/**
 * The copies' names: the original's with the suffix. A unique display field takes the first numbered name that no live
 * record of its scope (the project, for project-scoped types) holds and no other copy of the batch took. An empty name
 * stays empty.
 */
async function copyNames(
  pool: pg.Pool,
  schema: LoadedSchema,
  type: EntityTypeMeta,
  field: FieldMeta,
  originals: Array<{ projectId: number | null; fields: Record<string, unknown> }>,
  suffix: string,
  numbered: string,
): Promise<Array<string | undefined>> {
  const candidates = (base: string): string[] => [base + suffix, ...Array.from({ length: MAX_NUMBER - 1 }, (_, i) => base + numbered.replaceAll("{n}", String(i + 2)))];
  const bases = originals.map((o) => {
    const v = o.fields[field.def.key];
    return typeof v === "string" && v !== "" ? v : undefined;
  });
  if (!field.unique) return bases.map((b) => (b === undefined ? undefined : b + suffix));

  // Names taken now, per scope, read once for every candidate of the batch.
  const scopeOf = (o: { projectId: number | null }) => (type.projectScoped ? String(o.projectId) : "");
  const wanted = new Map<string, Set<string>>();
  originals.forEach((o, i) => {
    const b = bases[i];
    if (b === undefined) return;
    const set = wanted.get(scopeOf(o)) ?? new Set<string>();
    for (const c of candidates(b)) set.add(c);
    wanted.set(scopeOf(o), set);
  });
  const { expr, cast } = fieldValueExpr(schema.storage, "t", type.key, field.def);
  const taken = new Map<string, Set<string>>();
  for (const [scope, set] of wanted) {
    const all = [...set];
    const got = new Set<string>();
    for (let i = 0; i < all.length; i += 10 * CHUNK) {
      const params: unknown[] = [all.slice(i, i + 10 * CHUNK)];
      let sql = `SELECT ${expr} AS v FROM "${type.table}" t WHERE t.deleted_at IS NULL AND ${expr} = ANY($1::${cast}[])`;
      if (type.projectScoped) {
        params.push(scope === "null" ? null : Number(scope));
        sql += " AND t.project_id IS NOT DISTINCT FROM $2";
      }
      for (const row of (await pool.query(sql, params)).rows) got.add(row.v as string);
    }
    taken.set(scope, got);
  }
  return originals.map((o, i) => {
    const b = bases[i];
    if (b === undefined) return undefined;
    const used = taken.get(scopeOf(o))!;
    const name = candidates(b).find((c) => !used.has(c)) ?? b + suffix;
    used.add(name);
    return name;
  });
}
