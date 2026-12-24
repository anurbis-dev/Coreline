import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SECTIONS, MAX_WATCH_PATHS, filterPaths, watchSpec, bucketRange, changeSections, cleanSpec, defaultSections, panelSections, rangeCondition, resolveTree, sectionKind, sectionPaths, treeLeaves, treeParents } from "./filter-panel.js";
import { facetCondition, viewFilter } from "./grid-state.js";

const field = (/** @type {string} */ key, /** @type {string} */ type, extra = {}) => ({ key, label: key[0].toUpperCase() + key.slice(1), type, builtin: false, required: false, filterable: true, unique: false, description: "", ...extra });
const task = {
  key: "task",
  label: "Task",
  fields: [
    field("name", "text"),
    field("priority", "enum"),
    field("entity", "entity", { label: "Link", targets: ["shot", "asset"] }),
    field("step", "entity", { targets: ["step"] }),
    field("status", "status"),
    field("done", "checkbox"),
    field("assignees", "multi_entity", { targets: ["person"] }),
    field("tags", "tags"),
    field("due", "date"),
    field("bid", "number"),
    field("created_by", "entity", { builtin: true, targets: ["person"] }),
    field("stereo", "enum", { enabled: false }),
  ],
};
const schema = /** @type {any} */ ({
  version: 1,
  statusLists: {},
  entityTypes: [task, { key: "shot", label: "Shot", fields: [field("sequence", "entity", { targets: ["sequence"] })] }, { key: "sequence", label: "Sequence", fields: [field("code", "text")] }, { key: "step", label: "Step", fields: [] }, { key: "asset", label: "Asset", fields: [] }, { key: "person", label: "Person", fields: [] }],
});
const type = /** @type {any} */ (task);
const fields = (/** @type {{ field: string }[]} */ list) => list.map((s) => s.field);

test("section kinds by field type", () => {
  assert.equal(sectionKind(field("a", "multi_entity")), "values");
  assert.equal(sectionKind(field("a", "datetime")), "date");
  assert.equal(sectionKind(field("a", "currency")), "number");
  assert.equal(sectionKind(field("a", "url")), "text");
  assert.equal(sectionKind(field("a", "longtext")), null);
});

test("defaults: the studio's list when it has one, else the value fields ranked", () => {
  assert.deepEqual(fields(defaultSections(type, null)), ["status", "entity", "step", "priority", "assignees", "tags", "done"]);
  assert.deepEqual(defaultSections(type, { task: [{ field: "status" }, { field: "due", bucket: "week" }, { bad: 1 }] }), [{ field: "status" }, { field: "due", bucket: "week" }]);
  const many = { key: "x", fields: Array.from({ length: 12 }, (_, i) => field(`f${i}`, "enum")) };
  assert.equal(defaultSections(/** @type {any} */ (many), {}).length, DEFAULT_SECTIONS);
});

test("sections resolve paths and labels; ones that cannot be followed drop out", () => {
  const shown = panelSections(schema, type, ["status", { field: "entity:shot.sequence" }, { field: "stereo" }, { field: "gone" }, "status", { field: "assignees" }], null);
  assert.deepEqual(
    shown.map((s) => [s.key, s.label, s.kind, s.list]),
    [
      ["status", "Status", "values", false],
      ["entity:shot.sequence", "Link ▸ Shot ▸ Sequence", "values", false],
      ["assignees", "Assignees", "values", true],
    ],
  );
  assert.deepEqual(panelSections(schema, type, [], null), []);
});

test("stored sections: field keys from before paths, objects, buckets checked", () => {
  assert.deepEqual(cleanSpec("status"), { field: "status" });
  assert.deepEqual(cleanSpec({ field: "due", bucket: "month" }), { field: "due", bucket: "month" });
  assert.deepEqual(cleanSpec({ field: "bid", bucket: { width: 5 } }), { field: "bid", bucket: { width: 5 } });
  assert.deepEqual(cleanSpec({ field: "bid", bucket: "fortnight" }), { field: "bid" });
  assert.equal(cleanSpec({ bucket: "day" }), null);
});

