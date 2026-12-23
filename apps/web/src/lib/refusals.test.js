import { test } from "node:test";
import assert from "node:assert/strict";
import { bulkRefusals, importRefusals, refusalCode, refusedCells, refusedForRecord } from "./refusals.js";

test("a bulk dry run: refused records, and the others in selection order", () => {
  const s = bulkRefusals([5, 6, 7, 8], {
    refused: [{ id: 6, code: "forbidden", message: "you may not edit this record" }, { id: 8, field: "status", code: "weird", message: "x" }],
    refusedIds: [6, 8],
    refusedTotal: 2,
  });
  assert.deepEqual(s.refused, [
    { id: 6, field: null, code: "forbidden", message: "you may not edit this record" },
    { id: 8, field: "status", code: "invalid", message: "x" },
  ]);
  assert.deepEqual(s.allowed, [5, 7]);
  assert.equal(s.total, 2);
});

test("the full list of refused ids counts past the described ones", () => {
  const s = bulkRefusals([1, 2, 3], { refused: [{ id: 1, code: "deleted", message: "" }], refusedIds: [1, 3], refusedTotal: 2 });
  assert.deepEqual([s.total, s.allowed, s.refused.length], [2, [2], 1]);
});

test("an import dry run by id: one entry per record, its first refused cell", () => {
  const ids = [10, 11, 12];
  const answer = {
    errors: [
      { row: 1, column: 2, code: "invalid", message: '"abc" is not a number' },
      { row: 1, column: 3, code: "invalid", message: "second cell" },
      { row: 3, code: "forbidden", message: "you may not edit this record" },
    ],
    refusedRows: [1, 3],
  };
  const s = importRefusals(ids, ["cut_in", "code"], answer);
  assert.deepEqual(s.refused, [
    { id: 10, field: "cut_in", code: "invalid", message: '"abc" is not a number' },
    { id: 12, field: null, code: "forbidden", message: "you may not edit this record" },
  ]);
  assert.deepEqual(s.allowed, [11]);
  assert.deepEqual(refusedCells(ids, ["cut_in", "code"], answer.errors), ["10:cut_in", "10:code", "12:cut_in", "12:code"]);
});

test("codes and refusals for a record", () => {
  assert.equal(refusalCode("unique"), "unique");
  assert.equal(refusalCode(undefined), "invalid");
  assert.equal(refusedForRecord({ status: 409, message: "operation 3: record not found" }), true);
  assert.equal(refusedForRecord({ status: 409, message: "the selection now holds 3 records, not 4" }), false);
  assert.equal(refusedForRecord({ status: 500, message: "operation 1: boom" }), false);
});
