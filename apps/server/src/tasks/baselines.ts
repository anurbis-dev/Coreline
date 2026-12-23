// Gantt baselines (ADR-0082): a saved copy of a project's plan, each dated task's start and end at one moment. Taken
// by one INSERT … SELECT inside PostgreSQL, read by task id through the reader's row conditions, journaled as
// `_baseline` events on create and delete. Nothing names a type or field: the task type and its dates are the
// `tasks.model` setting's.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { prepare } from "../data/query.ts";
import { ViewError } from "../data/views.ts";
import { fieldValueExpr } from "../filter/compile.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { loadSettings } from "../settings.ts";
import { isTasksModel, modelFor } from "./model.ts";

/** Baselines per project (per task type, when it is not project-scoped). */
export const MAX_BASELINES = 20;
/** Tasks one snapshot takes (the critical path's limit). */
export const MAX_BASELINE_TASKS = 200_000;
/** Ids one read takes, and entries one page holds. */
export const MAX_BASELINE_READ = 5_000;
/** Serializes creates of one project's baselines, so the limit holds (pg_advisory_xact_lock's first key). */
const BASELINE_LOCK = 7_008_200;

export interface BaselineContext {
  pool: pg.Pool;
  /** Whether the reader sees the project as a record (as dashboards check). */
  projectVisible(access: Access, project: number): Promise<boolean>;
  /** The reader's rights inside one project: a role held only in another project does not count. */
  accessInProject(access: Access, project: number): Promise<Access>;
}

export interface Baseline {
  id: number;
  name: string;
  /** The task type and its date fields when taken. */
  type: string;
  project: number | null;
  start: { field: string; type: "date" | "datetime" };
  end: { field: string; type: "date" | "datetime" };
  /** Every journal event up to this seq is in the baseline, none after. */
  seq: number;
  createdAt: string;
  createdBy: { id: number; name: string } | null;
}

export interface BaselineEntry {
  id: number;
  start: string | null;
  end: string | null;
}

interface Row {
  id: string;
  name: string;
  entity_type: string;
  project_id: string | null;
  start_field: string;
  start_type: "date" | "datetime";
  end_field: string;
  end_type: "date" | "datetime";
  tasks: number;
  seq: string;
  created_at: Date | string;
  created_by: string | null;
  creator_name: string | null;
}

const SELECT = `SELECT b.*, u.name AS creator_name FROM baselines b LEFT JOIN users u ON u.id = b.created_by`;

function toBaseline(r: Row): Baseline {
  return {
    id: Number(r.id),
    name: r.name,
    type: r.entity_type,
    project: r.project_id === null ? null : Number(r.project_id),
    start: { field: r.start_field, type: r.start_type },
    end: { field: r.end_field, type: r.end_type },
    seq: Number(r.seq),
    createdAt: new Date(r.created_at).toISOString(),
    createdBy: r.created_by === null ? null : { id: Number(r.created_by), name: r.creator_name ?? "" },
  };
}

/** The journal's summary of a baseline: no dates (the table holds them). */
function summary(r: Row): Record<string, unknown> {
  return { name: r.name, type: r.entity_type, project: r.project_id === null ? null : Number(r.project_id), start: r.start_field, end: r.end_field, tasks: r.tasks, seq: Number(r.seq) };
}

/** The task model as stored, and its task type for this reader; checks the project fits the type's scope. */
async function taskModel(ctx: BaselineContext, schema: LoadedSchema, access: Access, project: number | null) {
  const stored = (await loadSettings(ctx.pool))["tasks.model"];
  const model = isTasksModel(stored) ? modelFor(stored, access) : null;
  if (!model || !model.start || !model.end) throw new ViewError(400, "baselines need tasks.model with start and end fields you may see (ADR-0082)");
  const task = schema.types.get(model.type)!;
  if (task.projectScoped && project === null) throw new ViewError(400, `"${model.type}" is project-scoped: name a project`);
  if (!task.projectScoped && project !== null) throw new ViewError(400, `"${model.type}" is not project-scoped: leave the project out`);
  if (project !== null && !(await ctx.projectVisible(access, project))) throw new ViewError(404, `project ${project} does not exist`);
  return { model: { type: model.type, start: model.start, end: model.end }, task };
}