test("adding and removing sections keeps the ones this project switched off", () => {
  assert.deepEqual(fields(changeSections(type, ["status", "stereo", "step"], null, { remove: "step" })), ["status", "stereo"]);
  assert.deepEqual(fields(changeSections(type, ["status"], null, { add: { field: "entity:shot.sequence" } })), ["status", "entity:shot.sequence"]);
  assert.deepEqual(fields(changeSections(type, ["status"], null, { add: { field: "status" } })), ["status"]);
  assert.deepEqual(fields(changeSections(type, null, { task: [{ field: "status" }, { field: "tags" }] }, { remove: "tags" })), ["status"]);
});

test("date presets and ranges are conditions of the filter language", () => {
  assert.deepEqual(rangeCondition("due", { preset: "overdue" }), { field: "due", op: "lt", value: { unit: "day" } });
  assert.deepEqual(rangeCondition("due", { preset: "this_week" }), { field: "due", op: "in_calendar", value: { unit: "week" } });
  assert.deepEqual(rangeCondition("due", { preset: "next_7" }), { field: "due", op: "in_next", value: { n: 7, unit: "day" } });
  assert.deepEqual(rangeCondition("due", { preset: "none" }), { field: "due", op: "is_null" });
  assert.deepEqual(rangeCondition("bid", { range: { gte: 2, lte: "" } }), { field: "bid", op: "gte", value: 2 });
  assert.deepEqual(rangeCondition("bid", { range: { gte: 2, lt: 4 } }), { and: [{ field: "bid", op: "gte", value: 2 }, { field: "bid", op: "lt", value: 4 }] });
  assert.deepEqual(rangeCondition("name", { contains: " lay " }), { field: "name", op: "contains", value: "lay" });
  assert.equal(rangeCondition("bid", { range: {} }), null);
  assert.equal(rangeCondition("bid", "ip"), null);
});

test("bucket groups become ranges: weeks, months, years, number bands, empty", () => {
  assert.deepEqual(bucketRange("2026-12-07", "week"), { range: { gte: "2026-12-07", lte: "2026-12-13" } });
  assert.deepEqual(bucketRange("2026-02-01", "month"), { range: { gte: "2026-02-01", lte: "2026-02-28" } });
  assert.deepEqual(bucketRange("2026-01-01", "year"), { range: { gte: "2026-01-01", lte: "2026-12-31" } });
  assert.deepEqual(bucketRange("2026-12-07", "day"), { range: { gte: "2026-12-07", lte: "2026-12-07" } });
  assert.deepEqual(bucketRange(10, { width: 5 }), { range: { gte: 10, lt: 15 } });
  assert.equal(bucketRange(null, "week"), null);
  // Date-times: instants, the end exclusive (the next period starts).
  const dt = bucketRange("2026-12-07", "week", "datetime");
  assert.equal(new Date(/** @type {any} */ (dt).range.lt).getTime() - new Date(/** @type {any} */ (dt).range.gte).getTime(), 7 * 86400000);
});

test("ticks compile by kind: lists with contains_any, ranges OR-ed with values and empties", () => {
  const person = { type: "person", id: 2 };
  assert.deepEqual(facetCondition("assignees", [person], true), { field: "assignees", op: "contains_any", value: [person] });
  assert.deepEqual(facetCondition("step", [{ type: "step", id: 1 }]), { field: "step", op: "in", value: [{ type: "step", id: 1 }] });
  assert.equal(facetCondition("due", [{ range: {} }, { foo: 1 }]), null, "nothing understood: no condition");
  assert.deepEqual(viewFilter({ q: "", sort: [], filter: null, facets: { due: [{ foo: 1 }] } }, null), undefined);
  assert.deepEqual(facetCondition("due", [{ preset: "overdue" }, null]), { or: [{ field: "due", op: "lt", value: { unit: "day" } }, { field: "due", op: "is_null" }] });
  const state = { q: "", sort: [], filter: null, facets: { tags: ["comp"], status: ["ip"] } };
  assert.deepEqual(viewFilter(state, null, undefined, (k) => k === "tags"), {
    and: [
      { field: "tags", op: "contains_any", value: ["comp"] },
      { field: "status", op: "in", value: ["ip"] },
    ],
  });
});

