// Column summaries (plan F3, ADR-0048), the pure part: which operations a column offers by its field type, the
// /api/aggregate request for a page's summaries and grouping, and the group keys that tie the server's groups to the
// grid's group rows. Summaries cover every record the filter matches, not only the rows loaded.

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ op: string }} Summary a column's summary in the page config
 * @typedef {{ key: string, op: string, field?: string }} AggregateSpec
 */

/** The server's limits on one /api/aggregate request (ADR-0048). */
export const MAX_SUMMARIES = 20;
export const MAX_SUMMARY_LEVELS = 3;

// The shared package's type families (packages/shared/src/schema.ts; summaries.test.js keeps them equal).
export const NUMBER_TYPES = new Set(["number", "percent", "duration", "currency", "timecode"]);
const DATE_TYPES = new Set(["date", "datetime"]);
const CHOICE_TYPES = new Set(["status", "enum", "checkbox"]);
const DISTINCT_TYPES = new Set(["entity", "multi_entity", "tags", "multi_enum", "text", "url", "email", "color"]);
/** Field types that cannot be summarized (no value to count or compare). */
const NONE = new Set(["longtext", "file", "image", "thumbnail", "step_tasks", "rollup"]);

/**
 * The operations a column offers, in menu order (the plan's F3 table). Every field can count records with or without
 * a value; numbers add sum / average / min / max, dates the earliest and latest, choices a breakdown, and links,
 * lists and text the number of distinct values.
 * @param {Field} field
 * @returns {string[]}
 */
export function summaryOps(field) {
  // Query fields (ADR-0070) summarize like stored fields of their derived type, with the reader's own values.
  if (NONE.has(field.type)) return [];
  const ops = [];
  if (NUMBER_TYPES.has(field.type)) ops.push("sum", "avg", "min", "max");
  if (DATE_TYPES.has(field.type)) ops.push("earliest", "latest");
  if (CHOICE_TYPES.has(field.type)) ops.push("breakdown");
  if (DISTINCT_TYPES.has(field.type)) ops.push("count_distinct");
  ops.push("count_value", "count_empty");
  return ops;
}

/**
 * The aggregates to ask for: one per column with a summary its field still allows. Keys are the column keys.
 * @param {Record<string, Summary>} summaries
 * @param {(key: string) => Field | undefined} fieldOf
 * @returns {AggregateSpec[]}
 */
export function aggregateSpecs(summaries, fieldOf) {
  /** @type {AggregateSpec[]} */
  const out = [];
  for (const [key, s] of Object.entries(summaries)) {
    const field = fieldOf(key);
    if (!field || !s || !summaryOps(field).includes(s.op)) continue;
    out.push({ key, op: s.op, field: key });
  }
  return out.slice(0, MAX_SUMMARIES);
}

/**
 * A value as a group key, the same on the client and for the server's group values: "" for no value, `type:id` for
 * a link, lists as their elements in order, other values as text.
 * @param {unknown} value
 * @returns {string}
 */
export function groupKey(value) {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return "";
  if (Array.isArray(value)) return JSON.stringify(value.map(groupKey));
  if (typeof value === "object") {
    const v = /** @type {{ type?: unknown, id?: unknown }} */ (value);
    if (typeof v.type === "string" && v.id !== undefined) return `${v.type}:${v.id}`;
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * The path of a group row as `groupRows` builds it (`/field=key/field=key`), from a server group's values.
 * @param {string[]} fields the group levels, outermost first
 * @param {unknown[]} by the server's values for those levels
 */
export function groupPath(fields, by) {
  return by.map((v, i) => `/${fields[i]}=${groupKey(v)}`).join("");
}

/**
 * Whether the server can summarize each group as the grid groups it: the grid groups a list by the whole list and a
 * date-time by its exact value, the server by element and by period, so those levels get totals only.
 * @param {(Field | undefined)[]} levels
 */
export function groupsComparable(levels) {
  return levels.every((f) => f !== undefined && !["multi_entity", "tags", "multi_enum", "datetime"].includes(f.type));
}

/**
 * Keeps the summaries of a stored page config that are well formed; fields are checked when the request is made.
 * @param {unknown} raw
 * @returns {Record<string, Summary>}
 */
export function cleanSummaries(raw) {
  /** @type {Record<string, Summary>} */
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, s] of Object.entries(raw)) {
    const op = /** @type {{ op?: unknown } | null} */ (s)?.op;
    if (typeof op === "string" && op) out[key] = { op };
  }
  return out;
}
