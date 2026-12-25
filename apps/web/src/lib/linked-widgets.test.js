import { test } from "node:test";
import assert from "node:assert/strict";
import { choose, downstream, followCandidates, followPaths, joinContext, parseSelection, sourceKeys, splitContext, stripHint, withSelection } from "./linked-widgets.js";

/** @typedef {import("./overview.js").Widget} Widget */

/** @type {Widget[]} */
const widgets = [
  { key: "shots", display: "grid", read: "view", type: "shot", body: { view: 3 } },
  { key: "tasks", display: "pie", read: "aggregate", type: "task", body: { type: "task", groupBy: ["status"], aggregates: [{ op: "count" }] }, follow: { source: "shots", path: "entity:shot" } },
  { key: "notes", display: "grid", read: "view", type: "note", body: { view: 4 }, follow: { source: "tasks", path: "task" } },
  { key: "kpi", display: "kpi", read: "aggregate", type: "task", body: { type: "task", aggregates: [{ op: "count" }] } },
];

const schema = /** @type {import("./schema.js").Schema} */ ({
  version: 1,
  statusLists: {},
  entityTypes: [
    { key: "task", fields: [{ key: "entity", type: "entity", targets: ["shot", "asset"], label: "Link" }, { key: "status", type: "status" }, { key: "latest", type: "entity", targets: ["shot"], computed: true }] },
    { key: "shot", fields: [{ key: "sequence", type: "entity", targets: ["sequence"], label: "Sequence" }, { key: "assets", type: "multi_entity", targets: ["asset"], label: "Assets" }] },
    { key: "asset", fields: [] },
    { key: "sequence", fields: [] },
    { key: "note", fields: [{ key: "links", type: "multi_entity", targets: ["shot", "task"], label: "Links" }, { key: "task", type: "entity", targets: ["task"], label: "Task" }] },
  ],
});

test("sources and what follows them, down a chain", () => {
  assert.deepEqual([...sourceKeys(widgets)], ["shots", "tasks"]);
  assert.deepEqual(downstream(widgets, "shots"), ["tasks", "notes"]);
  assert.deepEqual(downstream(widgets, "notes"), []);
});

test("the selection lives in the address, for the page's sources only", () => {
  const search = "?f=1&sel=shots:42&sel=tasks:%22ip%22&sel=kpi:1&sel=notes:2&sel=bad";
  assert.deepEqual(parseSelection(search, widgets), { shots: 42, tasks: "ip" });
  assert.deepEqual(parseSelection("?sel=shots:{oops", widgets), {});
  assert.equal(withSelection("?f=1&sel=shots:1", { shots: 42, tasks: null }), "?f=1&sel=shots%3A42&sel=tasks%3Anull");
  assert.equal(withSelection("?sel=shots:1", {}), "");
  assert.deepEqual(parseSelection(withSelection("", { shots: 7, tasks: "a b:c" }), widgets), { shots: 7, tasks: "a b:c" });
});

test("choosing toggles a selection and clears what follows it", () => {
  assert.deepEqual(choose({}, widgets, "shots", 5), { selection: { shots: 5 }, changed: ["tasks", "notes"] });
  assert.deepEqual(choose({ shots: 5, tasks: "ip" }, widgets, "shots", 6), { selection: { shots: 6 }, changed: ["tasks", "notes"] });
  assert.deepEqual(choose({ shots: 5, tasks: "ip" }, widgets, "shots", 5).selection, {});
  assert.deepEqual(choose({ shots: 5, tasks: "ip" }, widgets, "tasks", "fin"), { selection: { shots: 5, tasks: "fin" }, changed: ["notes"] });
});

test("the editor offers link paths the server accepts, shortest first", () => {
  assert.deepEqual(
    followPaths(schema, "task", "shot").map((p) => p.path),
    ["entity:shot"],
  );
  assert.deepEqual(
    followPaths(schema, "note", "shot").map((p) => p.path),
    ["links:shot", "task.entity:shot"],
  );
  // A chart's segment needs single links all the way.
  assert.deepEqual(
    followPaths(schema, "note", "shot", false).map((p) => p.path),
    ["task.entity:shot"],
  );
  assert.deepEqual(
    followPaths(schema, "task", "sequence").map((p) => [p.path, p.labels]),
    [["entity:shot.sequence", ["Link", "Sequence"]]],
  );
  assert.deepEqual(followPaths(schema, "task", "task").map((p) => p.path), [""]);
});

test("a widget follows only sources that close no cycle", () => {
  assert.deepEqual(followCandidates(widgets, "kpi").map((w) => w.key), ["shots", "tasks", "notes"]);
  // The shots grid may not follow what follows it.
  assert.deepEqual(followCandidates(widgets, "shots").map((w) => w.key), []);
});

test("the editor's 'this record through' condition is joined into and split off the filter", () => {
  const own = { field: "status", op: "is", value: "ip" };
  const joined = joinContext(own, "entity:shot");
  assert.deepEqual(joined, { and: [own, { field: "entity", op: "is", value: { context: "record" } }] });
  assert.deepEqual(splitContext(joined), { path: "entity", rest: own });
  assert.deepEqual(splitContext(joinContext(null, "")), { path: "", rest: null });
  assert.deepEqual(joinContext(null, "links:shot", true), { field: "links", op: "contains", value: { context: "record" } });
  assert.deepEqual(splitContext(own), { path: null, rest: own });
  assert.equal(joinContext(own, null), own);
  assert.equal(stripHint("task.entity:shot"), "task.entity");
});
