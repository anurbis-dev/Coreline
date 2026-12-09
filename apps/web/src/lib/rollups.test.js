import { test } from "node:test";
import assert from "node:assert/strict";
import { doneValues, doneCount, rollupAt, rollupField, rollupFieldOf, rollupKey, rollupsOf } from "./rollups.js";

const f = (/** @type {string} */ key, /** @type {string} */ type, extra = {}) => ({ key, label: key, type, required: false, filterable: true, unique: false, builtin: false, description: "", ...extra });
const rule = { type: "task", via: "entity", field: "status", rules: [{ all: ["fin"], then: "fin" }], else: "wtg" };
const shot = { key: "shot", label: "Shot", labelPlural: "Shots", fields: [f("status", "status", { settings: { rollup: rule } }), f("code", "text"), f("kind", "enum", { settings: { rollup: { ...rule, field: "hidden" } } })] };
const task = { key: "task", label: "Task", labelPlural: "Tasks", fields: [f("entity", "entity"), f("status", "status")] };
const schema = /** @type {any} */ ({ entityTypes: [shot, task] });

test("rollups the reader can follow, as columns", () => {
  const list = rollupsOf(schema, /** @type {any} */ (shot));
  assert.deepEqual(list.map((r) => r.field.key), ["status"], "a rule over a field the reader cannot see is left out");
  const col = rollupField(/** @type {any} */ (shot.fields[0]), /** @type {any} */ (task), (k, p) => `${k}:${p.field}:${p.type}`);
  assert.equal(col.key, "@rollup:status");
  assert.equal(col.label, "rollup.column:status:Tasks");
  assert.equal(rollupKey("status"), "@rollup:status");
  assert.equal(rollupFieldOf("@rollup:status"), "status");
  assert.equal(rollupFieldOf("status"), null);
  assert.equal(rollupFieldOf("@rollup:"), null);
});

test("a row's value: not loaded, nothing, a suggestion with its count", () => {
  assert.equal(rollupAt(undefined, "@rollup:status"), undefined);
  assert.equal(rollupAt({}, "@rollup:status"), undefined);
  assert.equal(rollupAt({ "@rollup:status": null }, "@rollup:status"), null);
  const r = rollupAt({ "@rollup:status": { value: "ip", breakdown: [{ value: "ip", count: 2 }, { value: "fin", count: 3 }], total: 5 } }, "@rollup:status");
  assert.equal(r?.value, "ip");
  const twoRules = { ...rule, rules: [{ all: ["fin", "apr"], then: "fin" }, { any: ["ip"], then: "ip" }] };
  assert.deepEqual(doneValues(twoRules), ["fin", "apr"]);
  assert.equal(doneCount(/** @type {any} */ (r), twoRules), 3, "the done values, not the suggestion");
});
