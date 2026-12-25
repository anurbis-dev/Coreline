import { test } from "node:test";
import assert from "node:assert/strict";
import { appendPage, choicesFromView, columnChoices, gridBodyOf, gridCell, gridChoicesOf, gridColumns, groupLines, liveSpec, MAX_GRID_HELD, newGridChoices, readFilter, refreshLimit } from "./grid-widget.js";

const schema = /** @type {import("./schema.js").Schema} */ ({
  version: 1,
  statusLists: {},
  entityTypes: [
    {
      key: "task",
      label: "Task",
      displayField: "name",
      fields: [
        { key: "name", type: "text", label: "Name" },
        { key: "status", type: "status", label: "Status" },
        { key: "bid", type: "number", label: "Bid", editable: false },
        { key: "entity", type: "entity", targets: ["shot", "asset"], label: "Link" },
        { key: "step", type: "entity", targets: ["step"], label: "Step" },
        { key: "assignees", type: "multi_entity", targets: ["person"], label: "Assigned" },
        { key: "pauses", type: "date_ranges", label: "Pauses" },
        { key: "created_at", type: "datetime", label: "Created", builtin: true },
      ],
    },
    { key: "shot", label: "Shot", displayField: "code", fields: [{ key: "code", type: "text", label: "Code" }, { key: "sequence", type: "entity", targets: ["sequence"], label: "Sequence" }] },
    { key: "asset", label: "Asset", fields: [{ key: "code", type: "text", label: "Code" }] },
    { key: "sequence", label: "Sequence", fields: [{ key: "code", type: "text", label: "Code" }] },
    { key: "step", label: "Step", fields: [{ key: "name", type: "text", label: "Name" }] },
    { key: "person", label: "Person", fields: [{ key: "name", type: "text", label: "Name" }] },
  ],
});

const canEdit = (/** @type {any} */ f) => !f.builtin && f.editable !== false;

test("columns read against the schema: labels through links, own fields the reader may edit", () => {
  const cols = gridColumns(schema, "task", ["name", "bid", "entity:shot.code", "nope", 3], canEdit);
  assert.deepEqual(
    cols.map((c) => [c.column, c.label, c.editable]),
    [
      [{ key: "name" }, "Name", true],
      [{ key: "bid" }, "Bid", false],
      [{ key: "entity:shot.code", path: "entity:shot.code" }, "Link ▸ Shot ▸ Code", false],
    ],
  );
  const row = { type: "task", id: 1, version: 1, fields: { name: "Comp" }, columns: { "entity:shot.code": "SH010" } };
  assert.equal(gridCell(row, { key: "name" }), "Comp");
  assert.equal(gridCell(row, { key: "entity:shot.code", path: "entity:shot.code" }), "SH010");
  assert.equal(gridCell(row, { key: "status" }), null);
});

test("group headers before each run of equal values, the last one open while more pages exist", () => {
  const r = (/** @type {number} */ id, /** @type {unknown} */ status) => ({ type: "task", id, version: 1, fields: { status } });
  const records = [r(1, "ip"), r(2, "ip"), r(3, null), r(4, "wtg")];
  const lines = groupLines(records, { key: "status" }, true);
  assert.deepEqual(
    lines.map((l) => (l.kind === "group" ? `[${String(l.value)} ${l.count}${l.more ? "+" : ""}]` : l.record.id)),
    ["[ip 2]", 1, 2, "[null 1]", 3, "[wtg 1+]", 4],
  );
  assert.deepEqual(groupLines(records, null, true).map((l) => l.kind), ["record", "record", "record", "record"]);
  assert.deepEqual(groupLines([], { key: "status" }, false), []);
});

