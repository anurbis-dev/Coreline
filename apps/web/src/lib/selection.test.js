import { test } from "node:test";
import assert from "node:assert/strict";
import { clickSelection, contextSelection, marqueeSelection } from "./selection.js";

const order = [1, 2, 3, 4, 5];

test("a plain click selects one row", () => {
  const r = clickSelection(new Set([1, 2]), order, 3, {}, 1);
  assert.deepEqual([...r.selected], [3]);
  assert.equal(r.anchor, 3);
});

test("Ctrl toggles and moves the anchor", () => {
  const added = clickSelection(new Set([1]), order, 3, { ctrl: true }, 1);
  assert.deepEqual([...added.selected].sort(), [1, 3]);
  const removed = clickSelection(added.selected, order, 3, { ctrl: true }, 3);
  assert.deepEqual([...removed.selected], [1]);
});

test("Shift selects the range in either direction and keeps the anchor", () => {
  assert.deepEqual([...clickSelection(new Set([2]), order, 4, { shift: true }, 2).selected], [2, 3, 4]);
  const up = clickSelection(new Set([4]), order, 1, { shift: true }, 4);
  assert.deepEqual([...up.selected], [1, 2, 3, 4]);
  assert.equal(up.anchor, 4);
});

test("Ctrl+Shift adds the range to what is selected", () => {
  assert.deepEqual([...clickSelection(new Set([5]), order, 2, { shift: true, ctrl: true }, 1).selected].sort(), [1, 2, 5]);
});

test("Shift without an anchor in view acts like a plain click", () => {
  assert.deepEqual([...clickSelection(new Set(), order, 2, { shift: true }, null).selected], [2]);
  assert.deepEqual([...clickSelection(new Set(), order, 2, { shift: true }, 99).selected], [2]);
});

test("a marquee toggles, or adds with Shift", () => {
  assert.deepEqual([...marqueeSelection(new Set([1, 2]), [2, 3], false)].sort(), [1, 3]);
  assert.deepEqual([...marqueeSelection(new Set([1, 2]), [2, 3], true)].sort(), [1, 2, 3]);
});

test("a context menu keeps a selection holding the row, and selects a row outside it alone", () => {
  const selected = new Set([1, 2, 3]);
  assert.equal(contextSelection(selected, 2), selected);
  assert.deepEqual([...contextSelection(selected, 5)], [5]);
  assert.deepEqual([...contextSelection(new Set(), 4)], [4]);
});
