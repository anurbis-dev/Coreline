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
// - nor a container's client site flag (ADR-0098): a copy starts off the client site, so a working copy of a client
//   playlist never shows its new versions to clients by accident;
// - links to records in the Trash are dropped (the write refuses them); "apply on create" templates run (ADR-0058);
// - a text display field gets a suffix (" (copy)"); when that field is unique, the first free " (copy N)" is taken.
//
// With related records (ADR-0086, "Duplicate with tasks"): records of other types linked under the selected ones
// through a single link field (`with: [{ type, link }]`) are copied in the same batch, their link re-pointed to the
// parent's copy; links among the copies (dependencies, link terms) are re-pointed to the copies or dropped
// (`keepLinks`); `reset` leaves status, date and people fields to their defaults.

import type pg from "pg";
import { FILE_TYPES } from "@coreline/shared";
import { PermissionError, type Access } from "../auth/permissions.ts";
import { PROJECT_TYPE, type EntityTypeMeta, type FieldMeta, type LoadedSchema } from "../meta/meta.ts";
import { fieldValueExpr } from "../filter/compile.ts";
import { BulkError } from "./bulk.ts";
import { countRecords, MAX_LIMIT, queryRecords } from "./query.ts";
import { autoTemplates, templateModel } from "../tasks/templates.ts";
import { isTasksModel } from "../tasks/model.ts";
import { applyBatch, WriteError, type WriteOp } from "./write.ts";
import { loadSettings } from "../settings.ts";
import { resolveSharing } from "../clients/config.ts";

/**
 * The most records duplicated at once. Copying is for a handful to a sequence's worth of records; more is an import or
 * a template's job. 500 copies take about 0.45 s on a laptop (duplicate.test.ts), so the limit is about a second.
 */
export const MAX_DUPLICATE = 1000;

/**
 * The most copies one request makes, related records included (ADR-0086). One shot with 500 tasks takes well under a
 * second (duplicate.test.ts); 5,000 copies are one journal burst inside the catch-up budget (10,000 events in 2 s).
 */
export const MAX_DUPLICATE_TOTAL = 5000;
/** The most related pairs one request names. */
export const MAX_WITH = 10;
/** Groups of fields `reset` leaves to their defaults on the copies. */
export const RESET_GROUPS = ["status", "dates", "people"] as const;
export type ResetGroup = (typeof RESET_GROUPS)[number];

/** Records of `type` whose single link field `link` points at a selected record (ADR-0086). */
export interface RelatedPair {
  type: string;
  link: string;
}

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
  /** Related records copied with the selection (ADR-0086). */
  with?: RelatedPair[];
  /** Links from a related copy to another copied original point at its copy (default); false drops them. */
  keepLinks?: boolean;
  /** Field groups the copies take defaults for instead of the originals' values. */
  reset?: ResetGroup[];
}

export interface DuplicateResult {
  /** Journal transaction of the copies (pass it to undo). */
  tx: number | null;
  matched: number;
  /** The copies' ids, in the order of `ids`. */
  ids: number[];
  /** Tasks made by "apply on create" templates, when any ran (ADR-0058). */
  templates?: unknown;
  /** With related records: how many copies of each related type were made. */
  related?: Record<string, number>;
}

/** One record to copy: a selected one, or a related one under the selected record at `parent`. */
interface Original {
  type: EntityTypeMeta;
  id: number;
  projectId: number | null;
  fields: Record<string, unknown>;
  parent?: { index: number; link: string };
}

/** The fields a copy takes: the type's own, written by people, the reader may edit, not files, not unique. */
export function copiedFields(type: EntityTypeMeta, access: Access): FieldMeta[] {
  return [...type.fields.values()].filter(
    (f) => !f.builtin && !f.def.computed && !FILE_TYPES.has(f.def.type) && (!f.unique || f.def.key === type.displayField) && access.canEditField(type.key, f.def.key),
  );
}

