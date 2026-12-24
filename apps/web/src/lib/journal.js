// The journal audit page's logic (GET /api/journal): filters in the address and in the API query, the text of each
// change, and where an event's record lives. Pure, so it is tested without a browser.

import { choicesOf, entityType } from "./schema.js";
import { formatValue } from "./format.js";
import { NOTE } from "./notes.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ entityTypes: { key: string, label: string }[], fields: { entityType: string, key: string, label: string }[] }} Retired
 * @typedef {{ seq: number, tx: number, at: string, actor: { id: number, login: string, name: string } | null,
 *   entityType: string, entityId: number, op: string, projectId: number | null, changes: Record<string, unknown>,
 *   source?: string | null, rule?: { key: string, name: string } | null }} JournalEvent
 * @typedef {{ actor: string, type: string, id: string, project: string, op: string, from: string, to: string }} JournalFilter
 *   Values as the filter bar holds them: ids as text, dates as "YYYY-MM-DD" (both days included), "" for any.
 * @typedef {{ key: string, label: string, before: string, after: string, pair: true } | { key: string, label: string, value: string, pair: false }} ChangeRow
 */

export const OPS = ["create", "update", "delete", "restore", "purge", "schema"];

/** Event types the server writes for changes that are not records, with their translation keys. */
export const SYSTEM_TYPES = [
  { key: "_schema", label: "journal.system.schema" },
  { key: "_settings", label: "journal.system.settings" },
  { key: "_pipeline", label: "journal.system.pipeline" },
  { key: "_member", label: "journal.system.members" },
  { key: "_view", label: "journal.system.view" },
  { key: "_follow", label: "journal.system.follow" },
  { key: "_deck", label: "journal.system.deck" },
  { key: "_user", label: "journal.system.user" },
  { key: "_role", label: "journal.system.role" },
];

/** Changes longer than this are cut, with a way to show all of it. */
export const MAX_VALUE_LENGTH = 120;

const FILTER_KEYS = /** @type {const} */ (["actor", "type", "id", "project", "op", "from", "to"]);

/** @returns {JournalFilter} */
export function emptyFilter() {
  return { actor: "", type: "", id: "", project: "", op: "", from: "", to: "" };
}

/**
 * The filter kept in the address, so a filtered journal can be shared as a link.
 * @param {string} search location.search
 * @returns {JournalFilter}
 */
export function readFilter(search) {
  const params = new URLSearchParams(search);
  const filter = emptyFilter();
  for (const k of FILTER_KEYS) filter[k] = params.get(k)?.trim() ?? "";
  return filter;
}

/**
 * @param {JournalFilter} filter
 * @returns {string} the query string for the address, with "?" when not empty
 */
export function writeFilter(filter) {
  const params = new URLSearchParams();
  for (const k of FILTER_KEYS) if (filter[k]) params.set(k, filter[k]);
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * The API query for one page: dates become the start of that day and the start of the day after `to` in the
 * reader's time zone, so both days are included; an id without a type and values that are not ids are left out.
 * @param {JournalFilter} filter
 * @param {{ before?: string | null, limit?: number }} [page] `before` is the `next` of the previous page
 * @returns {string} path below /api
 */
export function journalPath(filter, page = {}) {
  const params = new URLSearchParams();
  const id = (/** @type {string} */ v) => /^\d+$/.test(v);
  if (id(filter.actor)) params.set("actor", filter.actor);
  if (filter.type) params.set("type", filter.type);
  if (filter.type && id(filter.id)) params.set("id", filter.id);
  if (id(filter.project)) params.set("project", filter.project);
  if (OPS.includes(filter.op)) params.set("op", filter.op);
  const from = dayStart(filter.from, 0);
  const to = dayStart(filter.to, 1);
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (page.limit) params.set("limit", String(page.limit));
  if (page.before) params.set("before", page.before);
  const text = params.toString();
  return text ? `/journal?${text}` : "/journal";
}

/**
 * @param {string} day "YYYY-MM-DD"
 * @param {number} plus days to add
 * @returns {string | null} ISO time of local midnight
 */
function dayStart(day, plus) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plus);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * The label of an event's type: the schema's, a retired type's, a system type's translation key, or the key.
 * @param {string} type
 * @param {Schema} schema
 * @param {Retired} retired
 * @returns {{ text: string, translate: boolean }}
 */
export function typeLabel(type, schema, retired) {
  const system = SYSTEM_TYPES.find((s) => s.key === type);
  if (system) return { text: system.label, translate: true };
  return { text: entityType(schema, type)?.label ?? retired.entityTypes.find((r) => r.key === type)?.label ?? type, translate: false };
}

/**
 * A field's label: from the schema, else from the retired fields, else its key.
 * @param {string} type
 * @param {string} key
 * @param {Schema} schema
 * @param {Retired} retired
 */
export function fieldLabel(type, key, schema, retired) {
  return entityType(schema, type)?.fields.find((f) => f.key === key)?.label ?? retired.fields.find((f) => f.entityType === type && f.key === key)?.label ?? key;
}

