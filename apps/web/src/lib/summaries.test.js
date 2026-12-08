import { test } from "node:test";
import assert from "node:assert/strict";
import { NUMBER_TYPES as SHARED_NUMBER_TYPES } from "../../../../packages/shared/src/schema.ts";
import { NUMBER_TYPES, aggregateSpecs, cleanSummaries, groupKey, groupPath, groupsComparable, summaryOps } from "./summaries.js";

const field = (/** @type {string} */ key, /** @type {string} */ type) => /** @type {any} */ ({ key, label: key, type, builtin: false, required: false, filterable: true, unique: false, description: "" });

test("operations follow the field type", () => {
  assert.deepEqual(summaryOps(field("bid", "number")), ["sum", "avg", "min", "max", "count_value", "count_empty"]);
  assert.deepEqual(summaryOps(field("due", "date")), ["earliest", "latest", "count_value", "count_empty"]);
  assert.deepEqual(summaryOps(field("status", "status")), ["breakdown", "count_value", "count_empty"]);
  assert.deepEqual(summaryOps(field("assignees", "multi_entity")), ["count_distinct", "count_value", "count_empty"]);
  assert.deepEqual(summaryOps(field("notes", "longtext")), []);
  assert.deepEqual(summaryOps(field("cut", "timecode")).slice(0, 4), ["sum", "avg", "min", "max"]);
  assert.deepEqual([...NUMBER_TYPES].sort(), [...SHARED_NUMBER_TYPES].sort(), "the shared number types");
});

test("the request asks only for summaries their field still allows, keyed by column", () => {
  const fields = { bid: field("bid", "number"), status: field("status", "status"), "entity:shot.cut_in": field("entity:shot.cut_in", "number") };
  const specs = aggregateSpecs({ bid: { op: "sum" }, status: { op: "sum" }, gone: { op: "sum" }, "entity:shot.cut_in": { op: "max" } }, (k) => /** @type {any} */ (fields)[k]);
  assert.deepEqual(specs, [
    { key: "bid", op: "sum", field: "bid" },
    { key: "entity:shot.cut_in", op: "max", field: "entity:shot.cut_in" },
  ]);
});

test("group keys are the same for record values and the server's values", () => {
  assert.equal(groupKey({ id: 2, type: "person" }), groupKey({ type: "person", id: 2 }));
  assert.equal(groupKey({ type: "step", id: 4 }), "step:4");
  assert.equal(groupKey(null), "");
  assert.equal(groupKey([]), "");
  assert.equal(groupKey("ip"), "ip");
  assert.equal(groupKey(3), "3");
  assert.equal(groupKey(true), "true");
  assert.equal(groupPath(["step", "status"], [{ type: "step", id: 4 }, "ip"]), "/step=step:4/status=ip");
  assert.equal(groupPath(["step"], [null]), "/step=");
});

test("groups are summarized per group only when the server groups them as the grid does", () => {
  assert.equal(groupsComparable([field("step", "entity"), field("status", "status")]), true);
  assert.equal(groupsComparable([field("tags", "tags")]), false);
  assert.equal(groupsComparable([field("at", "datetime")]), false);
  assert.equal(groupsComparable([undefined]), false);
});

test("stored summaries are cleaned", () => {
  assert.deepEqual(cleanSummaries({ bid: { op: "sum" }, bad: { op: 3 }, worse: null }), { bid: { op: "sum" } });
  assert.deepEqual(cleanSummaries([1]), {});
});