/**
 * The related pairs the reader may copy under records of `parent` (ADR-0086): types they see and may create records of,
 * through a single link field they may see and edit that may point at `parent`. Never projects.
 */
export function relatedPairs(access: Access, parent: EntityTypeMeta): RelatedPair[] {
  const out: RelatedPair[] = [];
  if (parent.key === PROJECT_TYPE) return out;
  for (const t of access.schema.types.values()) {
    if (t.key === PROJECT_TYPE || access.rows(t.key, "create") === "deny") continue;
    for (const f of t.fields.values()) {
      if (f.builtin || f.def.type !== "entity" || f.def.computed || !(f.def.targets ?? []).includes(parent.key) || !access.canEditField(t.key, f.def.key)) continue;
      out.push({ type: t.key, link: f.def.key });
    }
  }
  return out;
}

/** The filter of the records of a pair under the given records. */
const underFilter = (pair: RelatedPair, parent: string, ids: readonly number[]) => ({ field: pair.link, op: "in", value: ids.map((id) => ({ type: parent, id })) });

/** The pairs the reader may copy with the selection, with how many records each holds under it (the dialog's list). */
export async function relatedCounts(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  input: { type: string; ids: number[] },
): Promise<{ related: Array<RelatedPair & { count: number; suggested?: true }> }> {
  const type = access.schema.types.get(input.type);
  if (!type) throw new BulkError(400, `unknown entity type "${input.type}"`);
  const ids = [...new Set(input.ids)];
  if (ids.length > MAX_DUPLICATE) throw new BulkError(400, `at most ${MAX_DUPLICATE} records are duplicated at once; this selection has ${ids.length}`);
  const visible = new Set<number>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    for (const r of (await queryRecords(pool, schema, { type: type.key, filter: { field: "id", op: "in", value: chunk }, limit: chunk.length }, access)).records) visible.add(r.id);
  }
  const missing = ids.filter((id) => !visible.has(id));
  if (missing.length) throw new BulkError(409, `${missing.length} of the selected records no longer exist or are hidden from you (${missing.slice(0, 10).join(", ")})`, { missing });
  const pairs = relatedPairs(access, type);
  // The task model's link (ADR-0058) is the pair a dialog checks first: "Duplicate with tasks".
  const model = pairs.length ? (await pool.query("SELECT value FROM settings WHERE key = 'tasks.model'")).rows[0]?.value : null;
  const tasks = isTasksModel(model) ? { type: model.type, link: model.link } : null;
  const related: Array<RelatedPair & { count: number; suggested?: true }> = [];
  for (const pair of pairs) {
    const count = ids.length ? await countRecords(pool, schema, { type: pair.type, filter: underFilter(pair, type.key, ids) }, access) : 0;
    related.push({ ...pair, count, ...(tasks && tasks.type === pair.type && tasks.link === pair.link ? { suggested: true as const } : {}) });
  }
  return { related };
}

