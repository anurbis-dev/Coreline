import { test } from "node:test";
import assert from "node:assert/strict";
import { applySummary, templatesOf } from "./task-templates.js";

test("template records as choices", () => {
  assert.deepEqual(templatesOf([{ id: 3, fields: { name: "Shot standard", auto: true } }, { id: 4, fields: { name: "" } }]), [
    { id: 3, name: "Shot standard", auto: true },
    { id: 4, name: "#4", auto: false },
  ]);
});

test("what an apply did", () => {
  assert.deepEqual(applySummary({ tx: 9, created: 4, skipped: [] }, 2), { key: "templates.applied", params: { count: 4, records: 2 } });
  assert.deepEqual(applySummary({ tx: null, created: 0, skipped: [{ id: 1, reason: "nothing missing" }] }, 1), { key: "templates.nothingMissing", params: { count: 1 } });
});