test("live counts: the panel watches the type, its section paths and the paths of the filter it counts under", () => {
  const filter = { and: [{ field: "project", op: "is", value: 1 }, { or: [{ field: "entity:shot.sequence.status", op: "in", value: ["ip"] }, { not: { field: "step.name", op: "is", value: "x" } }] }] };
  assert.deepEqual(filterPaths(filter).sort(), ["entity:shot.sequence.status", "step.name"]);
  assert.deepEqual(watchSpec("task", ["status", "entity:shot.sequence", "step.name"], filter), {
    type: "task",
    filter: { field: "id", op: "is", value: 0 },
    aggregates: { paths: ["entity:shot.sequence", "entity:shot.sequence.status", "step.name"] },
  });
  assert.deepEqual(watchSpec("task", ["status"], undefined).aggregates, {});
  assert.deepEqual(watchSpec("task", ["a.b"], undefined, true).aggregates, {}, "paths refused: the type alone");
  const many = Array.from({ length: 50 }, (_, i) => `l${String(i).padStart(2, "0")}.x`);
  assert.equal(watchSpec("task", many, undefined).aggregates.paths?.length, MAX_WATCH_PATHS);
});

test("a tree section (ADR-0094): levels top first, labelled by the leaf's type; ones that cannot be followed drop out", () => {
  const tree = resolveTree(schema, type, "entity:shot>sequence");
  assert.equal(tree?.kind, "tree");
  assert.equal(tree?.label, "Sequence › Shot");
  assert.deepEqual(tree?.levels?.map((l) => l.path), ["entity:shot.sequence", "entity"]);
  assert.deepEqual(sectionPaths(/** @type {any} */ (tree)), ["entity:shot.sequence", "entity"]);
  assert.equal(resolveTree(schema, type, "entity:shot>nope"), null, "an unknown parent");
  assert.equal(resolveTree(schema, type, "entity:shot>sequence>code"), null, "a text field is no level");
  assert.equal(resolveTree(schema, type, "entity>sequence"), null, "a polymorphic leaf names its type");
  assert.equal(resolveTree(schema, type, "assignees>name"), null, "a list is no level");
  // Trees are sections like the others: kept in the person's list by key, removed by key.
  const shown = panelSections(schema, type, [{ field: "status" }, { field: "entity:shot>sequence" }, { field: "entity:shot>gone" }], null);
  assert.deepEqual(shown.map((s) => s.key), ["status", "entity:shot>sequence"]);
  assert.deepEqual(changeSections(type, [{ field: "entity:shot>sequence" }], null, { remove: "entity:shot>sequence" }), []);
});

test("the picker builds trees from links: leaves per link type, parents a level above", () => {
  assert.deepEqual(treeLeaves(schema, type).map((l) => [l.path, l.label]), [["entity:shot", "Link ▸ Shot"], ["entity:asset", "Link ▸ Asset"], ["step", "Step"]]);
  const shot = schema.entityTypes.find((/** @type {any} */ t) => t.key === "shot");
  assert.deepEqual(treeParents(schema, shot).map((p) => [p.key, p.next?.key ?? null]), [["sequence", "sequence"]]);
  assert.deepEqual(treeParents(schema, type).map((p) => p.key), ["priority", "entity", "step", "status", "done"]);
});

test("a tree's ticks compile to nodes of the filter language, and narrow the view like any section", () => {
  const ticks = [{ level: 0, value: { type: "sequence", id: 2 } }, { level: 1, value: { type: "shot", id: 5 } }, { level: 0, value: null }];
  assert.deepEqual(facetCondition("entity:shot>sequence", ticks), {
    or: [
      { field: "entity:shot.sequence", op: "is", value: { type: "sequence", id: 2 } },
      { and: [{ field: "entity", op: "type_is", value: "shot" }, { field: "entity:shot.sequence", op: "is_null" }] },
      { field: "entity", op: "is", value: { type: "shot", id: 5 } },
    ],
  });
  assert.equal(facetCondition("entity:shot>>bad", ticks), null, "a damaged key filters nothing");
  assert.deepEqual(viewFilter({ q: "", filter: null, facets: { "entity:shot>sequence": [{ level: 1, value: { type: "shot", id: 5 } }] }, sort: [] }, null), { field: "entity", op: "is", value: { type: "shot", id: 5 } });
});
