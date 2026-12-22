import { test } from "node:test";
import assert from "node:assert/strict";
import { boardColumns, boardFields, defaultBoardField, movedValue, moveOps, normalizeBoard, placeCards, valueKeys } from "./board.js";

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
  assert.deepEqual(normalizeBoard({ field: "assignees", lanes: "status", collapsed: ["", "person:1", "", 4] }, fields), { field: "assignees", lanes: "status", collapsed: ["", "person:1"] });
  assert.deepEqual(normalizeBoard({ field: "tags", lanes: "nope", collapsed: ["x"] }, fields), { field: null, lanes: null, collapsed: [] }, "not a board field");
  assert.deepEqual(normalizeBoard({ field: "status", lanes: "status" }, fields), { field: "status", lanes: null, collapsed: [] }, "lanes by the column field are no lanes");
  assert.deepEqual(normalizeBoard(null, fields), { field: null, lanes: null, collapsed: [] });
  assert.deepEqual(normalizeBoard([], fields), { field: null, lanes: null, collapsed: [] });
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
