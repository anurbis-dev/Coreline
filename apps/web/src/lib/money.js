// Money in the web client (ADR-0088), the pure part: the money model and the finance ability from the reader's
// settings, the state of a server-written cost cell, which subjects rates are set on, rate input, and the budget
// view's figures. Nothing here names an entity type: the model says which types and fields are money.

import { minorUnits, rateUnits } from "/shared/money.ts";
import { locale as uiLocale } from "../i18n/index.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ type: string, field: string, path: string }} BudgetEntry
 * @typedef {{ cost: string, bill: string | null, rateFrom: string[], hoursPerDay: number, budgets: BudgetEntry[] }} MoneyModel
 * @typedef {{ id: number, subject: { type: string, id: number }, effectiveFrom: string, unit: "hour" | "day", cost: string,
 *   bill: string | null, note: string, updatedBy: number | null, updatedAt: string }} Rate
 * @typedef {{ week: string, cost: number, cumulative: number }} BudgetWeek
 */

/** The money model's key in `/api/ui-settings`. */
export const MONEY_MODEL = 'money.model';
/** Whether the reader holds the finance ability, in `/api/ui-settings` (not a stored setting). */
export const MONEY_FINANCE = 'money.finance';

/**
 * A server-written cost with no value is shown as pending (not "no rate") while its record changed this recently:
 * the cost follower writes it a moment after the log (ADR-0088, normally under a second).
 */
export const PENDING_MS = 15_000;

/**
 * The money model as this reader gets it; null without one or without the finance ability (the server sends null).
 * @param {Record<string, unknown>} settings
 * @returns {MoneyModel | null}
 */
export function moneyModelOf(settings) {
  const m = /** @type {Record<string, unknown> | null | undefined} */ (settings[MONEY_MODEL]);
  if (!m || typeof m !== "object" || typeof m.cost !== "string") return null;
  const budgets = Array.isArray(m.budgets)
    ? /** @type {unknown[]} */ (m.budgets).flatMap((b) => {
        const x = /** @type {Record<string, unknown> | null} */ (b);
        return x && typeof x.type === "string" && typeof x.field === "string" && typeof x.path === "string" ? [{ type: x.type, field: x.field, path: x.path }] : [];
      })
    : [];
  return {
    cost: m.cost,
    bill: typeof m.bill === "string" ? m.bill : null,
    rateFrom: Array.isArray(m.rateFrom) ? m.rateFrom.filter((p) => typeof p === "string") : [],
    hoursPerDay: typeof m.hoursPerDay === "number" && m.hoursPerDay >= 1 && m.hoursPerDay <= 24 ? m.hoursPerDay : 8,
    budgets,
  };
}

/**
 * Whether the reader holds the finance ability (administrators do): rates and the budget view are offered only then.
 * @param {Record<string, unknown>} settings
 */
export function holdsFinance(settings) {
  return settings[MONEY_FINANCE] === true;
}

/** @param {Field} field */
export function isFinanceField(field) {
  return field.settings?.finance === true;
}

/** A field nobody edits in place: the server writes it (a time log's cost). @param {Field} field */
export function isReadOnlyField(field) {
  return field.settings?.readOnly === true;
}

/**
 * What a money cell shows. A server-written amount (read-only) without a value is "pending" while its record is
 * fresh, then "none" (no rate on the log's date, or costing is off), shown as a dash with the reason; any other empty
 * value is "empty". `until` is when a pending cell turns into "none".
 * @param {Field} field
 * @param {{ fields: Record<string, any> }} record
 * @param {number} [now]
 * @returns {{ state: "value" | "empty" | "pending" | "none", until?: number }}
 */
export function amountState(field, record, now = Date.now()) {
  const value = record.fields[field.key];
  if (value !== null && value !== undefined && value !== "") return { state: "value" };
  if (!isReadOnlyField(field)) return { state: "empty" };
  const changed = Date.parse(String(record.fields.updated_at ?? record.fields.created_at ?? ""));
  // A clock ahead of the server's counts as just changed, not as hours ago.
  if (Number.isFinite(changed) && now - changed < PENDING_MS) return { state: "pending", until: Math.min(changed, now) + PENDING_MS };
  return { state: "none" };
}

/**
 * The finance fields a role's row condition uses, following link paths, search fields and related conditions (the
 * records linking here, whose paths start at their own type) through the schema. The server ignores such a rule for
 * people without the finance ability (ADR-0088: the rows they saw would tell the values), so the role editor warns.
 * Query fields need no check: no row condition may read one (ADR-0070). Labels, for the warning.
 * @param {Schema} schema
 * @param {string} typeKey
 * @param {unknown} filter
 * @returns {string[]}
 */
