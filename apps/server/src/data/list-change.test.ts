import { test } from "node:test";
import assert from "node:assert/strict";
import { listChange } from "./write.ts";

const L = (...ids: number[]) => ids.map((id) => ({ type: "version", id }));

test("append adds new items before an item or at the end (ADR-0043)", () => {
  assert.deepEqual(listChange(L(1, 2), { append: L(3) }), L(1, 2, 3));
  assert.deepEqual(listChange(L(1, 2), { append: L(3, 4), before: { id: 2, type: "version" } }), L(1, 3, 4, 2));
  // Already there: stays where it is. Repeats are added once.
  assert.deepEqual(listChange(L(1, 2), { append: L(2, 5, 5), before: L(1)[0] }), L(5, 1, 2));
  assert.deepEqual(listChange(L(1), { append: L(2), before: L(9)[0] }), L(1, 2));
  assert.deepEqual(listChange([], { append: L(1), before: L(9)[0] }), L(1));
});

test("move keeps the given order, ignores items not in the list", () => {
  assert.deepEqual(listChange(L(1, 2, 3, 4), { move: L(4, 3), before: L(1)[0] }), L(4, 3, 1, 2));
  assert.deepEqual(listChange(L(1, 2, 3), { move: L(1) }), L(2, 3, 1));
  assert.deepEqual(listChange(L(1, 2, 3), { move: L(1), before: null }), L(2, 3, 1));
  assert.deepEqual(listChange(L(1, 2), { move: L(7) }), L(1, 2));
  // Before an item that is itself moved: to the end.
  assert.deepEqual(listChange(L(1, 2, 3), { move: L(1, 2), before: L(2)[0] }), L(3, 1, 2));
});

test("remove drops items; tags compare as text", () => {
  assert.deepEqual(listChange(L(1, 2, 3), { remove: L(2) }), L(1, 3));
  assert.deepEqual(listChange(["a", "b", "c"], { move: ["c"], before: "a" }), ["c", "a", "b"]);
});
