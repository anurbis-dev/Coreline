import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_VIEW_GROUPS, MAX_VIEW_LINKED, MAX_VIEW_SORT, fromDefinition, toDefinition, viewChanged } from "./saved-views.js";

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
  const back = fromDefinition(d, { ...config, inspector: false, density: "media" }, "other", () => false);
  assert.deepEqual(back.state, { q: "other", filter: state.filter, facets: { status: ["ip"] }, sort: state.sort });
  assert.equal(back.config.inspector, false);
  assert.equal(back.config.density, "compact");
  assert.deepEqual(back.config.columns, config.columns.filter((/** @type {any} */ c) => c.visible), "shown columns only; the page offers the rest hidden");
  assert.equal(viewChanged(d, toDefinition(/** @type {any} */ (back.config), back.state, () => false)), false);
  assert.equal(viewChanged(d, toDefinition({ ...config, density: "media" }, state, () => false)), true);
  assert.equal(viewChanged(d, toDefinition({ ...config, columns: [...config.columns, { key: "new", width: 90, pinned: false, visible: false }] }, state, () => false)), false, "a hidden column added since");
});

test("a view without a layout (another client's) gives its fields, linked columns, group and filter", () => {
  const back = fromDefinition({ filter: { field: "status", op: "is", value: "ip" }, fields: ["status", "name"], columns: [{ key: "x", path: "entity:shot.sequence" }], groupBy: "step", sort: [{ field: "name", dir: "asc" }] }, config, "", () => false);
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

test("the shared keys keep to the server's limits; the layout keeps the rest", () => {
  const many = {
    ...config,
    columns: [...config.columns, ...Array.from({ length: 25 }, (_, i) => ({ key: `entity:shot.f${i}`, width: 90, pinned: false, visible: true }))],
    group: ["a", "b", "c", "d"].map((field) => ({ field, dir: "asc" })),
  };
  const sort = Array.from({ length: 7 }, (_, i) => ({ field: `s${i}`, dir: /** @type {const} */ ("asc") }));
  const d = toDefinition(many, { ...state, sort }, () => false);
  assert.equal(d.columns?.length, MAX_VIEW_LINKED);
  assert.equal(Array.isArray(d.groupBy) && d.groupBy.length, MAX_VIEW_GROUPS);
  assert.equal(d.sort?.length, MAX_VIEW_SORT);
  const back = fromDefinition(d, many, "", () => false);
  assert.equal(/** @type {any[]} */ (back.config.group).length, 4);
  assert.equal(back.state.sort.length, 7);
  assert.equal(/** @type {any[]} */ (back.config.columns).filter((c) => c.key.includes(".")).length, 26);
});

test("a view whose shared keys were changed elsewhere opens as they say, not as its layout", () => {
  const d = toDefinition(config, state, () => false);
  const edited = { ...d, filter: { field: "status", op: "is", value: "fin" }, fields: ["name"], groupBy: [{ field: "status", dir: /** @type {const} */ ("asc") }], sort: [{ field: "name", dir: /** @type {const} */ ("asc") }] };
  const back = fromDefinition(edited, config, "", () => false);
  assert.deepEqual(back.state, { q: "", filter: { field: "status", op: "is", value: "fin" }, sort: [{ field: "name", dir: "asc" }] }, "no ticks: the whole filter as an advanced one");
  assert.deepEqual(/** @type {any[]} */ (back.config.columns).filter((c) => c.visible).map((c) => c.key), ["@thumbnail", "name", "entity:shot.sequence"]);
  assert.deepEqual(back.config.group, [{ field: "status", dir: "asc" }]);
  assert.deepEqual(back.config.summaries, config.summaries, "the rest of the layout still applies");
});

test("a linked column removed elsewhere, or fields reordered, count as changed shared keys", () => {
  const d = toDefinition(config, state, () => false);
  const keys = (/** @type {any} */ back) => back.config.columns.filter((/** @type {any} */ c) => c.visible).map((/** @type {any} */ c) => c.key);
  assert.deepEqual(keys(fromDefinition({ ...d, columns: [] }, config, "", () => false)), ["@thumbnail", "name", "status"]);
  assert.deepEqual(keys(fromDefinition({ ...d, fields: ["status", "name"] }, config, "", () => false)), ["@thumbnail", "status", "name", "entity:shot.sequence"]);
  assert.deepEqual(keys(fromDefinition({ ...d, columns: [{ key: "n", summary: {} }, ...(d.columns ?? [])] }, config, "", () => false)), ["@thumbnail", "name", "entity:shot.sequence", "status"], "other column kinds are not the page's");
});

test("step columns are the page's own: not fields of the definition, kept by the layout", () => {
  const withSteps = { ...config, columns: [...config.columns, { key: "@step:3", width: 140, pinned: false, visible: true }] };
  const d = toDefinition(withSteps, state, () => false);
  assert.deepEqual(d.fields, ["name", "status"]);
  const back = fromDefinition(d, withSteps, "", () => false);
  assert.ok(/** @type {any[]} */ (back.config.columns).some((c) => c.key === "@step:3" && c.visible), "the layout is used");
});
