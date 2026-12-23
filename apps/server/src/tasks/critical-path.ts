// The critical path of a project's plan (ADR-0075 amendment "critical path"): computed on request from the tasks'
// dates and the dependency field, with the reader's permissions, by the shared `criticalPath` (the same `linkBound` as
// the cascade). Nothing is stored.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { prepare, QueryError } from "../data/query.ts";
import { fieldValueExpr } from "../filter/compile.ts";
import { holidaysOf, loadSettings } from "../settings.ts";
import { isTasksModel, modelFor } from "./model.ts";
import { milestoneKeysOf } from "./milestones.ts";
import { criticalPath, dateOfDay, PLAIN_TERM, termsById, type PathTask, type Span } from "@coreline/shared";

/** Tasks one call takes: the largest project the 100k bench measures, with room. */
export const MAX_PATH_TASKS = 200_000;
const DAY = 86_400_000;

export interface CriticalPathInput {
  /** The project whose tasks are taken; required when the task type is project-scoped. */
  project?: number | null;
}

export interface CriticalPathResult {
  /** The plan's finish: a date, or an instant on date-time fields; null when no task has a date. */
  finish: string | null;
  /** Critical task ids, in dependency order. */
  tasks: number[];
  /** Each critical task's slack, in the order of `tasks`: 0, or less when a link on its path does not hold. */
  slack: number[];
  /** Critical links: `to` waits for `from`. */
  links: Array<{ from: number; to: number }>;
  /** Slack is counted in working days (date fields) or days (date-time fields). */
  unit: "workdays" | "days";
  /** Dated tasks taken. */
  considered: number;
  /** Tasks left out because they are on a dependency loop. */
  looped: number;
}

function parseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export async function readCriticalPath(pool: pg.Pool, schema: LoadedSchema, access: Access, input: CriticalPathInput): Promise<CriticalPathResult> {
  const settings = await loadSettings(pool);
  const stored = settings["tasks.model"];
  const model = isTasksModel(stored) ? modelFor(stored, access) : null;
  if (!model || !model.start || !model.end) throw new QueryError("the critical path needs tasks.model with start and end fields you may see (ADR-0075)");
  if (!model.dependencies) throw new QueryError("the critical path needs tasks.model.dependencies with a field you may see (ADR-0075)");
  const task = schema.types.get(model.type)!;
  const project = input.project ?? null;
  if (task.projectScoped && project === null) throw new QueryError(`"${model.type}" is project-scoped: name a project`);
  if (!task.projectScoped && project !== null) throw new QueryError(`"${model.type}" is not project-scoped: leave the project out`);
  const startDef = task.fields.get(model.start)!.def;
  const endDef = task.fields.get(model.end)!.def;
  const wholeDays = startDef.type === "date" && endDef.type === "date";
  // A milestone (ADR-0075) is one date, its end, on both sides; only for a reader who may see the box.
  const milestone = model.milestone && milestoneKeysOf(schema, stored) ? model.milestone : null;

  // One read of the columns needed, through the reader's row conditions (prepare adds them).
  const base = prepare(schema, { type: model.type }, access);
  const params = [...base.params];
  const where = [...base.where];
  if (project !== null) {
    params.push(project);
    where.push(`t.project_id = $${params.length}`);
  }
  const expr = (key: string) => fieldValueExpr(schema.storage, "t", model.type, task.fields.get(key)!.def).expr;
  // Dates as day numbers (stored dates are checked on write), date-times as epoch milliseconds; the dependency list as
  // its ids alone. Both are cheaper to send and read than text and objects (100,000 tasks: ADR-0075 amendment).
  const dateSql = (key: string, def: { type: string }) => {
    const x = expr(key);
    // A promoted date is a date column; a date kept in the record's JSON is text, read only when it looks like one.
    if (def.type === "date" && schema.storage.field(model.type, task.fields.get(key)!.def).kind === "column") return `(${x} - date '1970-01-01')`;
    return def.type === "date"
      ? `CASE WHEN (${x})::text ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN ((${x})::date - date '1970-01-01') END`
      : `(extract(epoch from (${x})::timestamptz) * 1000)::float8`;
  };
  const cols = [`t.id`, `${dateSql(model.start, startDef)} AS s`, `${dateSql(model.end, endDef)} AS e`, `jsonb_path_query_array(${expr(model.dependencies)}, '$[*].id') AS d`];
  if (model.dependencyTerms) cols.push(`${expr(model.dependencyTerms)} AS k`);
  if (milestone) cols.push(`(${expr(milestone)})::boolean AS m`);
  const res = await pool.query(`SELECT ${cols.join(", ")} FROM "${task.table}" t WHERE ${where.join(" AND ")} LIMIT ${MAX_PATH_TASKS + 1}`, params);
  if (res.rows.length > MAX_PATH_TASKS) throw new QueryError(`more than ${MAX_PATH_TASKS} tasks; the critical path takes at most that many`);

  /** A date's position: its day number (a whole-day end is its last day; on mixed fields, an instant in days). */
  const pos = (v: unknown, def: { type: string }, last: boolean): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    if (def.type === "date") return wholeDays || !last ? n : n + 1;
    return n / DAY;
  };
  const tasks: PathTask[] = [];
  for (const r of res.rows) {
    let span: Span = { start: pos(r.s, startDef, false), end: pos(r.e, endDef, true) };
    if (milestone && r.m === true) {
      const at = span.end ?? span.start;
      span = { start: at, end: at };
    }
    // A list kept in the record's JSON reads as its text through fieldValueExpr.
    const terms = model.dependencyTerms ? termsById(typeof r.k === "string" ? parseJson(r.k) : r.k) : null;
    const ids = Array.isArray(r.d) ? (r.d as unknown[]).filter((x): x is number => Number.isInteger(x)) : [];
    tasks.push({ id: Number(r.id), span, upstream: ids.map((id) => ({ id, ...(terms?.get(id) ?? PLAIN_TERM) })) });
  }
  const cp = criticalPath(tasks, wholeDays, holidaysOf(settings));
  const dated = tasks.filter((t) => t.span.start !== null || t.span.end !== null).length;
  return {
    finish: cp.finish === null ? null : wholeDays ? dateOfDay(cp.finish) : new Date(Math.round(cp.finish * DAY)).toISOString(),
    tasks: cp.tasks,
    slack: cp.tasks.map((id) => cp.slack.get(id)!),
    links: cp.links,
    unit: wholeDays ? "workdays" : "days",
    considered: dated,
    looped: cp.looped,
  };
}
