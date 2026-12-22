// The board view of an entity page (ADR-0073), the pure part: which fields can make its columns, the columns of a
// field in order, where each record goes, and the writes that move cards from one column to another.

import { groupKey } from "./summaries.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").Choice} Choice
 * @typedef {import("./live-view.js").RecordData} RecordData
 * @typedef {{ key: string, label: string, color?: string, value: unknown }} BoardColumn `key` "" is the empty column;
 *   `value` is what a card dropped there gets (a choice key, a link), null for the empty column
 * @typedef {{ field: string | null, lanes: string | null, collapsed: string[], collapsedLanes: string[], showEmptyLanes: boolean }}
 *   BoardConfig `collapsed` holds column keys, `collapsedLanes` lane keys; `showEmptyLanes` draws lanes with no card
 * @typedef {import("./ui-settings.js").WorkloadModel} WorkloadModel
 * @typedef {import("./ui-settings.js").TasksModel} TasksModel
 * @typedef {{ count: number, days: number | null }} ColumnLoad open tasks in a column and their summed bid in days
 * @typedef {{ capacity: number, taskDays: number, booked: number, leave: number, load: number | null, over: boolean }} WeekCell
 *   one person's week as `/api/workload` gives it (ADR-0064)
 * @typedef {"normal" | "full" | "over"} WeekLevel under 100 %, 100–120 %, above 120 % (or work with no capacity)
 */

/** The most people one workload read takes (the server's `MAX_PEOPLE`). */
export const WEEK_PEOPLE = 500;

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
  const keys = (/** @type {unknown} */ list) => (Array.isArray(list) ? [...new Set(list.filter((k) => typeof k === "string"))] : []);
  const collapsed = field ? keys(r?.collapsed) : [];
  const collapsedLanes = lanes ? keys(r?.collapsedLanes) : [];
  return { field, lanes, collapsed, collapsedLanes, showEmptyLanes: r?.showEmptyLanes === true };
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

/** The key of a cell: a lane and a column. @param {string} lane @param {string} column */
export const cellKey = (lane, column) => `${lane}\u0000${column}`;

/**
 * A record's cell keys: each of its lanes with each of its columns. Without lanes, the lane key is "".
 * @param {string[]} lanes
 * @param {string[]} columns
 */
export const cellKeys = (lanes, columns) => lanes.flatMap((l) => columns.map((c) => cellKey(l, c)));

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
 * whole move is one journal transaction and one undo. With `lane`, a drop in another lane also writes the lane field
 * in the same update; a card whose source lane is unknown (`fromLane` undefined) keeps its lanes.
 * @param {Field} field
 * @param {{ record: RecordData, from: string, fromLane?: string }[]} cards each card with the column (and lane) it leaves
 * @param {BoardColumn | null} to the column dropped in; null keeps each card's columns (a move to another lane only)
 * @param {{ field: Field, to: BoardColumn }} [lane] the lane field and the lane dropped in
 * @returns {{ op: "update", type: string, id: number, version: number, fields: Record<string, unknown> }[]}
 */
export function moveOps(field, cards, to, lane) {
  /** @type {Map<number, { record: RecordData, fields: Record<string, unknown> }>} */
  const next = new Map();
  for (const { record, from, fromLane } of cards) {
    // A record dragged from two of its columns at once moves from each, one after the other.
    const entry = next.get(record.id) ?? { record, fields: {} };
    const current = (/** @type {Field} */ f) => (f.key in entry.fields ? entry.fields[f.key] : record.fields[f.key]);
    const moved = to ? movedValue(field, current(field), from, to) : undefined;
    if (moved) entry.fields[field.key] = moved.value;
    if (lane && fromLane !== undefined) {
      const movedLane = movedValue(lane.field, current(lane.field), fromLane, lane.to);
      if (movedLane) entry.fields[lane.field.key] = movedLane.value;
    }
    if (Object.keys(entry.fields).length) next.set(record.id, entry);
  }
  return [...next.values()].map(({ record, fields }) => ({ op: "update", type: record.type, id: record.id, version: record.version, fields }));
}

/**
 * The aggregate read of a board's column load (ADR-0073, ADR-0064): open tasks and their summed bid per column, for a
 * column field on the workload model's task type that links to its person type. Null when the board has no load: no
 * model, another type or field, or a bid field the reader cannot see (the server leaves such a model out or the field
 * out of the reader's schema).
 * @param {{ workload: WorkloadModel | null, tasks: TasksModel | null, typeKey: string, field: Field, filter: unknown,
 *   closed: string[], has: (key: string) => boolean }} o `closed`: the status values whose tasks no longer count
 * @returns {Record<string, unknown> | null}
 */
