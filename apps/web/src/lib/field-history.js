// A field's history on the record page, and the reader's journal (ADR-0068), the pure part: the activity feed's
// events (`GET /api/activity`, already limited to what the reader may see) as rows of who, when, and what changed.

import { t } from "../i18n/index.js";
import { byLabel } from "./automation.js";
import { valueText } from "./journal.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ seq: number, tx: number, at: string, op: string, type: string, id: number, display: string | null, project: number | null,
 *   actor: { id: number, login: string, name: string } | null, changes: Record<string, unknown>,
 *   automation?: { rule: { key: string, name: string } | null } }} ActivityEvent
 *   `automation`: written by a rule on the actor's behalf (ADR-0087), the rule named to administrators only
 * @typedef {{ seq: number, at: string, who: string | null, op: string, before: string, after: string }} HistoryRow
 */

/**
 * One field's changes, newest first: the value before and after each change (a record's creation has only "after").
 * @param {ActivityEvent[]} events the feed for this record and field
 * @param {Field} field
 * @param {Schema} schema
 * @param {{ locale?: string, linkName?: (ref: { type: string, id: number }) => string | undefined }} [ctx]
 * @returns {HistoryRow[]}
 */
export function fieldHistory(events, field, schema, ctx = {}) {
  /** @type {HistoryRow[]} */
  const rows = [];
  for (const e of events) {
    if (!(field.key in (e.changes ?? {}))) continue;
    const change = e.changes[field.key];
    const pair = Array.isArray(change) && change.length === 2 && e.op !== "create";
    rows.push({
      seq: e.seq,
      at: e.at,
      who: e.automation ? byLabel(e.actor?.name ?? t("history.server"), e.automation) : (e.actor?.name ?? null),
      op: e.op,
      before: pair ? valueText(change[0], field, schema, ctx) : "",
      after: valueText(pair ? change[1] : Array.isArray(change) && change.length === 2 ? change[1] : change, field, schema, ctx),
    });
  }
  return rows;
}

/**
 * The journal page's filter, as the address keeps it, and the activity query for one page of it.
 * @typedef {{ project: string, type: string, op: string, from: string, to: string, mine: boolean, field: string }} HistoryFilter
 */

/** @returns {HistoryFilter} */
export function emptyHistoryFilter() {
  return { project: "", type: "", op: "", from: "", to: "", mine: false, field: "" };
}

const OPS = ["create", "update", "delete", "restore", "purge"];
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ID = /^\d+$/;

/**
 * @param {string} search location.search
 * @returns {HistoryFilter}
 */
export function readHistoryFilter(search) {
  const p = new URLSearchParams(search);
  return {
    project: ID.test(p.get("project") ?? "") ? String(p.get("project")) : "",
    type: p.get("type") ?? "",
    op: OPS.includes(p.get("op") ?? "") ? String(p.get("op")) : "",
    from: DAY.test(p.get("from") ?? "") ? String(p.get("from")) : "",
    to: DAY.test(p.get("to") ?? "") ? String(p.get("to")) : "",
    mine: p.get("mine") === "1",
    field: p.get("type") ? (p.get("field") ?? "") : "",
  };
}

/**
 * @param {HistoryFilter} f
 * @returns {string} "?…" or ""
 */
export function writeHistoryFilter(f) {
  const p = new URLSearchParams();
  for (const k of /** @type {const} */ (["project", "type", "op", "from", "to"])) if (f[k]) p.set(k, f[k]);
  if (f.type && f.field) p.set("field", f.field);
  if (f.mine) p.set("mine", "1");
  const s = p.toString();
  return s ? `?${s}` : "";
}

/**
 * The activity path for one page: days become local midnights (both days included).
 * @param {HistoryFilter} f
 * @param {{ me?: number | null, before?: number | null, limit?: number }} [o]
 */
export function historyPath(f, o = {}) {
  const p = new URLSearchParams();
  if (f.project) p.set("project", f.project);
  if (f.type) p.set("type", f.type);
  if (f.type && f.field) p.set("field", f.field);
  if (f.op) p.set("op", f.op);
  const from = midnight(f.from, 0);
  const to = midnight(f.to, 1);
  if (from) p.set("from", from);
  if (to) p.set("to", to);
  if (f.mine && o.me) p.set("actor", String(o.me));
  if (o.before) p.set("before", String(o.before));
  p.set("limit", String(o.limit ?? 50));
  return `/activity?${p}`;
}

/**
 * @param {string} day
 * @param {number} plus
 */
function midnight(day, plus) {
  const m = DAY.exec(day);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plus).toISOString();
}
