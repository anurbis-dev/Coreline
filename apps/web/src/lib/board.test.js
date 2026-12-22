import { test } from "node:test";
import assert from "node:assert/strict";
import { boardColumns, boardFields, cellKey, cellKeys, columnLoads, defaultBoardField, loadQuery, movedValue, moveOps, normalizeBoard, placeCards, shownLanes, valueKeys, weekLevel, weekLoads, weekQuery, weekUsed } from "./board.js";

/** @param {string} key @param {string} type @param {object} [more] */
const f = (key, type, more = {}) => /** @type {any} */ ({ key, label: key, type, required: false, filterable: true, unique: false, builtin: false, description: "", ...more });
const status = f("status", "status");
const assignees = f("assignees", "multi_entity", { targets: ["person"] });
const step = f("step", "entity", { targets: ["step"] });
const fields = [f("name", "text"), step, status, assignees, f("tags", "tags"), f("load", "enum", { computed: true })];
const ann = { type: "person", id: 1 };
const bob = { type: "person", id: 2 };
const cy = { type: "person", id: 3 };
/** @param {number} id @param {Record<string, unknown>} fields */
const rec = (id, fields) => ({ type: "task", id, version: 3, projectId: 1, fields });
const names = { "person:1": "Ann", "person:2": "Bob", "person:3": "Cy" };
const label = (/** @type {any} */ v) => names[`${v.type}:${v.id}`] ?? "";

test("board fields: choices and links, single or several, not computed or free text", () => {
  assert.deepEqual(boardFields(fields).map((x) => x.key), ["step", "status", "assignees"]);
  assert.equal(defaultBoardField(fields), "status", "a status first");
  assert.equal(defaultBoardField([step, assignees]), "step");
  assert.equal(defaultBoardField([f("name", "text")]), null);
});

test("a stored board config fits today's fields", () => {
  assert.deepEqual(normalizeBoard({ field: "assignees", lanes: "status", collapsed: ["", "person:1", "", 4], collapsedLanes: ["ip", 1, "ip"] }, fields), { field: "assignees", lanes: "status", collapsed: ["", "person:1"], collapsedLanes: ["ip"], showEmptyLanes: false });
  assert.deepEqual(normalizeBoard({ field: "tags", lanes: "nope", collapsed: ["x"], collapsedLanes: ["y"] }, fields), { field: null, lanes: null, collapsed: [], collapsedLanes: [], showEmptyLanes: false }, "not a board field");
  assert.deepEqual(normalizeBoard({ field: "status", lanes: "status", collapsedLanes: ["ip"] }, fields), { field: "status", lanes: null, collapsed: [], collapsedLanes: [], showEmptyLanes: false }, "lanes by the column field are no lanes");
  assert.deepEqual(normalizeBoard(null, fields), { field: null, lanes: null, collapsed: [], collapsedLanes: [], showEmptyLanes: false });
  assert.deepEqual(normalizeBoard([], fields), { field: null, lanes: null, collapsed: [], collapsedLanes: [], showEmptyLanes: false });
  assert.equal(normalizeBoard({ field: "status", showEmptyLanes: true }, fields).showEmptyLanes, true);
  assert.equal(normalizeBoard({ field: "status", showEmptyLanes: "yes" }, fields).showEmptyLanes, false, "only true shows them");
});

test("value keys: one per element of a list, empty as the empty column", () => {
  assert.deepEqual(valueKeys(status, "ip"), ["ip"]);
  assert.deepEqual(valueKeys(status, null), [""]);
  assert.deepEqual(valueKeys(step, { type: "step", id: 4 }), ["step:4"]);
  assert.deepEqual(valueKeys(assignees, [ann, bob, ann]), ["person:1", "person:2"]);
  assert.deepEqual(valueKeys(assignees, []), [""]);
  assert.deepEqual(valueKeys(assignees, null), [""]);
});

