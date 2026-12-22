// Milestones (ADR-0075): a task whose `tasks.model.milestone` box is checked has one date, its end. The write path keeps
// its start equal to its end whatever wrote it (the Gantt, the table, an import, the API), so every reader of the dates
// sees one day.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import type { WriteOp } from "../data/write.ts";
import { rowToRecord, selectColumns } from "../data/records.ts";
import { fieldValueExpr } from "../filter/compile.ts";
import { isTasksModel } from "./model.ts";

export interface MilestoneKeys {
  start: string;
  end: string;
  milestone: string;
  /** The split task's pauses (ADR-0071), which a milestone does not have; null when the writer may not edit them. */
  pauses?: string | null;
}

const isSet = (v: unknown) => v !== null && v !== undefined;

/**
 * The date fields an operation must also write so a milestone keeps start equal to end, or null when none: the date
 * is the one the operation wrote (its end, else its start), or, when it wrote neither and checked the box, the stored
 * end, else the stored start. A milestone's pauses are cleared. `stored` is the record before the operation (for a
 * create, null or the defaults that matter).
 */
export function milestoneAlign(written: Readonly<Record<string, unknown>>, stored: Readonly<Record<string, unknown>> | null, k: MilestoneKeys): Record<string, unknown> | null {
  const checked = k.milestone in written ? written[k.milestone] === true : stored?.[k.milestone] === true;
  if (!checked) return null;
  let date: unknown = null;
  if (k.end in written && isSet(written[k.end])) date = written[k.end];
  else if (k.start in written && isSet(written[k.start])) date = written[k.start];
  else if (k.milestone in written && !(k.end in written) && !(k.start in written)) date = isSet(stored?.[k.end]) ? stored![k.end] : (stored?.[k.start] ?? null);
  const after = (key: string) => (key in written ? written[key] : (stored?.[key] ?? null));
  const out: Record<string, unknown> = {};
  if (isSet(date)) for (const key of [k.start, k.end]) if (after(key) !== date) out[key] = date;
  if (k.pauses && isSet(after(k.pauses))) out[k.pauses] = null;
  return Object.keys(out).length ? out : null;
}

/** The stored task model (the setting as saved, not as a reader sees it). */
export async function readTasksModel(c: pg.ClientBase): Promise<unknown> {
  return (await c.query("SELECT value FROM settings WHERE key = 'tasks.model'")).rows[0]?.value ?? null;
}

/** The milestone keys of a stored task model, when they fit the schema (start and end of one type, a checkbox). */
export function milestoneKeysOf(schema: LoadedSchema, model: unknown): (MilestoneKeys & { type: string }) | null {
  if (!isTasksModel(model) || !model.milestone || !model.start || !model.end) return null;
  const type = schema.types.get(model.type);
  const s = type?.fields.get(model.start)?.def;
  const e = type?.fields.get(model.end)?.def;
  const m = type?.fields.get(model.milestone)?.def;
  if (!s || !e || m?.type !== "checkbox" || s.type !== e.type || (s.type !== "date" && s.type !== "datetime")) return null;
  const pauses = model.pauses && type!.fields.get(model.pauses)?.def.type === "date_ranges" ? model.pauses : null;
  return { type: model.type, start: model.start, end: model.end, milestone: model.milestone, pauses };
}

/**
 * Creates and updates of the task type that write its start, end or milestone box get the other date set so a
 * milestone has one (ADR-0075), in the same operation and journal event. Skipped for a writer who may not edit both
 * dates or see the box (a move would reveal it through the dates). Cheap when nothing can apply: the setting is read
 * only when an operation writes fields, and the stored values only for updates that touch a date or the box.
 */
export async function alignMilestones(c: pg.ClientBase, schema: LoadedSchema, ops: readonly WriteOp[], access?: Access, stored?: { model: unknown }): Promise<readonly WriteOp[]> {
  if (!ops.some((op) => (op.op === "create" || op.op === "update") && Object.keys(op.fields).length > 0)) return ops;
  const keys = milestoneKeysOf(schema, stored ? stored.model : await readTasksModel(c));
  if (!keys) return ops;
  if (access && !(access.canEditField(keys.type, keys.start) && access.canEditField(keys.type, keys.end) && access.schema.types.get(keys.type)?.fields.has(keys.milestone))) return ops;
  // Pauses the writer may not edit stay (they lie outside the milestone's day, where nothing draws them).
  const k = { ...keys, pauses: keys.pauses && (!access || access.canEditField(keys.type, keys.pauses)) ? keys.pauses : null };
  // A create whose box defaults to checked is a milestone too (other defaults are resolved later, on the dates written).
  const boxDefault = schema.types.get(k.type)!.fields.get(k.milestone)!.settings.default === true;
  const touches = (op: WriteOp): op is Extract<WriteOp, { op: "create" | "update" }> =>
    (op.op === "create" || op.op === "update") && op.type === k.type && (k.start in op.fields || k.end in op.fields || k.milestone in op.fields || (op.op === "create" && boxDefault));
  if (!ops.some(touches)) return ops;
  const ids = ops.flatMap((op) => (touches(op) && op.op === "update" ? [op.id] : []));
  const checking = ops.flatMap((op) => (touches(op) && op.op === "update" && op.fields[k.milestone] === true ? [op.id] : []));
  const rows = new Map<number, Record<string, unknown>>();
  if (ids.length) {
    // Only the milestones among them, and the tasks being made milestones: the others need nothing. Read as the API
    // gives values (a date as "YYYY-MM-DD"), so they compare with what the operation writes.
    const type = schema.types.get(k.type)!;
    const box = fieldValueExpr(schema.storage, "t", type.key, type.fields.get(k.milestone)!.def).expr;
    const r = await c.query(`SELECT ${selectColumns(type, "t")} FROM "${type.table}" t WHERE t.id = ANY($1::bigint[]) AND (${box} IS TRUE OR t.id = ANY($2::bigint[]))`, [ids, checking]);
    for (const x of r.rows) rows.set(Number(x.id), rowToRecord(type, x).fields);
  }
  return ops.map((op) => {
    if (!touches(op)) return op;
    // An update of a record not read is of a task that stays one (its box unchecked, and not checked by the update).
    const more = milestoneAlign(op.fields, op.op === "update" ? (rows.get(op.id) ?? { [k.milestone]: false }) : { [k.milestone]: boxDefault }, k);
    return more ? { ...op, fields: { ...op.fields, ...more } } : op;
  });
}
