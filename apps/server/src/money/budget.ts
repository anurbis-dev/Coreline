// A project's money at a glance (ADR-0088, section 6): budget, spent, remaining, variance and burn, cost per week, the
// logged time without a rate, and each budgeted record of the project. Everything is read under the reader's rights
// through the aggregation engine and `prepare`; amounts are added in integer minor units.

import type pg from "pg";
import { fromMinor, toMinor } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { fieldValueExpr } from "../filter/compile.ts";
import { PROJECT_TYPE, type LoadedSchema } from "../meta/meta.ts";
import { runAggregates, type AggregateQuery } from "../data/aggregate.ts";
import { prepare } from "../data/query.ts";
import type { TasksModel } from "../tasks/model.ts";
import { costStatus } from "./costs.ts";
import { moneyFor, moneyCurrency, type MoneyModel } from "./model.ts";
import { RateError, requireFinance } from "./rates.ts";

/** Budgeted records listed per type, most over budget first. */
export const MAX_BUDGET_ROWS = 500;

export interface BudgetFigures {
  /** Null when the record has no budget. */
  budget: number | null;
  spent: number;
  /** budget − spent; null without a budget. */
  remaining: number | null;
  /** spent − budget, positive when over; null without a budget. */
  variance: number | null;
  /** spent ÷ budget; null without a budget or with a zero one. */
  burn: number | null;
  /** Logged seconds. */
  seconds: number;
}

export interface BudgetRow extends BudgetFigures {
  record: { type: string; id: number };
  name: string | null;
}

export interface BudgetReport {
  project: { id: number; name: string | null };
  /** Costing is configured and readable by this reader; without it, `reason` says why and nothing else is filled. */
  configured: boolean;
  reason?: string;
  currency?: string;
  decimals?: number;
  /** The project's own figures; `budget` is null when no budget entry is on the project type. */
  total?: BudgetFigures & { logs: number };
  /** Logged time without a cost: no rate on its date, or not costed yet. */
  unrated?: { logs: number; seconds: number };
  /** Logs waiting for the cost follower, studio-wide. */
  pending?: number;
  /** Cost per week (week starting Monday), with no gaps between the first and the last week (over at most 20 years). */
  weeks?: Array<{ week: string; cost: number; cumulative: number }>;
  /** One table per budgeted type other than the project. */
  types?: Array<{ type: string; field: string; path: string; rows: BudgetRow[]; truncated: boolean }>;
}

/** The figures from minor units. */
function figures(budget: bigint | null, spent: bigint, seconds: number, decimals: number): BudgetFigures {
  const money = (m: bigint) => fromMinor(m, decimals);
  return {
    budget: budget === null ? null : money(budget),
    spent: money(spent),
    remaining: budget === null ? null : money(budget - spent),
    variance: budget === null ? null : money(spent - budget),
    burn: budget === null || budget === 0n ? null : Number((spent * 1_000_000n) / budget) / 1_000_000,
    seconds,
  };
}

const minor = (v: unknown, decimals: number): bigint => (typeof v === "number" || typeof v === "string" ? (toMinor(v, decimals) ?? 0n) : 0n);
const secondsOf = (v: unknown): number => (typeof v === "number" ? Math.round(v) : typeof v === "string" ? Math.round(Number(v)) : 0);

/** A model path with its last hop's type dropped: the grouping path of the aggregation engine. */
function groupPath(path: string): string {
  const segments = path.split(".");
  segments[segments.length - 1] = segments[segments.length - 1]!.split(":")[0]!;
  return segments.join(".");
}

