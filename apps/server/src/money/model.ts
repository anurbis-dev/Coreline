// The money model (ADR-0088): which time log fields hold cost and bill, which paths from a time log choose its rate,
// and which money fields are budgets. A setting, so costing works on any schema (rule 1); the time log type and its
// date, duration and person fields come from the task model (ADR-0059).

import type { Access } from "../auth/permissions.ts";
import { isFinanceField, isReadOnlyField } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import type { TasksModel, TimeLogsModel } from "../tasks/model.ts";

export interface BudgetEntry {
  /** The budgeted type and its money field. */
  type: string;
  field: string;
  /** Link path from the time log to a record of `type` (`project`, `task.entity`). */
  path: string;
}

export interface MoneyModel {
  /** Currency field on the time log type that the server fills with the cost. */
  cost: string;
  /** Optional currency field for the billable amount. */
  bill: string | null;
  /** Link paths from the time log; the first whose record has a rate on the log's date gives it. */
  rateFrom: string[];
  /** Hours in a working day, for day rates. */
  hoursPerDay: number;
  budgets: BudgetEntry[];
}

const KEY = /^[a-z][a-z0-9_]{0,39}$/;
/** `field[:type]` segments joined by dots, at most 3 hops. */
const PATH = /^[a-z][a-z0-9_]{0,39}(:[a-z][a-z0-9_]{0,39})?(\.[a-z][a-z0-9_]{0,39}(:[a-z][a-z0-9_]{0,39})?){0,2}$/;
export const MAX_RATE_PATHS = 5;
export const MAX_BUDGETS = 10;

/** Shape only; `checkMoneyModel` checks it against a schema. */
export function isMoneyModel(v: unknown): v is MoneyModel {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => !["cost", "bill", "rateFrom", "hoursPerDay", "budgets"].includes(k))) return false;
  if (typeof o.cost !== "string" || !KEY.test(o.cost)) return false;
  if (o.bill !== undefined && o.bill !== null && (typeof o.bill !== "string" || !KEY.test(o.bill))) return false;
  if (!Array.isArray(o.rateFrom) || o.rateFrom.length === 0 || o.rateFrom.length > MAX_RATE_PATHS || !o.rateFrom.every((p) => typeof p === "string" && PATH.test(p))) return false;
  if (new Set(o.rateFrom).size !== o.rateFrom.length) return false;
  if (o.hoursPerDay !== undefined && !(typeof o.hoursPerDay === "number" && o.hoursPerDay >= 1 && o.hoursPerDay <= 24 && Math.abs(Math.round(o.hoursPerDay * 100) - o.hoursPerDay * 100) < 1e-9)) return false;
  if (o.budgets === undefined) return true;
  return (
    Array.isArray(o.budgets) &&
    o.budgets.length <= MAX_BUDGETS &&
    o.budgets.every((b) => {
      if (b === null || typeof b !== "object" || Array.isArray(b)) return false;
      const e = b as Record<string, unknown>;
      return Object.keys(e).every((k) => k === "type" || k === "field" || k === "path") && typeof e.type === "string" && KEY.test(e.type) && typeof e.field === "string" && KEY.test(e.field) && typeof e.path === "string" && PATH.test(e.path);
    }) &&
    new Set(o.budgets.map((b) => `${(b as BudgetEntry).type}.${(b as BudgetEntry).field}`)).size === o.budgets.length
  );
}

/** A model with every key present. */
export function normalizeMoney(m: MoneyModel): MoneyModel {
  return { cost: m.cost, bill: m.bill ?? null, rateFrom: [...m.rateFrom], hoursPerDay: m.hoursPerDay ?? 8, budgets: (m.budgets ?? []).map((b) => ({ type: b.type, field: b.field, path: b.path })) };
}

export interface PathHop {
  /** The type the hop starts from and its link field. */
  owner: string;
  field: string;
  /** The types the hop may arrive at: the link's targets, or the one named after a colon. */
  targets: string[];
}