/**
 * The changes of an event as rows of text. Record events hold `{ field: [before, after] }`; system events may also
 * hold plain values (`retired: true`). Fields that are not in the schema any more are shown as raw values.
 * @param {JournalEvent} event
 * @param {Schema} schema
 * @param {Retired} retired
 * @param {{ locale?: string, linkName?: (ref: { type: string, id: number }) => string | undefined }} [ctx]
 * @returns {ChangeRow[]}
 */
export function changeRows(event, schema, retired, ctx = {}) {
  const type = entityType(schema, event.entityType);
  return Object.entries(event.changes ?? {}).map(([key, change]) => {
    const label = fieldLabel(event.entityType, key, schema, retired);
    const field = type?.fields.find((f) => f.key === key);
    const text = (/** @type {unknown} */ v) => valueText(v, field, schema, ctx);
    if (Array.isArray(change) && change.length === 2) return { key, label, before: text(change[0]), after: text(change[1]), pair: true };
    return { key, label, value: text(change), pair: false };
  });
}

/**
 * @param {unknown} value
 * @param {Field | undefined} field
 * @param {Schema} schema
 * @param {{ locale?: string, linkName?: (ref: { type: string, id: number }) => string | undefined }} ctx
 */
export function valueText(value, field, schema, ctx) {
  if (value === null || value === undefined || value === "") return "";
  if (field) {
    try {
      const linkName = (/** @type {{ type: string, id: number }} */ ref) => ctx.linkName?.(ref) ?? refText(ref);
      const text = formatValue(field, value, { ...ctx, choices: choicesOf(schema, field), linkName });
      if (text !== "" || field.type !== "checkbox") return text;
      return "✗";
    } catch {
      // A value stored before the field changed type: shown raw below.
    }
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (isRef(value)) return refText(value);
  return JSON.stringify(value);
}

/**
 * @param {unknown} v
 * @returns {v is { type: string, id: number }}
 */
function isRef(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 2 && "type" in v && "id" in v);
}

/** @param {{ type: string, id: number }} ref */
function refText(ref) {
  return `${ref.type} #${ref.id}`;
}

/**
 * Cuts long text.
 * @param {string} text
 * @param {number} [max]
 * @returns {{ text: string, cut: boolean }}
 */
export function shorten(text, max = MAX_VALUE_LENGTH) {
  if (text.length <= max) return { text, cut: false };
  return { text: `${text.slice(0, max - 1).trimEnd()}…`, cut: true };
}

/**
 * Where an event's subject is shown: a project's page, a note's page, the record in its grid, or the admin page of
 * a system change; null when there is none (settings, views, follows, retired types).
 * @param {JournalEvent} event
 * @param {Schema} schema
 * @returns {string | null}
 */
export function eventLink(event, schema) {
  const { entityType: type, entityId: id, projectId } = event;
  if (type === "_schema") return "/admin/types";
  if (type === "_member" || type === "_pipeline") return projectId ? `/admin/projects/${projectId}` : null;
  if (type === "_user") return `/admin/users/${id}`;
  if (type === "_webhook") return "/admin/webhooks";
  const t = entityType(schema, type);
  if (!t) return null;
  if (type === "project") return `/projects/${id}`;
  if (type === NOTE.type && projectId) return `/projects/${projectId}/notes/${id}`;
  const only = `?f=${encodeURIComponent(JSON.stringify({ field: "id", op: "is", value: id }))}`;
  return t.projectScoped && projectId ? `/projects/${projectId}/${type}${only}` : `/data/${type}${only}`;
}

/**
 * Whether the event's transaction can be undone from here: record changes only (the server refuses the rest).
 * @param {JournalEvent} event
 */
export function undoable(event) {
  // A permanent delete cannot be undone (ADR-0081).
  return !event.entityType.startsWith("_") && event.op !== "purge";
}

/**
 * Whether an event starts its transaction's run in the list, so a bulk edit shows its undo action once.
 * @param {JournalEvent[]} events newest first
 * @param {number} index
 */
export function startsTx(events, index) {
  return index === 0 || events[index - 1]?.tx !== events[index]?.tx;
}

/** The reasons POST /api/undo gives for a record it cannot revert (apps/server/src/data/bulk.ts), translated. */
const CONFLICT_REASONS = /** @type {Record<string, string>} */ ({
  "the record no longer exists": "journal.conflict.gone",
  "already deleted": "journal.conflict.alreadyDeleted",
  "restored since": "journal.conflict.restoredSince",
  "deleted since": "journal.conflict.deletedSince",
  "changed again since": "journal.conflict.changedAgain",
});

/**
 * One undo conflict as text parts: the record, the field's label when the conflict is about a field, and the reason
 * as a translation key, or the server's own text for a reason this client does not know.
 * @param {{ type: string, id: number, field?: string, reason: string }} conflict
 * @param {Schema} schema
 * @param {Retired} retired
 * @returns {{ field: string | null, reasonKey: string | null, reason: string }}
 */
export function conflictParts(conflict, schema, retired) {
  return {
    field: conflict.field ? fieldLabel(conflict.type, conflict.field, schema, retired) : null,
    reasonKey: CONFLICT_REASONS[conflict.reason] ?? null,
    reason: conflict.reason,
  };
}