/** Monday of the week after `week` (YYYY-MM-DD). */
function nextWeek(week: string): string {
  const d = new Date(`${week}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

/** Display names of records the reader may see, by id. */
async function names(db: pg.Pool, schema: LoadedSchema, access: Access, type: string, ids: number[]): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>();
  if (!ids.length) return out;
  const p = prepare(schema, { type, filter: { field: "id", op: "in", value: ids } }, access);
  const display = p.type.displayField ? access.schema.types.get(type)?.fields.get(p.type.displayField) : undefined;
  const name = display ? `(${fieldValueExpr(schema.storage, "t", type, display.def).expr})::text` : "NULL";
  const r = await db.query(`SELECT t.id, ${name} AS n FROM "${p.type.table}" t WHERE ${p.where.join(" AND ")}`, p.params);
  for (const row of r.rows) out.set(Number(row.id), row.n ?? null);
  return out;
}

/**
 * Budget values (minor units) of a type's records the reader may see: these ids, plus the budgeted ones of the project
 * not among them that would rank first (the smallest budgets: with no spend, their variance is −budget), at most `top`.
 */
async function budgets(db: pg.Pool, schema: LoadedSchema, access: Access, type: string, field: string, project: number, ids: number[], decimals: number, top: number): Promise<Map<number, bigint | null>> {
  const t = access.schema.types.get(type)!;
  const value = (alias: string) => fieldValueExpr(schema.storage, alias, type, t.fields.get(field)!.def).expr;
  const out = new Map<number, bigint | null>();
  const read = async (filter: unknown, tail: string) => {
    const p = prepare(schema, { type, filter }, access);
    const r = await db.query(`SELECT t.id, (${value("t")})::numeric::text AS b FROM "${p.type.table}" t WHERE ${p.where.join(" AND ")} ${tail}`, p.params);
    for (const row of r.rows) out.set(Number(row.id), row.b === null ? null : minor(row.b, decimals));
  };
  if (ids.length) await read({ field: "id", op: "in", value: ids }, "");
  if (t.projectScoped && top > 0) {
    const others = [{ field: "project", op: "is", value: { type: PROJECT_TYPE, id: project } }, { field, op: "is_not_null" }, ...(ids.length ? [{ not: { field: "id", op: "in", value: ids } }] : [])];
    await read({ and: others }, `ORDER BY (${value("t")})::numeric, t.id LIMIT ${top}`);
  }
  return out;
}

/** Whether a week key is a plain ISO date (a BC date or a junk value is not charted). */
const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Gaps are filled only over a span this long (20 years); a stray date further away gives the weeks with logs only. */
const MAX_FILLED_WEEKS = 1040;

/**
 * The budget report of one project (`GET /api/money/budget`). Finance holders only. With `only`, the per-type tables
 * are limited to that budgeted type.
 */
export async function budgetReport(db: pg.Pool, schema: LoadedSchema, access: Access, settings: { "money.model": MoneyModel | null; "tasks.model": TasksModel | null }, project: number, only?: string): Promise<BudgetReport> {
  requireFinance(access);
  if (!access.schema.types.has(PROJECT_TYPE)) throw new RateError(404, `project ${project} not found`);
  const projects = await names(db, schema, access, PROJECT_TYPE, [project]);
  if (!projects.has(project)) throw new RateError(404, `project ${project} not found`);
  const head = { project: { id: project, name: projects.get(project) ?? null } };
  const tasks = settings["tasks.model"];
  const model = moneyFor(settings["money.model"], tasks, access);
  if (!model) return { ...head, configured: false, reason: settings["money.model"] ? "the money model does not fit what you may see" : "money.model is not set" };
  const logs = tasks!.timeLogs!;
  const logType = access.schema.types.get(logs.type)!;
  if (!logType.projectScoped) return { ...head, configured: false, reason: `"${logs.type}" is not project-scoped` };
  const currency = moneyCurrency(access.schema, model, tasks)!;
  // Amounts are added at the finest precision among the cost and the budget fields, so no budget is rounded.
  const decimals = Math.max(
    logType.fields.get(model.cost)!.def.decimals ?? 2,
    ...model.budgets.map((b) => access.schema.types.get(b.type)!.fields.get(b.field)!.def.decimals ?? 2),
  );
  const tables = model.budgets.filter((b) => b.type !== PROJECT_TYPE && (only === undefined || b.type === only));
  if (only !== undefined && !model.budgets.some((b) => b.type === only)) throw new RateError(400, `"${only}" is not a budgeted type`);

  const inProject = { field: "project", op: "is", value: { type: PROJECT_TYPE, id: project } };
  const costKey = "cost";
  const secondsKey = "seconds";
  const sums = [
    { key: costKey, op: "sum" as const, field: model.cost },
    { key: secondsKey, op: "sum" as const, field: logs.duration },
  ];
  const queries: AggregateQuery[] = [
    { filter: inProject, aggregates: sums },
    { filter: { and: [inProject, { field: model.cost, op: "is_null" }] }, aggregates: [sums[1]!] },
    { filter: inProject, groupBy: [{ field: logs.date, bucket: "week" }], aggregates: [sums[0]!], limit: 5000 },
    ...tables.map((b): AggregateQuery => ({ filter: inProject, groupBy: [{ field: groupPath(b.path) }], aggregates: sums, limit: 5000, order: "value" })),
  ];
  const [all, unrated, weekly, ...perType] = await runAggregates(db, schema, { type: logs.type, queries }, access);

  // The project's own budget, when one is on the project type.
  const projectEntry = model.budgets.find((b) => b.type === PROJECT_TYPE);
  let projectBudget: bigint | null = null;
  if (projectEntry) projectBudget = (await budgets(db, schema, access, PROJECT_TYPE, projectEntry.field, project, [project], decimals, 0)).get(project) ?? null;
  const spent = minor(all!.values[costKey], decimals);

  // Weeks without logs are filled, so the cumulative line has even steps.
  const weeks: NonNullable<BudgetReport["weeks"]> = [];
  const byWeek = new Map(weekly!.groups.filter((g) => typeof g.by[0] === "string" && WEEK_RE.test(g.by[0])).map((g) => [g.by[0] as string, minor(g.values[costKey], decimals)]));
  const ordered = [...byWeek.keys()].sort();
  const span = ordered.length ? (Date.parse(`${ordered[ordered.length - 1]}T00:00:00Z`) - Date.parse(`${ordered[0]}T00:00:00Z`)) / (7 * 86_400_000) : 0;
  const filled: string[] = [];
  if (ordered.length && span <= MAX_FILLED_WEEKS) for (let w = ordered[0]!; w <= ordered[ordered.length - 1]!; w = nextWeek(w)) filled.push(w);
  let running = 0n;
  for (const w of filled.length ? filled : ordered) {
    const c = byWeek.get(w) ?? 0n;
    running += c;
    weeks.push({ week: w, cost: fromMinor(c, decimals), cumulative: fromMinor(running, decimals) });
  }

  const types: NonNullable<BudgetReport["types"]> = [];
  for (const [i, b] of tables.entries()) {
    const r = perType[i]!;
    const spentBy = new Map<number, { spent: bigint; seconds: number }>();
    for (const g of r.groups) {
      const ref = g.by[0] as { type?: string; id?: number } | null;
      if (!ref || ref.type !== b.type || typeof ref.id !== "number") continue;
      spentBy.set(ref.id, { spent: minor(g.values[costKey], decimals), seconds: secondsOf(g.values[secondsKey]) });
    }
    const budgetBy = await budgets(db, schema, access, b.type, b.field, project, [...spentBy.keys()], decimals, MAX_BUDGET_ROWS + 1);
    // Only records the reader may see: a spend through a hidden record is in the project's total, not in a row.
    const rows = [...budgetBy.entries()].map(([id, budget]) => {
      const s = spentBy.get(id) ?? { spent: 0n, seconds: 0 };
      return { id, budget, spent: s.spent, seconds: s.seconds };
    });
    // Most over budget first; records without a budget after, by spend.
    rows.sort((x, y) => {
      if ((x.budget === null) !== (y.budget === null)) return x.budget === null ? 1 : -1;
      const dx = x.budget === null ? x.spent : x.spent - x.budget;
      const dy = y.budget === null ? y.spent : y.spent - y.budget;
      return dx === dy ? x.id - y.id : dx > dy ? -1 : 1;
    });
    const kept = rows.slice(0, MAX_BUDGET_ROWS);
    const named = await names(db, schema, access, b.type, kept.map((x) => x.id));
    types.push({
      type: b.type,
      field: b.field,
      path: b.path,
      rows: kept.map((x) => ({ record: { type: b.type, id: x.id }, name: named.get(x.id) ?? null, ...figures(x.budget, x.spent, x.seconds, decimals) })),
      truncated: rows.length > MAX_BUDGET_ROWS || r.truncated,
    });
  }

  return {
    ...head,
    configured: true,
    currency,
    decimals,
    total: { ...figures(projectBudget, spent, secondsOf(all!.values[secondsKey]), decimals), logs: all!.count },
    unrated: { logs: unrated!.count, seconds: secondsOf(unrated!.values[secondsKey]) },
    pending: (await costStatus(db)).pending,
    weeks,
    types,
  };
}