test("columns: empty first, choices in list order (hidden ones only when held), then values held", () => {
  const choices = [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress", color: "#f80" }, { key: "old", label: "Old", hidden: true }, { key: "fin", label: "Final" }];
  const cols = boardColumns(status, [rec(1, { status: "ip" }), rec(2, { status: "gone" }), rec(3, { status: null })], { choices, label: String, noValue: "No value" });
  assert.deepEqual(cols.map((c) => [c.key, c.label]), [["", "No value"], ["wtg", "Waiting"], ["ip", "In progress"], ["fin", "Final"], ["gone", "gone"]]);
  assert.equal(cols[2]?.color, "#f80");
  assert.equal(cols[0]?.value, null);
  const held = boardColumns(status, [rec(1, { status: "old" })], { choices, label: String, noValue: "-" });
  assert.ok(held.some((c) => c.key === "old"), "a hidden choice a record holds");
  assert.equal(held[0]?.key, "wtg", "no empty column for choices while nothing is empty");
  assert.equal(boardColumns(assignees, [rec(1, { assignees: [ann] })], { label, noValue: "Unassigned" })[0]?.key, "", "a link field keeps it to unassign to");
});

test("columns of a link list: the people held, by name", () => {
  const cols = boardColumns(assignees, [rec(1, { assignees: [cy, ann] }), rec(2, { assignees: [bob] }), rec(3, { assignees: [] })], { label, noValue: "Unassigned" });
  assert.deepEqual(cols.map((c) => c.label), ["Unassigned", "Ann", "Bob", "Cy"]);
  assert.deepEqual(cols[1]?.value, ann);
});

test("cards keep the view's order in each column; a card with two values shows twice", () => {
  const recs = new Map([rec(1, { assignees: [bob, ann] }), rec(2, { assignees: [] }), rec(3, { assignees: [ann] })].map((r) => [r.id, r]));
  const placed = placeCards([3, 1, 2], (id) => valueKeys(assignees, recs.get(id)?.fields.assignees));
  assert.deepEqual(Object.fromEntries(placed), { "person:1": [3, 1], "person:2": [1], "": [2] });
});

test("a moved value: single takes the target's, a list swaps the source element for the target's", () => {
  const ip = { key: "ip", label: "In progress", value: "ip" };
  const none = { key: "", label: "No value", value: null };
  assert.deepEqual(movedValue(status, "wtg", "wtg", ip), { value: "ip" });
  assert.equal(movedValue(status, "ip", "wtg", ip), undefined, "already there");
  assert.deepEqual(movedValue(status, "ip", "ip", none), { value: null });
  const toBob = { key: "person:2", label: "Bob", value: bob };
  assert.deepEqual(movedValue(assignees, [ann, cy], "person:1", toBob), { value: [cy, bob] }, "the co-assignee stays");
  assert.deepEqual(movedValue(assignees, [], "", toBob), { value: [bob] }, "from unassigned adds");
  assert.deepEqual(movedValue(assignees, [ann, bob], "person:1", toBob), { value: [bob] }, "already holds the target: only loses the source");
  assert.deepEqual(movedValue(assignees, [ann, cy], "person:1", none), { value: [cy] }, "to unassigned removes only the source");
  assert.equal(movedValue(assignees, [ann], "person:1", { key: "person:1", label: "Ann", value: ann }), undefined);
});

test("a move is one batch of versioned updates, records that do not change left out", () => {
  const toBob = { key: "person:2", label: "Bob", value: bob };
  const ops = moveOps(
    assignees,
    [
      { record: rec(1, { assignees: [ann] }), from: "person:1" },
      { record: rec(2, { assignees: [bob] }), from: "person:2" },
      { record: rec(3, { assignees: [] }), from: "" },
    ],
    toBob,
  );
  assert.deepEqual(ops, [
    { op: "update", type: "task", id: 1, version: 3, fields: { assignees: [bob] } },
    { op: "update", type: "task", id: 3, version: 3, fields: { assignees: [bob] } },
  ]);
  // One record dragged from both of its columns: one update with both moves.
  const both = rec(4, { assignees: [ann, cy] });
  assert.deepEqual(moveOps(assignees, [{ record: both, from: "person:1" }, { record: both, from: "person:3" }], toBob), [{ op: "update", type: "task", id: 4, version: 3, fields: { assignees: [bob] } }]);
});

test("swimlanes: a card goes in each cell of its lanes and columns, in the view's order", () => {
  assert.deepEqual(cellKeys(["ip"], ["person:1", "person:2"]), [cellKey("ip", "person:1"), cellKey("ip", "person:2")]);
  const records = new Map([
    [1, rec(1, { status: "ip", assignees: [ann, bob] })],
    [2, rec(2, { status: "wtg", assignees: [] })],
    [3, rec(3, { status: "ip", assignees: [ann] })],
  ]);
  const keysOf = (/** @type {number} */ id) => {
    const r = /** @type {any} */ (records.get(id));
    return cellKeys(valueKeys(status, r.fields.status), valueKeys(assignees, r.fields.assignees));
  };
  const placed = placeCards([3, 2, 1], keysOf);
  assert.deepEqual(placed.get(cellKey("ip", "person:1")), [3, 1]);
  assert.deepEqual(placed.get(cellKey("ip", "person:2")), [1]);
  assert.deepEqual(placed.get(cellKey("wtg", "")), [2]);
});

test("a drop in another lane writes both fields in one update; a card of unknown lane keeps its lanes", () => {
  const r = rec(1, { status: "ip", assignees: [ann, cy] });
  const toBob = { key: "person:2", label: "Bob", value: bob };
  const lane = { field: status, to: { key: "rev", label: "rev", value: "rev" } };
  assert.deepEqual(moveOps(assignees, [{ record: r, from: "person:1", fromLane: "ip" }], toBob, lane), [
    { op: "update", type: "task", id: 1, version: 3, fields: { assignees: [cy, bob], status: "rev" } },
  ]);
  assert.deepEqual(moveOps(assignees, [{ record: r, from: "person:1" }], toBob, lane), [{ op: "update", type: "task", id: 1, version: 3, fields: { assignees: [cy, bob] } }]);
  assert.deepEqual(
    moveOps(assignees, [{ record: r, from: "person:2", fromLane: "ip" }], toBob, lane),
    [{ op: "update", type: "task", id: 1, version: 3, fields: { status: "rev" } }],
    "the same column in another lane writes the lane field only",
  );
  assert.deepEqual(moveOps(assignees, [{ record: r, from: "person:2", fromLane: "rev" }], toBob, lane), [], "nothing changes");
  assert.deepEqual(
    moveOps(assignees, [{ record: r, from: "person:1", fromLane: "ip" }, { record: rec(2, { status: "ip", assignees: [bob] }), from: "person:2", fromLane: "ip" }], null, lane),
    [
      { op: "update", type: "task", id: 1, version: 3, fields: { status: "rev" } },
      { op: "update", type: "task", id: 2, version: 3, fields: { status: "rev" } },
    ],
    "a move to another lane only keeps every card's columns",
  );
});

test("column load: open tasks and summed bid of a people field on the workload's task type", () => {
  /** @type {any} */
  const workload = { person: "person", group: null, tasks: { assignees: "assignees", bid: "bid", closed: ["fin"] }, bookings: null, hoursPerDay: 8 };
  /** @type {any} */
  const tasks = { type: "task", status: "status" };
  const has = (/** @type {string} */ k) => k !== "hidden";
  const filter = { field: "project", op: "is", value: { type: "project", id: 1 } };
  assert.deepEqual(loadQuery({ workload, tasks, typeKey: "task", field: assignees, filter, closed: ["fin", "omt"], has }), {
    type: "task",
    filter: { and: [filter, { field: "status", op: "not_in", value: ["fin", "omt"] }] },
    aggregates: [{ key: "bid", op: "sum", field: "bid" }],
    groupBy: [{ field: "assignees" }],
    limit: 5000,
  });
  assert.equal(loadQuery({ workload, tasks, typeKey: "task", field: step, filter, closed: [], has }), null, "not a people field");
  assert.equal(loadQuery({ workload, tasks, typeKey: "shot", field: assignees, filter, closed: [], has }), null, "not the task type");
  assert.equal(loadQuery({ workload: { ...workload, tasks: { ...workload.tasks, bid: "hidden" } }, tasks, typeKey: "task", field: assignees, filter, closed: [], has }), null, "a bid the reader cannot see");
  assert.equal(loadQuery({ workload: null, tasks, typeKey: "task", field: assignees, filter, closed: [], has }), null);
  assert.deepEqual(loadQuery({ workload, tasks, typeKey: "task", field: assignees, filter: undefined, closed: [], has })?.filter, undefined, "no filter, nothing closed");

  const res = { groups: [{ by: [ann], count: 3, values: { bid: 4.25 } }, { by: [null], count: 2, values: { bid: null } }, { by: [bob, "x"], count: 1, values: {} }] };
  assert.deepEqual([...columnLoads(res, { duration: false, hoursPerDay: 8 })], [["person:1", { count: 3, days: 4.3 }], ["", { count: 2, days: null }]]);
  assert.deepEqual(columnLoads({ groups: [{ by: [ann], count: 1, values: { bid: 57600 } }] }, { duration: true, hoursPerDay: 8 }).get("person:1"), { count: 1, days: 2 }, "seconds in days of 8 hours");
});

test("empty lanes are hidden unless asked for; choice columns stay, empty or not", () => {
  const lanes = [{ key: "" }, { key: "ip" }, { key: "fin" }];
  const byLane = new Map([["ip", [1, 2]], ["", []]]);
  assert.deepEqual(shownLanes(lanes, byLane, false).map((l) => l.key), ["ip"]);
  assert.deepEqual(shownLanes(lanes, byLane, true).map((l) => l.key), ["", "ip", "fin"]);
  // Columns of a choice field: every visible choice, even with no card, so a card can be dropped there.
  const choices = [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }, { key: "fin", label: "Final" }];
  assert.deepEqual(boardColumns(status, [rec(1, { status: "ip" })], { choices, label, noValue: "-" }).map((c) => c.key), ["wtg", "ip", "fin"]);
});

