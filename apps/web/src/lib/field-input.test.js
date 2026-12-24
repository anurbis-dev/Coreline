import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFieldText } from "./field-input.js";

test("numbers parse; text that is no number is invalid, not empty", () => {
  assert.deepEqual(parseFieldText("number", " 1001 "), { ok: true, value: 1001 });
  assert.deepEqual(parseFieldText("currency", "12.5"), { ok: true, value: 12.5 });
  assert.deepEqual(parseFieldText("number", "abc"), { ok: false });
  assert.deepEqual(parseFieldText("number", "Infinity"), { ok: false });
  // A number input gives "" for text it cannot parse; only badInput tells it from an emptied input.
  assert.deepEqual(parseFieldText("number", "", { badInput: true }), { ok: false });
  assert.deepEqual(parseFieldText("number", ""), { ok: true, value: null });
});

test("dates and other types", () => {
  assert.deepEqual(parseFieldText("datetime", "not a date"), { ok: false });
  assert.equal(parseFieldText("datetime", "2026-11-18T10:00:00Z").ok, true);
  assert.deepEqual(parseFieldText("tags", "a, b,,c"), { ok: true, value: ["a", "b", "c"] });
  assert.deepEqual(parseFieldText("tags", ""), { ok: true, value: [] });
  assert.deepEqual(parseFieldText("text", "  keep spaces "), { ok: true, value: "  keep spaces " });
  assert.deepEqual(parseFieldText("text", "   "), { ok: true, value: null });
});

test("durations take what people type; a plain number is minutes; not a duration is invalid, not empty", () => {
  assert.deepEqual(parseFieldText("duration", "1h 30m"), { ok: true, value: 5400 });
  assert.deepEqual(parseFieldText("duration", "90m"), { ok: true, value: 5400 });
  assert.deepEqual(parseFieldText("duration", "1:30:00"), { ok: true, value: 5400 });
  assert.deepEqual(parseFieldText("duration", "90"), { ok: true, value: 5400 });
  assert.deepEqual(parseFieldText("duration", "45s"), { ok: true, value: 45 });
  assert.deepEqual(parseFieldText("duration", "-1h"), { ok: true, value: -3600 });
  assert.deepEqual(parseFieldText("duration", " "), { ok: true, value: null });
  assert.deepEqual(parseFieldText("duration", "2d"), { ok: false });
  assert.deepEqual(parseFieldText("duration", "soon"), { ok: false });
});
