// What value a filter condition takes, by field type and operator, and how typed text becomes that value.
// The operators themselves come from the shared filter language (OPERATORS_BY_TYPE).

import { durationText, readDuration } from "./duration.js";

/**
 * @typedef {"text" | "number" | "duration" | "choice" | "bool" | "date" | "datetime" | "link"} InputKind
 *   "duration": seconds, typed as people write them ("1h 30m", "90m"; lib/duration.js)
 * @typedef {{ kind: "none" } | { kind: "relative" } | { kind: "calendar" } | { kind: "types" }
 *   | { kind: "scalar" | "list" | "range", input: InputKind }} ValueKind
 */

const NO_VALUE = new Set(["is_null", "is_not_null"]);
const RELATIVE = new Set(["in_last", "not_in_last", "in_next", "not_in_next"]);
const CALENDAR = new Set(["in_calendar", "not_in_calendar"]);
const LIST = new Set(["in", "not_in", "contains_any"]);

/**
 * The kind of input for one value of a field type (for list fields: one element).
 * @param {string} fieldType
 * @returns {InputKind}
 */
export function inputKind(fieldType) {
  switch (fieldType) {
    case "enum":
    case "status":
    case "multi_enum":
      return "choice";
    case "number":
    case "percent":
    case "currency":
    case "timecode":
      return "number";
    case "duration":
      return "duration";
    case "checkbox":
      return "bool";
    case "date":
      return "date";
    case "datetime":
      return "datetime";
    case "entity":
    case "multi_entity":
      return "link";
    default:
      return "text";
  }
}

/**
 * @param {string} fieldType
 * @param {string} op
 * @returns {ValueKind}
 */
export function valueKind(fieldType, op) {
  if (NO_VALUE.has(op)) return { kind: "none" };
  if (RELATIVE.has(op)) return { kind: "relative" };
  if (CALENDAR.has(op)) return { kind: "calendar" };
  if (op === "type_is" || op === "type_is_not") return { kind: "types" };
  const input = inputKind(fieldType);
  if (op === "between") return { kind: "range", input };
  if (LIST.has(op)) return { kind: "list", input };
  return { kind: "scalar", input };
}

/**
 * A starting value for a new condition, so a fresh row is already a valid filter when possible.
 * @param {ValueKind} kind
 * @returns {unknown}
 */
export function defaultValue(kind) {
  switch (kind.kind) {
    case "none":
      return undefined;
    case "relative":
      return { n: 7, unit: "day" };
    case "calendar":
      return { offset: 0, unit: "week" };
    case "types":
      return [];
    case "list":
      return [];
    case "range":
      return [null, null];
    default:
      return kind.input === "bool" ? true : null;
  }
}

/**
 * Text from an input element to a filter value; null when the text is not a value of that kind.
 * @param {InputKind} input
 * @param {string} text
 * @returns {unknown}
 */
export function parseInput(input, text) {
  const s = text.trim();
  if (s === "") return null;
  switch (input) {
    case "number": {
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    }
    case "duration":
      return readDuration(s);
    case "bool":
      return s === "true";
    case "datetime": {
      // <input type="datetime-local"> gives local time without a zone; the filter language takes UTC.
      const at = new Date(s);
      return Number.isNaN(at.getTime()) ? null : at.toISOString();
    }
    case "link": {
      const m = /^([a-z0-9_]+):(\d+)$/.exec(s);
      if (s === "me") return { me: true };
      if (s === MY_PROJECTS) return { myProjects: true };
      return m ? { type: m[1], id: Number(m[2]) } : null;
    }
    default:
      return s;
  }
}

/**
 * The input text for a filter value (the reverse of parseInput).
 * @param {InputKind} input
 * @param {unknown} value
 */
export function formatInput(input, value) {
  if (value === null || value === undefined) return "";
  if (input === "duration" && typeof value === "number") return durationText(value);
  if (input === "datetime" && typeof value === "string") {
    const at = new Date(value);
    const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
  }
  if (input === "link" && typeof value === "object") {
    const v = /** @type {{ me?: boolean, myProjects?: boolean, type?: string, id?: number }} */ (value);
    return v.me ? "me" : v.myProjects ? MY_PROJECTS : `${v.type}:${v.id}`;
  }
  return String(value);
}

/** The input text that stands for `{ "myProjects": true }` (ADR-0022): the list of the reader's projects. */
export const MY_PROJECTS = "myProjects";

/**
 * Whether a value is `{ "myProjects": true }`: a whole list value on its own, offered for `in` / `not_in` on
 * project links and on a project's id.
 * @param {unknown} value
 */
export function isMyProjects(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) && /** @type {{ myProjects?: unknown }} */ (value).myProjects === true && Object.keys(value).length === 1;
}

/**
 * Whether an operator takes `{ "myProjects": true }`: only `in` and `not_in` (the shared validator refuses others).
 * @param {string} op
 */
export function takesMyProjects(op) {
  return op === "in" || op === "not_in";
}

/**
 * Whether a condition can be sent: every needed value is filled in.
 * @param {{ field: string, op: string, value?: unknown }} c
 * @param {string} fieldType
 */
export function isComplete(c, fieldType) {
  const kind = valueKind(fieldType, c.op);
  switch (kind.kind) {
    case "none":
      return true;
    case "relative":
    case "calendar":
      return typeof c.value === "object" && c.value !== null;
    case "types":
      return Array.isArray(c.value) && c.value.length > 0;
    case "list":
      return (Array.isArray(c.value) && c.value.length > 0) || (isMyProjects(c.value) && takesMyProjects(c.op));
    case "range":
      return Array.isArray(c.value) && c.value.length === 2 && c.value.every((v) => v !== null && v !== undefined);
    default:
      return c.value !== null && c.value !== undefined && c.value !== "";
  }
}

/**
 * Drops incomplete conditions and empty groups, so a half-edited filter still applies what is filled in.
 * @param {any} node
 * @param {(field: string) => string | undefined} typeOf field type by field key
 * @returns {any} the cleaned filter or null
 */
export function cleanFilter(node, typeOf) {
  if (!node || typeof node !== "object") return null;
  for (const key of ["and", "or"]) {
    if (Array.isArray(node[key])) {
      const items = node[key].map((/** @type {any} */ n) => cleanFilter(n, typeOf)).filter(Boolean);
      return items.length ? { [key]: items } : null;
    }
  }
  if ("field" in node) {
    const type = typeOf(node.field);
    // A field the editor does not offer (a path through links such as entity.code) is kept as it is.
    if (!type) return node;
    if (!isComplete(node, type)) return null;
    return node.value === undefined ? { field: node.field, op: node.op } : { field: node.field, op: node.op, value: node.value };
  }
  // Nodes the editor does not draw (not, search) are kept as they are.
  return node;
}
