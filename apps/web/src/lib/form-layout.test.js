import { test } from "node:test";
import assert from "node:assert/strict";
import { COLUMNS_FROM, rowKind, useColumns } from "./form-layout.js";

test("each kind of form field gets its row (P18)", () => {
  assert.equal(rowKind({ type: "text" }), "field");
  assert.equal(rowKind({ type: "select" }), "field");
  assert.equal(rowKind({ type: "textarea" }), "field");
  assert.equal(rowKind({ type: "checks" }), "field");
  assert.equal(rowKind({ type: "custom" }), "field");
  assert.equal(rowKind({ type: "checkbox" }), "check");
  // Code needs the width; an editor can ask for it, or for a boxed section.
  assert.equal(rowKind({ type: "textarea", code: true }), "wide");
  assert.equal(rowKind({ type: "textarea", code: true, wide: false }), "field");
  assert.equal(rowKind({ type: "custom", wide: true }), "wide");
  assert.equal(rowKind({ type: "custom", section: true }), "section");
  assert.equal(rowKind({ type: "custom", section: true, wide: true }), "section");
  assert.equal(rowKind({ type: "note" }), "note");
  assert.equal(rowKind({ type: "rows" }), "wide");
  // Only a custom editor is drawn as a section.
  assert.equal(rowKind({ type: "text", section: true }), "field");
});

test("a form with many short rows is laid out in two columns, unless told otherwise", () => {
  const short = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({ type: i % 3 ? "text" : "checkbox" }));
  assert.equal(useColumns(short(COLUMNS_FROM - 1)), false);
  assert.equal(useColumns(short(COLUMNS_FROM)), true);
  // Wide rows, sections and notes take the whole width anyway: they do not count.
  const mixed = [...short(COLUMNS_FROM - 1), { type: "custom", wide: true }, { type: "custom", section: true }, { type: "note" }, { type: "textarea", code: true }];
  assert.equal(useColumns(mixed), false);
  assert.equal(useColumns(short(2), true), true);
  assert.equal(useColumns(short(20), false), false);
  assert.equal(useColumns([]), false);
});
