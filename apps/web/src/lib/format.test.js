import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDateTime, formatValue, timecode } from "./format.js";

/** @param {string} type @param {any} [settings] */
const field = (type, settings) => ({ key: "f", label: "F", type, required: false, filterable: false, unique: false, builtin: false, description: "", settings });

test("empty values are empty text", () => {
  for (const v of [null, undefined, ""]) assert.equal(formatValue(field("text"), v), "");
});

test("numbers, percent, currency and timecode", () => {
  assert.equal(formatValue(field("number", { decimals: 2 }), 3, { locale: "en" }), "3.00");
  assert.equal(formatValue(field("number"), 1001, { locale: "en" }), "1001");
  assert.equal(formatValue(field("percent"), 45, { locale: "en" }), "45%");
  assert.equal(formatValue(field("currency", { currency: "EUR" }), 12.5, { locale: "en" }), "€12.50");
  assert.equal(formatValue(field("timecode", { fps: 24 }), 24 * 3661 + 5), "01:01:01:05");
  assert.equal(timecode(-25, 25), "-00:00:01:00");
});

test("a date never shifts by a day, whatever the time zone", () => {
  assert.equal(formatValue(field("date"), "2026-11-01", { locale: "en-US" }), "Nov 1, 2026");
});

test("a moment in time is shown in the reader's locale, the same as a datetime field", () => {
  const at = "2026-11-17T10:00:00.000Z";
  const expected = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" }).format(new Date(at));
  assert.equal(formatDateTime(at, "de-DE"), expected);
  assert.equal(formatValue(field("datetime"), at, { locale: "de-DE" }), expected);
});

test("choices show their labels and unknown keys as they are", () => {
  const choices = [{ key: "ip", label: "In progress" }];
  assert.equal(formatValue(field("status"), "ip", { choices }), "In progress");
  assert.equal(formatValue(field("enum"), "zz", { choices }), "zz");
  assert.equal(formatValue(field("multi_enum"), ["ip", "zz"], { choices }), "In progress, zz");
  assert.equal(formatValue(field("tags"), ["a", "b"]), "a, b");
});

test("links show cached names, and an ellipsis while loading", () => {
  /** @param {{ type: string, id: number }} ref */
  const linkName = (ref) => (ref.id === 1 ? "sh010" : undefined);
  assert.equal(formatValue(field("entity"), { type: "shot", id: 1 }, { linkName }), "sh010");
  assert.equal(formatValue(field("multi_entity"), [{ type: "shot", id: 1 }, { type: "shot", id: 2 }], { linkName }), "sh010, …");
  assert.equal(formatValue(field("checkbox"), true), "✓");
});

test("durations read like Jira's time tracking: 1h 30m, never raw seconds", () => {
  assert.equal(formatValue(field("duration"), 5400), "1h 30m");
  assert.equal(formatValue(field("duration"), 90), "1m 30s");
  assert.equal(formatValue(field("duration"), 0), "0m");
  assert.equal(formatValue(field("duration"), 1234.6), "20m 35s");
  assert.equal(formatValue(field("duration"), -3600), "\u22121h");
  assert.equal(formatValue(field("duration"), null), "");
});