/** The type and project of a baseline whose model no longer matters: by its row. Reads as missing when not visible. */
async function visibleRow(ctx: BaselineContext, db: pg.ClientBase | pg.Pool, access: Access, id: number, lock = false): Promise<Row> {
  const r = (await db.query(`${SELECT} WHERE b.id = $1${lock ? " FOR UPDATE OF b" : ""}`, [id])).rows[0] as Row | undefined;
  const missing = () => new ViewError(404, `baseline ${id} does not exist`);
  if (!r || !access.schema.types.has(r.entity_type)) throw missing();
  if (r.project_id !== null && !(await ctx.projectVisible(access, Number(r.project_id)))) throw missing();
  return r;
}

/** A reader sees a baseline's dates only when they may see both of its fields. */
function checkFields(access: Access, r: Row): void {
  const fields = access.schema.types.get(r.entity_type)?.fields;
  const hidden = [r.start_field, r.end_field].filter((f) => !fields?.has(f));
  if (hidden.length) throw new ViewError(400, `baseline ${r.id} was taken on ${hidden.map((f) => `"${r.entity_type}.${f}"`).join(" and ")}, which you may not see or which no longer exist`);
}

/** The baselines of a project (or of the task type, when it is not project-scoped), newest first. */
export async function listBaselines(ctx: BaselineContext, schema: LoadedSchema, access: Access, project: number | null): Promise<Baseline[]> {
  const { model } = await taskModel(ctx, schema, access, project);
  const r = await ctx.pool.query(`${SELECT} WHERE b.entity_type = $1 AND b.project_id IS NOT DISTINCT FROM $2::bigint ORDER BY b.id DESC`, [model.type, project]);
  return (r.rows as Row[]).map(toBaseline);
}

/** One baseline, with how many of its entries the reader may see. */
export async function getBaseline(ctx: BaselineContext, schema: LoadedSchema, access: Access, id: number): Promise<Baseline & { tasks: number }> {
  const r = await visibleRow(ctx, ctx.pool, access, id);
  checkFields(access, r);
  const { sql, params } = entriesFrom(schema, access, r, 1);
  const n = await ctx.pool.query(`SELECT count(*)::int AS n ${sql}`, [id, ...params]);
  return { ...toBaseline(r), tasks: n.rows[0].n as number };
}

/**
 * FROM and WHERE of a baseline's entries the reader may see: joined to the live task table through their view row
 * conditions, so a hidden or trashed task is never named. `$1` is the baseline's id; its own parameters follow.
 */
function entriesFrom(schema: LoadedSchema, access: Access, r: Row, offset: number): { sql: string; params: unknown[] } {
  const base = prepare(schema, { type: r.entity_type }, access, offset);
  const table = schema.types.get(r.entity_type)!.table;
  return { sql: `FROM baseline_tasks bt JOIN "${table}" t ON t.id = bt.task_id WHERE bt.baseline_id = $1 AND ${base.where.join(" AND ")}`, params: base.params };
}

export interface EntriesInput {
  /** The tasks wanted (the Gantt's loaded rows). */
  ids?: number[];
  /** Otherwise a page by task id: entries after this id. */
  after?: number;
  limit?: number;
}

