// The board view of an entity page (ADR-0073), the pure part: which fields can make its columns, the columns of a
// field in order, where each record goes, and the writes that move cards from one column to another.

import { groupKey } from "./summaries.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").Choice} Choice
 * @typedef {import("./live-view.js").RecordData} RecordData
 * @typedef {{ key: string, label: string, color?: string, value: unknown }} BoardColumn `key` "" is the empty column;
 *   `value` is what a card dropped there gets (a choice key, a link), null for the empty column
 * @typedef {{ field: string | null, lanes: string | null, collapsed: string[] }} BoardConfig
 */

/** The most records a board places: it needs every record's value, as grouping does (ADR-0034). */
export const BOARD_LIMIT = 5000;
/** Records one read of the board asks for: the server's most (1,000) costs a fifth of five reads of 200 (ADR-0073). */
export const BOARD_PAGE = 1000;

/** Field types that can make a board's columns or lanes. */
const BOARD_TYPES = new Set(["status", "enum", "entity", "multi_entity", "multi_enum"]);
/** Of those, the ones that hold several values: a card shows in each of its values' columns. */
const MULTI_TYPES = new Set(["multi_entity", "multi_enum"]);
const CHOICE_TYPES = new Set(["status", "enum", "multi_enum"]);

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** @param {Field} field */
export const isBoardField = (field) => BOARD_TYPES.has(field.type) && !field.computed;

/** @param {Field} field */
export const isMultiField = (field) => MULTI_TYPES.has(field.type);

/**
 * The fields that can make a board's columns, in schema order.
 * @param {Field[]} fields
 */
export const boardFields = (fields) => fields.filter(isBoardField);

/**
 * The board config as stored, made to fit the fields there are now.
 * @param {unknown} raw
 * @param {Field[]} fields
 * @returns {BoardConfig}
 */
export function normalizeBoard(raw, fields) {
  const r = /** @type {Partial<BoardConfig> | null} */ (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null);
  const ok = (/** @type {unknown} */ k) => typeof k === "string" && fields.some((f) => f.key === k && isBoardField(f));
  const field = ok(r?.field) ? /** @type {string} */ (r?.field) : null;
  const lanes = ok(r?.lanes) && r?.lanes !== field ? /** @type {string} */ (r?.lanes) : null;
  const collapsed = field && Array.isArray(r?.collapsed) ? [...new Set(r.collapsed.filter((k) => typeof k === "string"))] : [];
  return { field, lanes, collapsed };
}

/**
 * The field a board takes when none is chosen: the first status, else the first board field.
 * @param {Field[]} fields
 * @returns {string | null}
 */
export function defaultBoardField(fields) {
  const options = boardFields(fields);
  return (options.find((f) => f.type === "status") ?? options[0])?.key ?? null;
}

/**
 * The column keys of a value: one for a single value, one per element for a list; "" for no value.
 * @param {Field} field
 * @param {unknown} value
 * @returns {string[]}
 */
export function valueKeys(field, value) {
  if (isMultiField(field)) {
    const list = Array.isArray(value) ? value : [];
    const keys = [...new Set(list.map(groupKey).filter((k) => k !== ""))];
    return keys.length ? keys : [""];
  }
  return [groupKey(value)];
}

/**
 * One element of a value by its column key, as a card dropped in that column gets it.
 * @param {Field} field
 * @param {unknown} value
 * @param {string} key
 */
function elementOf(field, value, key) {
  if (key === "") return null;
  const list = isMultiField(field) ? (Array.isArray(value) ? value : []) : [value];
  return list.find((v) => groupKey(v) === key) ?? null;
}