/** The hops of a link path from a type, or what is wrong. Every hop but the last must arrive at one type. */
export function walkPath(types: LoadedSchema["types"], from: string, path: string): { hops: PathHop[] } | { problem: string } {
  const hops: PathHop[] = [];
  let owner = from;
  const segments = path.split(".");
  for (let i = 0; i < segments.length; i++) {
    const [key = "", typed] = (segments[i] ?? "").split(":");
    const t = types.get(owner);
    if (!t) return { problem: `unknown entity type "${owner}"` };
    const f = t.fields.get(key);
    if (!f) return { problem: `"${owner}" has no field "${key}"` };
    if (f.def.type !== "entity") return { problem: `"${owner}.${key}" is not a single link` };
    const all = f.def.targets ?? [];
    if (typed !== undefined && !all.includes(typed)) return { problem: `"${owner}.${key}" does not link to "${typed}"` };
    const targets: string[] = typed !== undefined ? [typed] : [...all];
    if (targets.length === 0) return { problem: `"${owner}.${key}" links to no live type` };
    if (i < segments.length - 1 && targets.length !== 1) return { problem: `"${owner}.${key}" links to several types; name one as "${key}:<type>"` };
    hops.push({ owner, field: key, targets });
    owner = targets[0]!;
  }
  return { hops };
}

/** The time log part of the task model, when it is set. */
export function timeLogsOf(tasks: TasksModel | null): TimeLogsModel | null {
  return tasks?.timeLogs ?? null;
}

/** What is wrong with the model on this schema and task model, or null. */
export function checkMoneyModel(schema: LoadedSchema, given: MoneyModel, tasks: TasksModel | null): string | null {
  const m = normalizeMoney(given);
  const logs = timeLogsOf(tasks);
  if (!logs) return "money needs tasks.model.timeLogs (ADR-0059)";
  const types = schema.types;
  const logType = types.get(logs.type);
  if (!logType) return `unknown entity type "${logs.type}"`;
  const duration = logType.fields.get(logs.duration);
  if (!duration || duration.def.type !== "duration") return `"${logs.type}.${logs.duration}" is not a duration field (seconds)`;
  const date = logType.fields.get(logs.date);
  if (!date || date.def.type !== "date") return `"${logs.type}.${logs.date}" is not a date field`;
  let currency: string | null = null;
  for (const which of ["cost", "bill"] as const) {
    const key = m[which];
    if (key === null) continue;
    const f = logType.fields.get(key);
    if (!f) return `${which}: "${logs.type}" has no field "${key}"`;
    if (f.def.type !== "currency" || f.storage.kind === "query") return `${which}: "${logs.type}.${key}" is not a stored money field`;
    if (!isFinanceField(f)) return `${which}: "${logs.type}.${key}" must be a finance field (settings.finance), so only finance holders see it`;
    if (!isReadOnlyField(f)) return `${which}: "${logs.type}.${key}" must be read-only (settings.readOnly): the server writes it`;
    if (which === "cost") currency = f.settings.currency as string;
    else if (f.settings.currency !== currency) return `bill: "${logs.type}.${key}" must be in ${currency}, the cost field's currency`;
  }
  if (m.bill !== null && m.bill === m.cost) return "cost and bill must be different fields";
  for (const p of m.rateFrom) {
    const w = walkPath(types, logs.type, p);
    if ("problem" in w) return `rateFrom "${p}": ${w.problem}`;
  }
  for (const b of m.budgets) {
    const t = types.get(b.type);
    if (!t) return `budgets: unknown entity type "${b.type}"`;
    const f = t.fields.get(b.field);
    if (!f) return `budgets: "${b.type}" has no field "${b.field}"`;
    if (f.def.type !== "currency" || f.storage.kind === "query") return `budgets: "${b.type}.${b.field}" is not a stored money field`;
    if (f.settings.currency !== currency) return `budgets: "${b.type}.${b.field}" must be in ${currency}, the cost field's currency`;
    const w = walkPath(types, logs.type, b.path);
    if ("problem" in w) return `budgets: path "${b.path}": ${w.problem}`;
    if (!w.hops[w.hops.length - 1]?.targets.includes(b.type)) return `budgets: path "${b.path}" from "${logs.type}" does not reach "${b.type}"`;
  }
  return null;
}

/** The currency of the cost field (the studio's money currency), or null without a usable model. */
export function moneyCurrency(schema: LoadedSchema, m: MoneyModel | null, tasks: TasksModel | null): string | null {
  const logs = timeLogsOf(tasks);
  if (!m || !logs) return null;
  const c = schema.types.get(logs.type)?.fields.get(m.cost)?.settings.currency;
  return typeof c === "string" ? c : null;
}

/** The model as a reader sees it (rule 3): null for anyone without the finance ability, or when it no longer fits. */
export function moneyFor(m: MoneyModel | null, tasks: TasksModel | null, access: Access): MoneyModel | null {
  if (!m || !access.finance) return null;
  // Checked on the reader's schema: a type or field they may not see makes the whole model unusable for them.
  if (checkMoneyModel(access.schema, m, tasks) !== null) return null;
  return normalizeMoney(m);
}
