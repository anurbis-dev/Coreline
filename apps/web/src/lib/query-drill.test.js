import { test } from "node:test";
import assert from "node:assert/strict";
import { drillGridHref, drillKind, drillPath, drillable, drillSource, sameDrill } from "./query-drill.js";

/** @param {string} key @param {object} query */
const qf = (key, query) => /** @type {any} */ ({ key, label: key, type: "number", computed: true, settings: { query } });

test("counts, sums, averages, min and max open a list; latest of a field opens its record", () => {
  assert.equal(drillKind(qf("n", { type: "task", via: "entity", op: "count" })), "list");
  for (const op of ["sum", "avg", "min", "max"]) assert.equal(drillKind(qf("n", { type: "task", via: "entity", op, field: "bid" })), "list");
  assert.equal(drillKind(qf("s", { type: "task", via: "entity", op: "latest", field: "status" })), "record");
  // A latest record link is already a link; formulas and stored fields open nothing.
  assert.equal(drillKind(qf("v", { type: "version", via: "entity", op: "latest" })), null);
  assert.equal(drillKind(/** @type {any} */ ({ key: "f", type: "number", computed: true, settings: { formula: "1" } })), null);
  assert.equal(drillKind(/** @type {any} */ ({ key: "bid", type: "number" })), null);
  // A column through links shows another record's value: the row is not its source.
  assert.equal(drillKind(qf("entity.n", { type: "task", via: "entity", op: "count" })), null);
});

test("a value opens when it is shown: a count of 0 does, an empty cell does not", () => {
  const f = qf("n", { type: "task", via: "entity", op: "count" });
  assert.equal(drillable(f, 0), true);
  assert.equal(drillable(f, 3), true);
  assert.equal(drillable(f, null), false);
  assert.equal(drillable(f, undefined), false);
});

test("the API path and the grid address", () => {
  assert.equal(drillPath({ type: "shot", id: 4 }, "open_notes"), "/records/shot/4/query-fields/open_notes");
  assert.equal(drillPath({ type: "shot", id: 4 }, "n", "Europe/Moscow"), "/records/shot/4/query-fields/n?timeZone=Europe%2FMoscow");
  const schema = /** @type {any} */ ({ entityTypes: [{ key: "task", projectScoped: true }, { key: "person", projectScoped: false }] });
  const filter = { field: "entity", op: "is", value: { type: "shot", id: 4 } };
  const drill = { field: "n", source: { type: "shot", id: 4 }, op: "count", value: 1, type: "task", via: "entity", filter };
  const href = drillGridHref(schema, drill, 2) ?? "";
  assert.equal(href.split("?")[0], "/projects/2/task");
  assert.deepEqual(JSON.parse(new URLSearchParams(href.split("?")[1]).get("f") ?? ""), filter);
  // A project-scoped type has no grid outside a project.
  assert.equal(drillGridHref(schema, drill, null), null);
  assert.equal(drillGridHref(schema, { ...drill, type: "person" }, 2)?.split("?")[0], "/data/person");
});

test("the same drill-down is the same field of the same record", () => {
  const a = { source: { type: "shot", id: 1 }, field: "n" };
  assert.equal(sameDrill(a, { source: { type: "shot", id: 1 }, field: "n" }), true);
  assert.equal(sameDrill(a, { source: { type: "shot", id: 2 }, field: "n" }), false);
  assert.equal(sameDrill(a, null), false);
});

test("the source row is marked by id, only on a page of its type", () => {
  const target = { record: { type: "shot", id: 12 }, field: { key: "open_notes" } };
  assert.deepEqual(drillSource(target, "shot"), { id: 12, field: "open_notes" });
  // A list switched to a listed note's own query field has its source on another type's page.
  assert.equal(drillSource(target, "note"), null);
  assert.equal(drillSource(null, "shot"), null);
  assert.equal(drillSource(target, null), null);
});