/**
 * The columns of a board: the empty column first, then, for choices, every choice in the list's order (a hidden
 * choice only while a record holds it), and for links, every value the records hold, by name. Values held but no
 * longer in the list come after the choices. The empty column of a choice field is left out while no record is in it;
 * a link field keeps it, as the place to unassign to.
 * @param {Field} field
 * @param {RecordData[]} records the records placed
 * @param {{ choices?: Choice[], label: (value: unknown) => string, noValue: string }} o `label` names a single value
 * @returns {BoardColumn[]}
 */
export function boardColumns(field, records, o) {
  /** @type {Map<string, unknown>} key → one element as held */
  const held = new Map();
  let empty = field.type === "entity" || field.type === "multi_entity";
  for (const r of records) {
    const value = r.fields[field.key];
    for (const key of valueKeys(field, value)) {
      if (key === "") empty = true;
      else if (!held.has(key)) held.set(key, elementOf(field, value, key));
    }
  }
  /** @type {BoardColumn[]} */
  const out = empty ? [{ key: "", label: o.noValue, value: null }] : [];
  if (CHOICE_TYPES.has(field.type)) {
    for (const c of o.choices ?? []) {
      if (c.hidden && !held.has(c.key)) continue;
      out.push({ key: c.key, label: c.label ?? c.key, ...(c.color ? { color: c.color } : {}), value: c.key });
      held.delete(c.key);
    }
  }
  const rest = [...held].map(([key, value]) => ({ key, label: o.label(value) || key, value }));
  rest.sort((a, b) => collator.compare(a.label, b.label) || (a.key < b.key ? -1 : 1));
  out.push(...rest);
  return out;
}

/**
 * Places records in columns (and lanes), keeping the view's order inside each.
 * @param {number[]} ids in the view's order
 * @param {(id: number) => string[]} keysOf a record's column keys
 * @returns {Map<string, number[]>}
 */
export function placeCards(ids, keysOf) {
  /** @type {Map<string, number[]>} */
  const out = new Map();
  for (const id of ids)
    for (const key of keysOf(id)) {
      const list = out.get(key);
      if (list) list.push(id);
      else out.set(key, [id]);
    }
  return out;
}

/**
 * A record's value after its card moves from one column to another. A single value becomes the target's; a list
 * loses the source's element and gains the target's, so the other elements (co-assignees) stay. Undefined when nothing
 * changes.
 * @param {Field} field
 * @param {unknown} value the record's value now
 * @param {string} from the source column's key
 * @param {BoardColumn} to
 * @returns {{ value: unknown } | undefined}
 */
export function movedValue(field, value, from, to) {
  if (from === to.key) return undefined;
  if (!isMultiField(field)) {
    if (groupKey(value) === to.key) return undefined;
    return { value: to.value ?? null };
  }
  const list = Array.isArray(value) ? value : [];
  const next = list.filter((v) => from === "" || groupKey(v) !== from);
  if (to.key !== "" && !next.some((v) => groupKey(v) === to.key)) next.push(to.value);
  if (next.length === list.length && next.every((v, i) => groupKey(v) === groupKey(list[i]))) return undefined;
  return { value: next };
}

/**
 * The batch that moves cards (ADR-0073): one update per record that changes, with the version it was read at, so the
 * whole move is one journal transaction and one undo.
 * @param {Field} field
 * @param {{ record: RecordData, from: string }[]} cards each card with the column it leaves
 * @param {BoardColumn} to
 * @returns {{ op: "update", type: string, id: number, version: number, fields: Record<string, unknown> }[]}
 */
export function moveOps(field, cards, to) {
  /** @type {Map<number, { record: RecordData, value: unknown }>} */
  const next = new Map();
  for (const { record, from } of cards) {
    // A record dragged from two of its columns at once moves from each, one after the other.
    const current = next.get(record.id)?.value ?? record.fields[field.key];
    const moved = movedValue(field, current, from, to);
    if (moved) next.set(record.id, { record, value: moved.value });
  }
  return [...next.values()].map(({ record, value }) => ({ op: "update", type: record.type, id: record.id, version: record.version, fields: { [field.key]: value } }));
}