test("paging appends without repeats, stops at what a card holds; a refresh keeps the rows held", () => {
  const rows = (/** @type {number} */ from, /** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({ type: "task", id: from + i, version: 1, fields: {} }));
  const next = appendPage({ records: rows(1, 3), nextCursor: "a" }, { records: rows(3, 3), nextCursor: "b" });
  assert.deepEqual(next.records.map((x) => x.id), [1, 2, 3, 4, 5]);
  assert.equal(next.nextCursor, "b");
  assert.equal(next.full, false);
  const full = appendPage({ records: rows(1, MAX_GRID_HELD - 10), nextCursor: "a" }, { records: rows(MAX_GRID_HELD - 9, 50), nextCursor: "b" });
  assert.equal(full.records.length, MAX_GRID_HELD);
  assert.equal(full.nextCursor, null);
  assert.equal(full.full, true);
  // Exactly the last page: nothing more to show, so the card is not "full".
  assert.equal(appendPage({ records: rows(1, MAX_GRID_HELD - 10), nextCursor: "a" }, { records: rows(MAX_GRID_HELD - 9, 10), nextCursor: null }).full, false);
  assert.equal(refreshLimit(3, 25), 25);
  assert.equal(refreshLimit(120, 25), 120);
  assert.equal(refreshLimit(9999, 25), MAX_GRID_HELD);
});

test("the live subscription: the read's filter with the project narrowing, cut to the held rows", () => {
  const f = { field: "status", op: "is", value: "ip" };
  assert.deepEqual(readFilter({ filter: f }, 5, true), { and: [f, { field: "project", op: "is", value: { type: "project", id: 5 } }] });
  assert.deepEqual(readFilter({ filter: f }, 5, false), f);
  assert.equal(readFilter({}, null, true), null);
  assert.deepEqual(liveSpec("task", f, [{ type: "task", id: 4, version: 1, fields: {} }], "Europe/Berlin"), {
    type: "task",
    filter: { and: [f, { field: "id", op: "in", value: [4] }] },
    timeZone: "Europe/Berlin",
  });
  assert.equal(liveSpec("task", f, []), null);
});

test("the editor's columns: own fields, then up to two links away, with what may sort", () => {
  const choices = columnChoices(schema, "task");
  const paths = choices.map((c) => c.path);
  assert.ok(paths.includes("name") && paths.includes("entity:shot.code") && paths.includes("entity:shot.sequence.code") && paths.includes("step.name"));
  // Not offered: day ranges, built-in fields, three links away; a multi-link is a column but not a way through.
  assert.ok(!paths.includes("pauses") && !paths.includes("created_at"));
  assert.ok(paths.includes("assignees") && !paths.some((p) => p.startsWith("assignees.")));
  assert.equal(choices.find((c) => c.path === "entity")?.sortable, false);
  assert.equal(choices.find((c) => c.path === "status")?.sortable, true);
  assert.equal(choices.find((c) => c.path === "entity:shot.code")?.label, "Link ▸ Shot ▸ Code");
});

test("the editor's choices round-trip into the stored body; a group must be a column", () => {
  const start = newGridChoices(schema, "task");
  assert.equal(start.columns[0], "name");
  assert.ok(start.columns.length <= 4);
  const body = gridBodyOf("task", { columns: ["name", "status", "name"], sort: [{ field: "bid", dir: "desc" }, { field: "bid", dir: "asc" }], group: { field: "status", dir: "asc" }, rows: 10 }, { field: "bid", op: "gt", value: 1 });
  assert.deepEqual(body, {
    type: "task",
    columns: ["name", "status"],
    filter: { field: "bid", op: "gt", value: 1 },
    sort: [{ field: "bid", dir: "desc" }],
    groupBy: [{ field: "status", dir: "asc" }],
    limit: 10,
  });
  assert.deepEqual(gridChoicesOf(body), { columns: ["name", "status"], sort: [{ field: "bid", dir: "desc" }], group: { field: "status", dir: "asc" }, rows: 10 });
  assert.equal(gridBodyOf("task", { columns: ["name"], sort: [], group: { field: "status", dir: "asc" }, rows: 25 }, null).groupBy, undefined);
  assert.equal(gridBodyOf("task", { columns: ["name"], sort: [], group: null, rows: 25 }, null).limit, undefined);
});

test("a saved view turned into an in-place grid: its columns in the page's order, sortable keys, its filter", () => {
  const d = {
    fields: ["name", "status", "pauses", "gone"],
    columns: [{ key: "entity:shot.code", path: "entity:shot.code" }],
    layout: { columns: [{ key: "status", visible: true }, { key: "entity:shot.code" }, { key: "name", visible: false }] },
    filter: { field: "status", op: "is", value: "ip" },
    sort: [{ field: "entity", dir: "asc" }, { field: "name", dir: "desc" }],
    groupBy: [{ field: "status", dir: "desc" }],
  };
  const { choices, filter } = choicesFromView(schema, "task", d, 30);
  assert.deepEqual(choices.columns, ["status", "entity:shot.code", "name"]);
  assert.deepEqual(choices.sort, [{ field: "name", dir: "desc" }]);
  assert.deepEqual(choices.group, { field: "status", dir: "desc" });
  assert.equal(choices.rows, 30);
  assert.deepEqual(filter, d.filter);
  // A view that names no columns starts from the type's name.
  assert.equal(choicesFromView(schema, "task", {}, 25).choices.columns[0], "name");
});