export function loadQuery(o) {
  const { workload, tasks, field } = o;
  if (!workload || !tasks || tasks.type !== o.typeKey) return null;
  if (field.type !== "entity" && field.type !== "multi_entity") return null;
  if (!(field.targets ?? []).includes(workload.person) || !o.has(workload.tasks.bid)) return null;
  const parts = [];
  if (o.filter) parts.push(o.filter);
  if (tasks.status && o.closed.length && o.has(tasks.status)) parts.push({ field: tasks.status, op: "not_in", value: o.closed });
  return {
    type: o.typeKey,
    ...(parts.length ? { filter: parts.length === 1 ? parts[0] : { and: parts } } : {}),
    aggregates: [{ key: "bid", op: "sum", field: workload.tasks.bid }],
    groupBy: [{ field: field.key }],
    limit: BOARD_LIMIT,
  };
}

/**
 * The load of each column from the aggregate's answer, by column key. A duration bid (seconds) counts in days of
 * `hoursPerDay` hours, as the workload grid counts it.
 * @param {{ groups?: { by: unknown[], count: number, values: Record<string, unknown> }[] }} res
 * @param {{ duration: boolean, hoursPerDay: number }} o
 * @returns {Map<string, ColumnLoad>}
 */
export function columnLoads(res, o) {
  /** @type {Map<string, ColumnLoad>} */
  const out = new Map();
  for (const g of res.groups ?? []) {
    if (g.by.length !== 1) continue;
    const raw = g.values.bid;
    const sum = typeof raw === "number" ? raw : null;
    const days = sum === null ? null : o.duration ? sum / 3600 / (o.hoursPerDay || 8) : sum;
    out.set(groupKey(g.by[0]), { count: g.count, days: days === null ? null : Math.round(days * 10) / 10 });
  }
  return out;
}

/**
 * The lanes a board draws: those holding a card, or all of them when empty lanes are asked for (ADR-0073 amendment).
 * @template {{ key: string }} L
 * @param {L[]} lanes
 * @param {Map<string, number[]>} byLane
 * @param {boolean} showEmpty
 * @returns {L[]}
 */
export function shownLanes(lanes, byLane, showEmpty) {
  return showEmpty ? lanes : lanes.filter((l) => (byLane.get(l.key)?.length ?? 0) > 0);
}

/**
 * The week read for the people columns' capacity (ADR-0073 amendment): one `POST /api/workload` of one week for the
 * people with a column, at most `WEEK_PEOPLE` of them, in every project (a person's week is shared by all of them).
 * Null when the board has no capacity: no workload model visible to the reader (the server leaves it out), a task model
 * without dates, another type, or a column field that does not link to the model's person type.
 * @param {{ workload: WorkloadModel | null, tasks: TasksModel | null, typeKey: string, field: Field, columnKeys: string[],
 *   from: string, timeZone: string }} o `from`: the Monday of the week; `columnKeys`: the columns in order
 * @returns {{ from: string, weeks: 1, people: number[], timeZone: string } | null}
 */
export function weekQuery(o) {
  const { workload, tasks, field } = o;
  if (!workload || !tasks?.start || !tasks.end || tasks.type !== o.typeKey) return null;
  if (field.type !== "entity" && field.type !== "multi_entity") return null;
  if (!(field.targets ?? []).includes(workload.person)) return null;
  const prefix = `${workload.person}:`;
  const people = [];
  for (const key of o.columnKeys) {
    if (!key.startsWith(prefix)) continue;
    const id = Number(key.slice(prefix.length));
    if (Number.isInteger(id) && id > 0) people.push(id);
    if (people.length === WEEK_PEOPLE) break;
  }
  if (!people.length) return null;
  return { from: o.from, weeks: 1, people: [...new Set(people)].sort((a, b) => a - b), timeZone: o.timeZone };
}

/**
 * Each person's week from the workload answer, by column key (`person:id`).
 * @param {{ people?: { id: number, weeks: WeekCell[] }[] }} res
 * @param {string} personType
 * @returns {Map<string, WeekCell>}
 */
export function weekLoads(res, personType) {
  /** @type {Map<string, WeekCell>} */
  const out = new Map();
  for (const p of res.people ?? []) if (p.weeks[0]) out.set(`${personType}:${p.id}`, p.weeks[0]);
  return out;
}

/**
 * What a week cell counts as used: task days, or bookings when they are more (as the workload grid counts it).
 * @param {WeekCell} cell
 */
export const weekUsed = (cell) => Math.round(Math.max(cell.taskDays, cell.booked) * 10) / 10;

/**
 * How full a person's week is, for its colour: under 100 % normal, 100–120 % full, above 120 % over. Work with no
 * capacity left (a week of leave) is over.
 * @param {WeekCell} cell
 * @returns {WeekLevel}
 */
export function weekLevel(cell) {
  const used = Math.max(cell.taskDays, cell.booked);
  if (cell.capacity <= 0) return used > 0 ? "over" : "normal";
  const share = used / cell.capacity;
  if (share > 1.2 + 1e-9) return "over";
  return share >= 1 - 1e-9 ? "full" : "normal";
}