export function financeFieldsIn(schema, typeKey, filter) {
  /** @type {Set<string>} */
  const out = new Set();
  const typeOf = (/** @type {string | undefined} */ key) => schema.entityTypes.find((x) => x.key === key);
  /** @param {unknown} path @param {string} from */
  const check = (path, from) => {
    if (typeof path !== "string") return;
    let type = typeOf(from);
    for (const part of path.split(".")) {
      const [key, typed] = part.split(":");
      const field = type?.fields.find((f) => f.key === key);
      if (!field) return;
      if (isFinanceField(field)) out.add(field.label);
      type = typeOf(typed ?? field.targets?.[0]);
    }
  };
  /** @param {unknown} node @param {string} from */
  const walk = (node, from) => {
    if (Array.isArray(node)) return node.forEach((n) => walk(n, from));
    if (!node || typeof node !== "object") return;
    const n = /** @type {Record<string, unknown>} */ (node);
    if (Array.isArray(n.and)) walk(n.and, from);
    if (Array.isArray(n.or)) walk(n.or, from);
    if (n.not) walk(n.not, from);
    if (typeof n.search === "string" && Array.isArray(n.fields)) n.fields.forEach((f) => check(f, from));
    if (typeof n.related === "string") {
      const [related, link] = n.related.split(".");
      if (related) {
        check(link, related);
        walk(n.where, related);
      }
    }
    if (typeof n.field === "string") check(n.field, from);
  };
  walk(filter, typeKey);
  return [...out];
}

/**
 * The types rates are set on: where each `rateFrom` path from the time log ends, in the model's order (the first
 * with a rate on a log's date wins). A path through a field the reader cannot see, or that no longer fits, is left
 * out.
 * @param {Schema} schema
 * @param {string} logType
 * @param {string[]} rateFrom
 * @returns {{ path: string, type: EntityType }[]}
 */
export function rateSubjects(schema, logType, rateFrom) {
  /** @type {{ path: string, type: EntityType }[]} */
  const out = [];
  for (const path of rateFrom) {
    let type = schema.entityTypes.find((x) => x.key === logType);
    for (const part of path.split(".")) {
      const [key, target] = part.split(":");
      const field = type?.fields.find((f) => f.key === key && f.type === "entity");
      const next = target ?? field?.targets?.[0];
      type = field && next ? schema.entityTypes.find((x) => x.key === next) : undefined;
      if (!type) break;
    }
    if (type && !out.some((s) => s.type.key === type?.key)) out.push({ path, type });
  }
  return out;
}

/**
 * Rates by subject (`type:id`), newest effective date first.
 * @param {Rate[]} rates
 * @returns {Map<string, Rate[]>}
 */
export function ratesBySubject(rates) {
  /** @type {Map<string, Rate[]>} */
  const out = new Map();
  for (const r of rates) {
    const key = `${r.subject.type}:${r.subject.id}`;
    const list = out.get(key) ?? [];
    list.push(r);
    out.set(key, list);
  }
  for (const list of out.values()) list.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : a.effectiveFrom > b.effectiveFrom ? -1 : 0));
  return out;
}

/**
 * The rate that holds on a day: the newest one effective on or before it.
 * @param {Rate[] | undefined} history newest first
 * @param {string} day `YYYY-MM-DD`
 */
export function rateOn(history, day) {
  return history?.find((r) => r.effectiveFrom <= day) ?? null;
}