/** A baseline's entries for the tasks asked for, or a page of them by task id; only tasks the reader may see. */
export async function baselineEntries(ctx: BaselineContext, schema: LoadedSchema, access: Access, id: number, input: EntriesInput): Promise<{ entries: BaselineEntry[]; next: number | null }> {
  const r = await visibleRow(ctx, ctx.pool, access, id);
  checkFields(access, r);
  const { sql, params } = entriesFrom(schema, access, r, 1);
  const all: unknown[] = [id, ...params];
  if (input.ids) {
    if (input.ids.length > MAX_BASELINE_READ) throw new ViewError(400, `at most ${MAX_BASELINE_READ} ids`);
    all.push(input.ids);
    const rows = (await ctx.pool.query(`SELECT bt.task_id, bt.start_value, bt.end_value ${sql} AND bt.task_id = ANY($${all.length}::bigint[])`, all)).rows;
    return { entries: rows.map(entry), next: null };
  }
  const limit = Math.min(input.limit ?? MAX_BASELINE_READ, MAX_BASELINE_READ);
  all.push(input.after ?? 0);
  const rows = (await ctx.pool.query(`SELECT bt.task_id, bt.start_value, bt.end_value ${sql} AND bt.task_id > $${all.length} ORDER BY bt.task_id LIMIT ${limit + 1}`, all)).rows;
  const more = rows.length > limit;
  const entries = rows.slice(0, limit).map(entry);
  return { entries, next: more ? entries[entries.length - 1]!.id : null };
}

function entry(x: { task_id: string; start_value: string | null; end_value: string | null }): BaselineEntry {
  return { id: Number(x.task_id), start: x.start_value, end: x.end_value };
}

/** Whether the reader may take or delete baselines of a task type's dates in a project: edit both, on some rows. */
async function checkEditor(ctx: BaselineContext, access: Access, type: string, start: string, end: string, project: number | null): Promise<void> {
  if (access.admin) return;
  const editing = project === null ? access : await ctx.accessInProject(access, project);
  if (!(editing.canEditField(type, start) && editing.canEditField(type, end) && editing.rows(type, "edit") !== "deny")) {
    throw new ViewError(403, `taking or deleting baselines needs edit rights on "${type}.${start}" and "${type}.${end}"${project === null ? "" : ` in project ${project}`}`);
  }
}

/**
 * A date field's value as the API gives it, as SQL: a date as YYYY-MM-DD (a date kept in the record's JSON only when
 * it looks like one), a date-time as an ISO instant in UTC.
 */