test("this week's capacity: one workload read for the people columns", () => {
  /** @type {any} */
  const workload = { person: "person", group: null, tasks: { assignees: "assignees", bid: "bid", closed: [] }, bookings: null, hoursPerDay: 8 };
  /** @type {any} */
  const tasks = { type: "task", status: "status", start: "start", end: "end" };
  const o = { workload, tasks, typeKey: "task", field: assignees, columnKeys: ["", "person:3", "person:1", "group:4", "person:3"], from: "2026-12-21", timeZone: "Europe/Berlin" };
  assert.deepEqual(weekQuery(o), { from: "2026-12-21", weeks: 1, people: [1, 3], timeZone: "Europe/Berlin" });
  assert.equal(weekQuery({ ...o, field: step }), null, "not a people field");
  assert.equal(weekQuery({ ...o, typeKey: "shot" }), null, "not the task type");
  assert.equal(weekQuery({ ...o, workload: null }), null, "no workload model for this reader");
  assert.equal(weekQuery({ ...o, tasks: { ...tasks, end: null } }), null, "no task dates");
  assert.equal(weekQuery({ ...o, columnKeys: [""] }), null, "no people columns");
  const many = Array.from({ length: 600 }, (_, i) => `person:${i + 1}`);
  assert.equal(weekQuery({ ...o, columnKeys: many })?.people.length, 500, "at most the server's 500 people");

  const cell = (/** @type {object} */ x) => ({ capacity: 5, taskDays: 0, booked: 0, leave: 0, load: 0, over: false, ...x });
  const res = { people: [{ id: 1, weeks: [cell({ taskDays: 3.5 })] }, { id: 3, weeks: [] }] };
  assert.deepEqual([...weekLoads(res, "person").keys()], ["person:1"]);
  assert.equal(weekUsed(cell({ taskDays: 3.46, booked: 2 })), 3.5);
  assert.equal(weekUsed(cell({ taskDays: 1, booked: 4 })), 4, "bookings when they are more");
  assert.equal(weekLevel(cell({ taskDays: 4.9 })), "normal");
  assert.equal(weekLevel(cell({ taskDays: 5 })), "full", "100 %");
  assert.equal(weekLevel(cell({ taskDays: 6 })), "full", "120 %");
  assert.equal(weekLevel(cell({ taskDays: 6.1 })), "over");
  assert.equal(weekLevel(cell({ capacity: 3, leave: 2, taskDays: 3 })), "full", "leave lowers the capacity");
  assert.equal(weekLevel(cell({ capacity: 0, leave: 5, taskDays: 1 })), "over", "work in a week of leave");
  assert.equal(weekLevel(cell({ capacity: 0, leave: 5 })), "normal");
});
