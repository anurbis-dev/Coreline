import { test } from "node:test";
import assert from "node:assert/strict";
import { newerRecord, statusFieldOf } from "./review-status.js";

test("the status field of a type: the first status field in use", () => {
  assert.equal(statusFieldOf({ fields: [{ key: "code", type: "text" }, { key: "s", type: "status", enabled: false }, { key: "status", type: "status" }] })?.key, "status");
  assert.equal(statusFieldOf({ fields: [{ key: "kind", type: "enum" }] }), null);
  assert.equal(statusFieldOf(null), null);
});

test("a realtime record replaces the one on screen unless it is older", () => {
  const a = { id: 1, version: 3 };
  assert.equal(newerRecord(a, { id: 1, version: 4 }).version, 4);
  assert.equal(newerRecord(a, { id: 1, version: 2 }), a);
  assert.equal(newerRecord(a, { id: 2, version: 9 }), a);
  assert.equal(newerRecord(a, null), a);
});