/** Creates a copy of each selected record, and of the related records asked for, all or nothing, with the reader's permissions. */
export async function duplicateRecords(pool: pg.Pool, schema: LoadedSchema, access: Access, input: DuplicateInput): Promise<DuplicateResult> {
  const type = access.schema.types.get(input.type);
  if (!type) throw new BulkError(400, `unknown entity type "${input.type}"`);
  // A project carries its settings, team and pipeline: a new project copies them from another (ADR-0063).
  if (type.key === PROJECT_TYPE) throw new BulkError(400, "projects are not duplicated; create a project and copy its settings from this one");
  const ids = [...new Set(input.ids)];
  if (ids.length > MAX_DUPLICATE) throw new BulkError(400, `at most ${MAX_DUPLICATE} records are duplicated at once; this selection has ${ids.length}`);
  if (input.expectedCount !== undefined && input.expectedCount !== ids.length) throw new BulkError(409, `the selection holds ${ids.length} records, not ${input.expectedCount}`, { matched: ids.length });
  const pairs = checkPairs(access, type, input.with ?? []);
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
  const originals: Original[] = ids.map((id) => ({ type, id, ...found.get(id)! }));
  const related = pairs.length ? await relatedOriginals(pool, schema, access, type, ids, pairs) : [];

  // What each type's copies take: the reader's copiable fields, less the groups reset to their defaults.
  const people = input.reset?.includes("people") ? await personTypes(pool) : new Set<string>();
  const sharing = resolveSharing(schema, (await loadSettings(pool))["client.sharing"]);
  const fieldsOf = new Map<string, FieldMeta[]>();
  for (const t of [type, ...pairs.map((p) => access.schema.types.get(p.type)!)]) {
    if (fieldsOf.has(t.key)) continue;
    const fields = copiedFields(t, access);
    // A required field the copy cannot take and that has no default would refuse every copy, whatever the record holds.
    for (const f of t.fields.values()) {
      if (!f.required || f.builtin || fields.includes(f) || f.settings.default !== undefined) continue;
      const why = f.unique ? "its values are unique" : "you may not set it";
      if (t === type) throw new BulkError(400, `"${f.label}" is required and is not copied (${why}), so these records cannot be duplicated`, { notCopied: f.def.key });
      throw new BulkError(400, `"${f.label}" of ${t.label} is required and is not copied (${why}), so these ${t.label} records cannot be copied with them`, { notCopied: f.def.key, notCopiedType: t.key });
    }
    const flag = sharing.containers.get(t.key)?.flag;
    fieldsOf.set(t.key, fields.filter((f) => !resetField(f, input.reset ?? [], people) && f.def.key !== flag));
  }

  const suffix = input.suffix ?? " (copy)";
  const numbered = input.numbered ?? " (copy {n})";
  const names = await nameCopies(pool, schema, [...originals, ...related], fieldsOf, (o) => (o.parent ? "unique" : "always"), suffix, numbered);
  const copyOf = (o: Original, i: number): Record<string, unknown> => {
    const t = o.type;
    const copy: Record<string, unknown> = {};
    for (const f of fieldsOf.get(t.key)!) {
      const key = f.def.key;
      if (!(key in o.fields)) continue;
      // A field switched off in the record's project is neither shown nor written there (ADR-0031).
      if (o.projectId !== null && !schema.fieldEnabledIn(o.projectId, t.key, key)) continue;
      copy[key] = o.fields[key];
    }
    const display = t.displayField ? t.fields.get(t.displayField) : undefined;
    if (names[i] !== undefined) copy[display!.def.key] = names[i];
    else if (display?.unique) delete copy[display.def.key];
    if (t.projectScoped && o.projectId !== null) copy.project = { type: PROJECT_TYPE, id: o.projectId };
    return copy;
  };
  const ops: WriteOp[] = originals.map((o, i) => ({ op: "create", type: type.key, ...(related.length ? { ref: `p${i}` } : {}), fields: copyOf(o, i) }));
  if (related.length) ops.push(...linkRelated(originals, related, related.map((o, i) => copyOf(o, originals.length + i)), input.keepLinks !== false));
  await dropTrashedLinks(pool, schema, ops);
  // Copied tasks stand for the tasks a template would make: the templates run for every copy that gets no task copied
  // through the task model's link. The others are left out by a placeholder that keeps the operations' indexes.
  const model = pairs.length ? await templateModel(pool, schema) : null;
  const withTasks = new Set(model ? related.filter((o) => o.type.key === model.type && o.parent!.link === model.link).map((o) => o.parent!.index) : []);
  const forTemplates = ops.slice(0, originals.length).map((op, i): WriteOp => (withTasks.has(i) ? { op: "restore", type: type.key, id: 0 } : op));
  const auto = await autoTemplates(pool, schema, access, forTemplates);
  const res = await applyBatch(pool, schema, access.user.id, ops, access, { maxOps: MAX_DUPLICATE_TOTAL, ...(input.timeZone ? { timeZone: input.timeZone } : {}), ...(auto ? { extend: auto.extension } : {}) }).catch((e: unknown) => {
    // A refused related copy is named by its original, which the client knows (the operation order is the server's).
    const index = e instanceof WriteError ? e.index : e instanceof PermissionError ? Number(/^operation (\d+)/.exec(e.message)?.[1] ?? -1) : -1;
    const op = index >= originals.length ? ops[index] : undefined;
    const at = op?.op === "create" && op.ref?.startsWith("c") ? related[Number(op.ref.slice(1))] : undefined;
    if (!at) throw e;
    const field = e instanceof WriteError ? e.field : /^operation \d+: field "([^"]+)"/.exec((e as Error).message)?.[1];
    const reason = (e as Error).message.replace(/^operation \d+(, field "[^"]*")?: /, "");
    const parent = ids[at.parent!.index];
    throw new BulkError(e instanceof PermissionError ? 403 : 400, `the copy of ${at.type.label} #${at.id} (under #${parent}) was refused${field ? ` at "${field}"` : ""}: ${reason}`, {
      related: { type: at.type.key, id: at.id, parent, ...(field ? { field } : {}), reason },
    });
  });
  const made = auto && (auto.report.created || auto.report.skipped.length) ? { templates: auto.report } : {};
  const counts: Record<string, number> = {};
  for (const o of related) counts[o.type.key] = (counts[o.type.key] ?? 0) + 1;
  return { tx: res.seq?.first ?? null, matched: ids.length, ids: res.records.slice(0, ids.length).map((r) => r.id), ...made, ...(pairs.length ? { related: counts } : {}) };
}