function valueSql(schema: LoadedSchema, type: string, key: string): string {
  const def = schema.types.get(type)!.fields.get(key)!.def;
  const x = fieldValueExpr(schema.storage, "t", type, def).expr;
  const column = schema.storage.field(type, def).kind === "column";
  if (def.type === "date") return column ? `to_char(${x}, 'YYYY-MM-DD')` : `CASE WHEN (${x})::text ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN (${x})::text END`;
  return `to_char((${x})::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

export interface CreateBaselineInput {
  project?: number | null;
  name: string;
}

/**
 * Takes a baseline: every live task of the project with a start or an end, whatever the creator may see (reads filter
 * by the reader), and the last journal seq committed, read in the same statement. One `_baseline` event.
 */
export async function createBaseline(ctx: BaselineContext, schema: LoadedSchema, access: Access, input: CreateBaselineInput): Promise<Baseline & { tasks: number }> {
  const project = input.project ?? null;
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 200) throw new ViewError(400, "a name of 1 to 200 characters is required");
  const { model, task } = await taskModel(ctx, schema, access, project);
  await checkEditor(ctx, access, model.type, model.start, model.end, project);
  const startType = task.fields.get(model.start)!.def.type as "date" | "datetime";
  const endType = task.fields.get(model.end)!.def.type as "date" | "datetime";
  return inTransaction(ctx.pool, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [BASELINE_LOCK, `${model.type}:${project ?? ""}`]);
    const n = await c.query("SELECT count(*)::int AS n FROM baselines WHERE entity_type = $1 AND project_id IS NOT DISTINCT FROM $2::bigint", [model.type, project]);
    if (n.rows[0].n >= MAX_BASELINES) throw new ViewError(400, `at most ${MAX_BASELINES} baselines per project; delete one first`);
    const ins = await c.query(
      `INSERT INTO baselines (entity_type, project_id, name, start_field, start_type, end_field, end_type, tasks, seq, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, $8) RETURNING id`,
      [model.type, project, name, model.start, startType, model.end, endType, access.user.id],
    );
    const id = Number(ins.rows[0].id);
    const s = valueSql(schema, model.type, model.start);
    const e = valueSql(schema, model.type, model.end);
    // One statement, so the tasks and the journal seq are read from one snapshot: commit order is seq order (the
    // counter's row lock is held to commit), so the seq committed is the last change the tasks show.
    const taken = await c.query(
      `WITH src AS (
         SELECT t.id, ${s} AS s, ${e} AS e FROM "${task.table}" t
         WHERE t.deleted_at IS NULL${project === null ? "" : " AND t.project_id = $2"}
       ), ins AS (
         INSERT INTO baseline_tasks (baseline_id, task_id, start_value, end_value)
         SELECT $1, id, s, e FROM src WHERE s IS NOT NULL OR e IS NOT NULL
         RETURNING 1
       )
       SELECT (SELECT count(*)::int FROM ins) AS n, (SELECT seq FROM journal_counter) AS seq`,
      project === null ? [id] : [id, project],
    );
    const count = taken.rows[0].n as number;
    if (count > MAX_BASELINE_TASKS) throw new ViewError(400, `more than ${MAX_BASELINE_TASKS} dated tasks; a baseline takes at most that many`);
    await c.query("UPDATE baselines SET tasks = $2, seq = $3 WHERE id = $1", [id, count, taken.rows[0].seq]);
    const row = (await c.query(`${SELECT} WHERE b.id = $1`, [id])).rows[0] as Row;
    const { last } = await appendEvents(c, access.user.id, [{ entityType: "_baseline", entityId: id, op: "create", projectId: project, changes: { baseline: [null, summary(row)] } }]);
    await notifyEvents(c, last);
    // What the creator may see of it: their own rows only, as every read.
    const { sql, params } = entriesFrom(schema, access, row, 1);
    const seen = await c.query(`SELECT count(*)::int AS n ${sql}`, [id, ...params]);
    return { ...toBaseline(row), tasks: seen.rows[0].n as number };
  });
}

/** Deletes a baseline and its entries; one `_baseline` event. */
export async function deleteBaseline(ctx: BaselineContext, access: Access, id: number): Promise<{ id: number; deleted: true }> {
  return inTransaction(ctx.pool, async (c) => {
    const r = await visibleRow(ctx, c, access, id, true);
    const project = r.project_id === null ? null : Number(r.project_id);
    // Its own fields: an administrator may delete one whose fields are gone (checkEditor lets them through).
    await checkEditor(ctx, access, r.entity_type, r.start_field, r.end_field, project);
    await c.query("DELETE FROM baselines WHERE id = $1", [id]);
    const { last } = await appendEvents(c, access.user.id, [{ entityType: "_baseline", entityId: id, op: "delete", projectId: project, changes: { baseline: [summary(r), null] } }]);
    await notifyEvents(c, last);
    return { id, deleted: true as const };
  });
}

/**
 * Trash purge (ADR-0081, ADR-0082): purged tasks lose their entries, purged projects their baselines (a `_baseline`
 * delete event each, returned for the purge's event buffer). Runs in the purge's transaction.
 */
export async function purgeBaselines(c: pg.ClientBase, type: string, ids: readonly number[], projects: readonly number[], projectType: string): Promise<Array<{ id: number; project: number | null; changes: Record<string, unknown> }>> {
  if (!ids.length) return [];
  if (type === projectType) {
    const gone = (await c.query(`DELETE FROM baselines b WHERE b.project_id = ANY($1::bigint[]) RETURNING b.*`, [ids])).rows as Row[];
    return gone.map((r) => ({ id: Number(r.id), project: Number(r.project_id), changes: { baseline: [summary(r), null] } }));
  }
  // Only the baselines that may hold them: of the type, in the tasks' projects (by the primary key).
  await c.query(
    `DELETE FROM baseline_tasks WHERE task_id = ANY($2::bigint[])
       AND baseline_id IN (SELECT id FROM baselines WHERE entity_type = $1 AND (project_id IS NULL OR project_id = ANY($3::bigint[])))`,
    [type, ids, projects],
  );
  return [];
}
