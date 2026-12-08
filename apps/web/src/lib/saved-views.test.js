import { test } from "node:test";
import assert from "node:assert/strict";
import { fromDefinition, toDefinition, viewChanged } from "./saved-views.js";

const config = /** @type {any} */ ({
  viewMode: "table",
  columns: [
    { key: "@thumbnail", width: 62, pinned: true, visible: true },
    { key: "name", width: 200, pinned: true, visible: true },
    { key: "entity:shot.sequence", width: 150, pinned: false, visible: true },
    { key: "status", width: 120, pinned: false, visible: true },
    { key: "due", width: 110, pinned: false, visible: false },
  ],
  formats: {},
  group: [{ field: "step", dir: "asc" }],
  collapsed: { "/step=step:1": true },
  cardFields: [],
  inspector: true,
  inspectorWidth: 400,
  listWidth: 300,
  density: "compact",
  version: 2,
  filters: true,
  filterSections: [{ field: "status" }],
  summaries: { bid: { op: "sum" } },
});
const state = { q: "lay", filter: { field: "bid", op: "gt", value: 2 }, facets: { status: ["ip"] }, sort: [{ field: "due", dir: /** @type {const} */ ("desc") }] };

test("a page becomes a definition: the whole filter for everyone, the parts and the layout for the page", () => {
  const d = toDefinition(config, state, () => false);
  assert.deepEqual(d.filter, { and: [{ field: "bid", op: "gt", value: 2 }, { field: "status", op: "in", value: ["ip"] }] }, "no search text, no project");
  assert.deepEqual(d.fields, ["name", "status"]);
  assert.deepEqual(d.columns, [{ key: "entity:shot.sequence", path: "entity:shot.sequence" }]);
  assert.deepEqual(d.groupBy, [{ field: "step", dir: "asc" }]);
  assert.deepEqual(d.layout?.facets, { status: ["ip"] });
  assert.deepEqual(d.layout?.summaries, { bid: { op: "sum" } });
  assert.equal(d.layout?.collapsed, undefined, "personal parts stay out");
  assert.equal(d.layout?.inspector, undefined);
});

test("a definition comes back as the same page; the search text and personal parts stay", () => {
  const d = toDefinition(config, state, () => false);
  const back = fromDefinition(d, { ...config, inspector: false, density: "media" }, "other");
  assert.deepEqual(back.state, { q: "other", filter: state.filter, facets: { status: ["ip"] }, sort: state.sort });
  assert.equal(back.config.inspector, false);
  assert.equal(back.config.density, "compact");
  assert.deepEqual(back.config.columns, config.columns);
  assert.equal(viewChanged(d, toDefinition(/** @type {any} */ (back.config), back.state, () => false)), false);
  assert.equal(viewChanged(d, toDefinition({ ...config, density: "media" }, state, () => false)), true);
});

test("a view without a layout (another client's) gives its fields, linked columns, group and filter", () => {
  const back = fromDefinition({ filter: { field: "status", op: "is", value: "ip" }, fields: ["status", "name"], columns: [{ key: "x", path: "entity:shot.sequence" }], groupBy: "step", sort: [{ field: "name", dir: "asc" }] }, config, "");
  assert.deepEqual(
    /** @type {any[]} */ (back.config.columns).map((c) => [c.key, c.visible]),
    [
      ["@thumbnail", true],
      ["status", true],
      ["name", true],
      ["entity:shot.sequence", true],
      ["due", false],
    ],
  );
  assert.deepEqual(back.config.group, [{ field: "step", dir: "asc" }]);
  assert.deepEqual(back.state, { q: "", filter: { field: "status", op: "is", value: "ip" }, sort: [{ field: "name", dir: "asc" }] });
});