/** The pairs of a request, each one the reader may copy (relatedPairs); repeats dropped. */
function checkPairs(access: Access, type: EntityTypeMeta, given: RelatedPair[]): RelatedPair[] {
  if (given.length > MAX_WITH) throw new BulkError(400, `at most ${MAX_WITH} related types are copied at once`);
  const allowed = relatedPairs(access, type);
  const out: RelatedPair[] = [];
  for (const p of given) {
    if (out.some((o) => o.type === p.type && o.link === p.link)) continue;
    if (!allowed.some((a) => a.type === p.type && a.link === p.link))
      throw new BulkError(400, `"${p.type}" records under "${p.link}" cannot be copied with ${type.key} records: the type must be one you may create, linked through a single link field you may edit that points at ${type.key}`, { with: p });
    out.push(p);
  }
  return out;
}

/** The related records under the selection, as the reader sees them; counted first so a too large copy reads nothing. */
async function relatedOriginals(pool: pg.Pool, schema: LoadedSchema, access: Access, type: EntityTypeMeta, ids: number[], pairs: RelatedPair[]): Promise<Original[]> {
  let total = ids.length;
  for (const pair of pairs) total += await countRecords(pool, schema, { type: pair.type, filter: underFilter(pair, type.key, ids) }, access);
  if (total > MAX_DUPLICATE_TOTAL) throw new BulkError(400, `at most ${MAX_DUPLICATE_TOTAL} records are copied at once; these records and the ones under them make ${total}`, { total });
  const parentAt = new Map(ids.map((id, i) => [id, i]));
  // A selected record that is also under another selected one is copied once, as selected.
  const seen = new Set(ids.map((id) => `${type.key}:${id}`));
  const out: Original[] = [];
  for (const pair of pairs) {
    const t = access.schema.types.get(pair.type)!;
    let cursor: string | null = null;
    do {
      const res = await queryRecords(pool, schema, { type: t.key, filter: underFilter(pair, type.key, ids), limit: MAX_LIMIT, cursor }, access);
      for (const r of res.records) {
        const key = `${t.key}:${r.id}`;
        const link = r.fields[pair.link] as { type?: unknown; id?: unknown } | null | undefined;
        const index = link?.type === type.key ? parentAt.get(Number(link.id)) : undefined;
        if (seen.has(key) || index === undefined) continue;
        seen.add(key);
        out.push({ type: t, id: r.id, projectId: r.projectId, fields: r.fields, parent: { index, link: pair.link } });
      }
      cursor = res.nextCursor;
    } while (cursor);
  }
  return out;
}