/** The next rate after a day, if one is set ahead. @param {Rate[] | undefined} history newest first @param {string} day */
export function nextRate(history, day) {
  const later = (history ?? []).filter((r) => r.effectiveFrom > day);
  return later[later.length - 1] ?? null;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A rate from the editor's form, checked as the server checks it: a date, an amount of at most four decimals and not
 * negative, an optional bill rate. The error is an i18n key.
 * @param {{ effectiveFrom?: unknown, cost?: unknown, bill?: unknown, unit?: unknown, note?: unknown }} v
 * @returns {{ ok: true, value: { effectiveFrom: string, cost: string, bill: string | null, unit: "hour" | "day", note: string } } | { ok: false, error: string }}
 */
export function checkRate(v) {
  const date = typeof v.effectiveFrom === "string" ? v.effectiveFrom.trim() : "";
  if (!DAY_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return { ok: false, error: "rates.errorDate" };
  const amount = (/** @type {unknown} */ x) => (typeof x === "number" ? String(x) : typeof x === "string" ? x.trim().replace(",", ".") : "");
  const cost = amount(v.cost);
  const units = cost ? rateUnits(cost) : null;
  if (units === null || units < 0n) return { ok: false, error: "rates.errorAmount" };
  const billText = amount(v.bill);
  const billUnits = billText ? rateUnits(billText) : null;
  if (billText && (billUnits === null || billUnits < 0n)) return { ok: false, error: "rates.errorBill" };
  return { ok: true, value: { effectiveFrom: date, cost, bill: billText || null, unit: v.unit === "day" ? "day" : "hour", note: typeof v.note === "string" ? v.note.trim() : "" } };
}

/**
 * An amount in a currency, by the reader's locale; at least the currency's minor unit, up to `maxDecimals`.
 * @param {number | string | null | undefined} amount
 * @param {string} currency
 * @param {{ locale?: string, maxDecimals?: number }} [opts]
 */
export function formatMoney(amount, currency, opts = {}) {
  if (amount === null || amount === undefined || amount === "") return "";
  const min = minorUnits(currency);
  try {
    return new Intl.NumberFormat(opts.locale ?? uiLocale(), { style: "currency", currency, minimumFractionDigits: min, maximumFractionDigits: Math.max(min, opts.maxDecimals ?? min) }).format(Number(amount));
  } catch {
    return String(amount);
  }
}

/**
 * Hours from seconds, by the reader's locale, with one decimal at most.
 * @param {number} seconds
 * @param {string} [locale]
 */
export function hoursText(seconds, locale = uiLocale()) {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(seconds / 3600);
}

/**
 * Burn as a whole percent, null without a budget.
 * @param {number | null | undefined} burn spent ÷ budget
 */
export function burnPercent(burn) {
  return typeof burn === "number" && Number.isFinite(burn) ? Math.round(burn * 100) : null;
}

/**
 * The burn chart: the cumulative cost per week and the budget as a flat line. The scale tops at the larger of the two,
 * so an overrun shows above the budget line.
 * @param {BudgetWeek[] | undefined} weeks
 * @param {number | null | undefined} budget
 * @returns {{ dates: string[], spent: number[], budget: number | null, max: number }}
 */
export function burnChart(weeks, budget) {
  const list = Array.isArray(weeks) ? weeks.filter((w) => w && typeof w.week === "string" && typeof w.cumulative === "number") : [];
  const spent = list.map((w) => w.cumulative);
  const b = typeof budget === "number" && budget > 0 ? budget : null;
  return { dates: list.map((w) => w.week), spent, budget: b, max: Math.max(0, b ?? 0, ...spent) };
}

/**
 * How a budget row reads: over budget (variance above 0), close to it (burn at 90% or more), or neither.
 * @param {{ variance: number | null, burn: number | null }} row
 * @returns {"over" | "near" | "ok" | "none"}
 */
export function budgetTone(row) {
  if (row.variance === null) return "none";
  if (row.variance > 0) return "over";
  return row.burn !== null && row.burn >= 0.9 ? "near" : "ok";
}

/**
 * The time log type from the task model the reader got (ADR-0059), or null.
 * @param {Record<string, unknown>} settings
 */
export function timeLogTypeOf(settings) {
  const m = /** @type {{ timeLogs?: { type?: unknown } | null } | null | undefined} */ (settings['tasks.model']);
  return typeof m?.timeLogs?.type === "string" ? m.timeLogs.type : null;
}

/**
 * The cost field's currency (rates and budgets are in it); "USD" when the field carries none.
 * @param {Schema} schema
 * @param {string | null} logType
 * @param {MoneyModel} model
 */
export function costCurrency(schema, logType, model) {
  const field = schema.entityTypes.find((x) => x.key === logType)?.fields.find((f) => f.key === model.cost);
  return field?.settings?.currency ?? "USD";
}

/**
 * What the cost follower's status says, for the rates editor (ADR-0088: a recompute stays visible until it is done).
 * @param {{ pending?: unknown, behind?: unknown, problem?: unknown, on?: unknown, off?: unknown } | null} s
 * @returns {{ kind: "off" | "problem" | "working" | "done", count: number, text: string }}
 */
export function costingState(s) {
  if (!s) return { kind: "done", count: 0, text: "" };
  if (s.on === false) return { kind: "off", count: 0, text: typeof s.off === "string" ? s.off : "" };
  const pending = typeof s.pending === "number" ? s.pending : 0;
  if (pending > 0) return { kind: "working", count: pending, text: "" };
  if (typeof s.problem === "string" && s.problem) return { kind: "problem", count: 0, text: s.problem };
  // Journal events not yet read may queue logs: still working, with no count to show yet.
  if (typeof s.behind === "number" && s.behind > 0) return { kind: "working", count: 0, text: "" };
  return { kind: "done", count: 0, text: "" };
}
