import { test } from "node:test";
import assert from "node:assert/strict";
import { bulkChanges, operationsFor, refusedAt, valuesHint } from "./bulk-edit.js";

/** @param {string} key @param {string} type @param {object} [more] */
const f = (key, type, more = {}) => /** @type {any} */ ({ key, label: key.toUpperCase(), type, ...more });

test("each field type offers its operations, set first", () => {
  assert.deepEqual(operationsFor(f("status", "status")), ["set", "clear"]);
  assert.deepEqual(operationsFor(f("status", "status", { required: true })), ["set"]);
  assert.deepEqual(operationsFor(f("cut_in", "number")), ["set", "shift", "clear"]);
  assert.deepEqual(operationsFor(f("due", "date")), ["set", "shift", "clear"]);
  assert.deepEqual(operationsFor(f("at", "datetime")), ["set", "clear"]);
  assert.deepEqual(operationsFor(f("assets", "multi_entity")), ["set", "add", "remove", "clear"]);
  assert.deepEqual(operationsFor(f("tags", "tags")), ["set", "add", "remove", "clear"]);
  assert.deepEqual(operationsFor(f("done", "checkbox")), ["set"]);
});

test("rows make one set and compute", () => {
  const out = bulkChanges([
    { field: f("status", "status"), op: "set", value: "ip" },
    { field: f("description", "longtext"), op: "clear", value: null },
    { field: f("tags", "tags"), op: "clear", value: null },
    { field: f("cut_in", "number"), op: "shift", value: -8 },
    { field: f("due", "date"), op: "shift", value: 3 },
    { field: f("assets", "multi_entity"), op: "add", value: [{ type: "asset", id: 1 }] },
    { field: f("labels", "multi_enum"), op: "remove", value: ["a"] },
  ]);
  assert.deepEqual(out.set, { status: "ip", description: null, tags: [] });
  assert.deepEqual(out.compute, { cut_in: { add: -8 }, due: { add: 3 }, assets: { append: [{ type: "asset", id: 1 }] }, labels: { remove: ["a"] } });
});

test("rows the server would refuse are caught first", () => {
  const code = (/** @type {any[]} */ rows) => {
    try {
      bulkChanges(rows);
      return null;
    } catch (e) {
      return /** @type {any} */ (e).code;
    }
  };
  assert.equal(code([]), "nothing");
  assert.equal(code([{ field: f("a", "text"), op: "set", value: "x" }, { field: f("a", "text"), op: "clear", value: null }]), "twice");
  assert.equal(code([{ field: f("n", "number"), op: "shift", value: null }]), "shiftNumber");
  assert.equal(code([{ field: f("n", "number"), op: "shift", value: 0 }]), "shiftNumber");
  assert.equal(code([{ field: f("d", "date"), op: "shift", value: 1.5 }]), "shiftWhole");
  assert.equal(code([{ field: f("t", "tags"), op: "add", value: [] }]), "noItems");
  assert.equal(code([{ field: f("s", "status"), op: "set", value: null }]), "emptySet");
  assert.equal(code([{ field: f("d", "text"), op: "set", value: "" }]), "emptySet");
  assert.equal(code([{ field: f("a", "multi_entity"), op: "set", value: [] }]), "emptySet");
  assert.equal(code([{ field: f("c", "checkbox"), op: "set", value: false }]), null);
});

test("the hint says empty, the value, a few values or mixed", () => {
  const text = (/** @type {unknown} */ v) => String(v);
  assert.deepEqual(valuesHint([null, "", []], text), { kind: "empty" });
  assert.deepEqual(valuesHint(["ip", "ip"], text), { kind: "one", text: "ip" });
  assert.deepEqual(valuesHint(["ip", null, "rev"], text), { kind: "few", count: 3, texts: ["ip", "—", "rev"] });
  assert.deepEqual(valuesHint(["a", "b", "c", "d"], text), { kind: "mixed", count: 4 });
  assert.deepEqual(valuesHint([], text), { kind: "empty" });
});

test("a refusal names the operation it stopped at and why", () => {
  assert.deepEqual(refusedAt('operation 2, field "code": this value is already used by another record'), { index: 2, field: "code", reason: "this value is already used by another record" });
  assert.deepEqual(refusedAt("operation 0: record is deleted; restore it first"), { index: 0, field: null, reason: "record is deleted; restore it first" });
  assert.equal(refusedAt("a bulk edit changes at most 5000 records"), null);
});