/** Entity types users are linked to as their person: link fields to them are "people" for `reset`. */
async function personTypes(pool: pg.Pool): Promise<Set<string>> {
  const r = await pool.query("SELECT DISTINCT person_type FROM users WHERE person_type IS NOT NULL");
  return new Set(r.rows.map((x) => x.person_type as string));
}

/** Whether `reset` leaves the field to its default; a required field without a default keeps its value. */
function resetField(f: FieldMeta, reset: readonly ResetGroup[], people: ReadonlySet<string>): boolean {
  if (!reset.length || (f.required && f.settings.default === undefined)) return false;
  const type = f.def.type;
  if (reset.includes("status") && type === "status") return true;
  if (reset.includes("dates") && (type === "date" || type === "datetime" || type === "date_ranges")) return true;
  return reset.includes("people") && (type === "entity" || type === "multi_entity") && (f.def.targets ?? []).some((t) => people.has(t));
}

type Ref = { type: string; id: number };
const isRef = (v: unknown): v is Ref => v !== null && typeof v === "object" && typeof (v as { type?: unknown }).type === "string" && typeof (v as { id?: unknown }).id === "number";

/**
 * The related copies' create operations, ordered so each links only to copies made before it (ADR-0086): the link to
 * the parent becomes the parent's copy; a link or a link term naming another copied original becomes its copy
 * (`keep`) or is dropped. A loop of such links among related copies is refused.
 */
function linkRelated(originals: Original[], related: Original[], copies: Array<Record<string, unknown>>, keep: boolean): WriteOp[] {
  const refOf = new Map<string, string>();
  originals.forEach((o, i) => refOf.set(`${o.type.key}:${o.id}`, `p${i}`));
  related.forEach((o, i) => refOf.set(`${o.type.key}:${o.id}`, `c${i}`));
  const after: Array<Set<number>> = related.map(() => new Set());
  const loopField: Array<Map<number, string>> = related.map(() => new Map());
  related.forEach((o, i) => {
    const copy = copies[i]!;
    const relink = (r: Ref, key: string): unknown => {
      const ref = refOf.get(`${r.type}:${r.id}`);
      if (!ref) return r;
      if (!keep) return undefined;
      if (ref.startsWith("c")) {
        after[i]!.add(Number(ref.slice(1)));
        loopField[i]!.set(Number(ref.slice(1)), key);
      }
      return { ref };
    };
    // The link to the parent is the copy's place, whatever reset or the field list left out.
    copy[o.parent!.link] = { ref: `p${o.parent!.index}` };
    for (const [key, value] of Object.entries(copy)) {
      if (key === "project" || key === o.parent!.link) continue;
      const f = o.type.fields.get(key)!;
      if (f.def.type === "entity" && isRef(value)) copy[key] = relink(value, key) ?? null;
      else if (f.def.type === "multi_entity" && Array.isArray(value)) copy[key] = value.flatMap((r) => (isRef(r) ? [relink(r, key)].filter((x) => x !== undefined) : [r]));
      else if (f.def.type === "link_terms" && Array.isArray(value)) {
        // Terms name records of the field's own type by id (the dependencies of a task, ADR-0075).
        copy[key] = value.flatMap((term: { id: number; kind: string; lag: number }): unknown[] => {
          const r = relink({ type: o.type.key, id: term.id }, key);
          if (r === undefined) return [];
          return isRef(r) ? [term] : [{ ref: (r as { ref: string }).ref, kind: term.kind, lag: term.lag }];
        });
      }
    }
  });
  // Depth-first order: a copy comes after every related copy it links to.
  const order: number[] = [];
  const state = new Uint8Array(related.length); // 0 new, 1 on the path, 2 placed
  const visit = (start: number) => {
    const stack: Array<{ i: number; next: number[] }> = [{ i: start, next: [...after[start]!] }];
    state[start] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const j = top.next.pop();
      if (j === undefined) {
        state[top.i] = 2;
        order.push(top.i);
        stack.pop();
      } else if (state[j] === 1) {
        const field = loopField[top.i]!.get(j)!;
        throw new BulkError(400, `the ${related[top.i]!.type.label} records to copy link to each other in a loop through "${related[top.i]!.type.fields.get(field)?.label ?? field}"; duplicate them without keeping the links between copies`, { loop: { type: related[top.i]!.type.key, field } });
      } else if (state[j] === 0) {
        state[j] = 1;
        stack.push({ i: j, next: [...after[j]!] });
      }
    }
  };
  for (let i = 0; i < related.length; i++) if (state[i] === 0) visit(i);
  return order.map((i) => ({ op: "create", type: related[i]!.type.key, ref: `c${i}`, fields: copies[i]! }));
}

/**
 * Removes from the copies' link fields the records in the Trash or gone: a link keeps its value while its record is in
 * the Trash (ADR-0076), and a new record may not link to one. A single link becomes empty. Links to other copies of the
 * batch (`{ ref }`) are kept.
 */
async function dropTrashedLinks(pool: pg.Pool, schema: LoadedSchema, ops: WriteOp[]): Promise<void> {
  const linksOf = (typeKey: string): FieldMeta[] => [...(schema.types.get(typeKey)?.fields.values() ?? [])].filter((f) => f.def.type === "entity" || f.def.type === "multi_entity");
  const wanted = new Map<string, Set<number>>();
  for (const op of ops) {
    if (op.op !== "create") continue;
    for (const f of linksOf(op.type)) for (const r of [op.fields[f.def.key]].flat()) if (isRef(r)) wanted.set(r.type, (wanted.get(r.type) ?? new Set()).add(r.id));
  }
  if (!wanted.size) return;
  const live = new Set<string>();
  for (const [target, ids] of wanted) {
    const t = schema.types.get(target);
    if (!t) continue;
    const r = await pool.query(`SELECT id FROM "${t.table}" WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`, [[...ids]]);
    for (const row of r.rows) live.add(`${target}:${Number(row.id)}`);
  }
  for (const op of ops) {
    if (op.op !== "create") continue;
    for (const f of linksOf(op.type)) {
      const key = f.def.key;
      if (!(key in op.fields)) continue;
      const v = op.fields[key];
      if (Array.isArray(v)) op.fields[key] = v.filter((r) => !isRef(r) || live.has(`${r.type}:${r.id}`));
      else if (isRef(v) && !live.has(`${v.type}:${v.id}`)) op.fields[key] = null;
    }
  }
}

/**
 * The copies' display names, by position in `all`: a selected record's copy ("always") takes the suffix; a related
 * copy ("unique") keeps its name unless its display field is unique. Undefined leaves the name to the copy's fields.
 */
async function nameCopies(
  pool: pg.Pool,
  schema: LoadedSchema,
  all: Original[],
  fieldsOf: Map<string, FieldMeta[]>,
  mode: (o: Original) => "always" | "unique",
  suffix: string,
  numbered: string,
): Promise<Array<string | undefined>> {
  const out: Array<string | undefined> = new Array(all.length).fill(undefined);
  const groups = new Map<string, number[]>();
  all.forEach((o, i) => {
    const display = o.type.displayField ? o.type.fields.get(o.type.displayField) : undefined;
    if (!display || !NAME_TYPES.has(display.def.type) || !fieldsOf.get(o.type.key)!.includes(display)) return;
    if (mode(o) === "unique" && !display.unique) return;
    // One group per type, so the copies of a type made both as selected and as related never take the same name.
    groups.set(o.type.key, [...(groups.get(o.type.key) ?? []), i]);
  });
  for (const at of groups.values()) {
    const t = all[at[0]!]!.type;
    const names = await copyNames(pool, schema, t, t.fields.get(t.displayField!)!, at.map((i) => all[i]!), suffix, numbered);
    at.forEach((i, k) => (out[i] = names[k]));
  }
  return out;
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
