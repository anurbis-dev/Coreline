import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration, parseDuration } from "./duration.ts";

test("formatDuration: largest unit first, zero units left out (Jira style)", () => {
  const cases: Array<[number, string]> = [
    [0, "0m"],
    [0.4, "0m"],
    [1, "1s"],
    [45, "45s"],
    [60, "1m"],
    [90, "1m 30s"],
    [3600, "1h"],
    [5400, "1h 30m"],
    [3605, "1h 5s"],
    [3723, "1h 2m 3s"],
    [86400, "24h"],
    [360000, "100h"],
    [89.6, "1m 30s"],
    [-5400, "\u22121h 30m"],
    [-0.2, "0m"],
  ];
  for (const [seconds, text] of cases) assert.equal(formatDuration(seconds), text, String(seconds));
});

test("formatDuration: not a number gives an empty text", () => {
  for (const bad of [NaN, Infinity, -Infinity, "90" as unknown as number, null as unknown as number]) assert.equal(formatDuration(bad), "");
});

test("formatDuration: translated suffixes", () => {
  assert.equal(formatDuration(5430, { h: " ч", m: " мин", s: " с" }), "1 ч 30 мин 30 с");
  assert.equal(formatDuration(0, { h: " ч", m: " мин", s: " с" }), "0 мин");
});

test("parseDuration: units, clocks and plain numbers", () => {
  const cases: Array<[string, number]> = [
    ["1h 30m", 5400],
    ["1h30m", 5400],
    ["1H 30M", 5400],
    ["  90m ", 5400],
    ["1.5h", 5400],
    ["1,5h", 5400],
    [".5h", 1800],
    ["1h30", 5400],
    ["1m30", 90],
    ["1m 30s", 90],
    ["45s", 45],
    ["1h 2m 3s", 3723],
    ["1h 5s", 3605],
    ["2 hours 5 mins", 7500],
    ["1 hr 1 min 1 sec", 3661],
    ["1:30", 5400],
    ["1:30:00", 5400],
    ["0:00:45", 45],
    ["100:00", 360000],
    ["5400", 5400],
    ["0", 0],
    ["0m", 0],
    ["-1h", -3600],
    ["\u22121h 30m", -5400],
    ["- 90", -90],
    ["1.25s", 1],
    ["1,25h", 4500],
  ];
  for (const [text, seconds] of cases) assert.equal(parseDuration(text), seconds, text);
});

test("parseDuration: a plain number in the bare unit", () => {
  assert.equal(parseDuration("90", { bare: "minutes" }), 5400);
  assert.equal(parseDuration("1.5", { bare: "minutes" }), 90);
  assert.equal(parseDuration("90", { bare: "seconds" }), 90);
  assert.equal(parseDuration("1h", { bare: "minutes" }), 3600);
});

test("parseDuration: what is not a duration is null", () => {
  for (const bad of ["", "   ", "-", "h", "abc", "1d", "2w", "1h 1h", "30m 1h", "1s 1m", "1s30", "30 1h", "1:60", "1:5", "1:30:60", ":30", "1h-30m", "1..5h", "1h 30m extra", "1e3", "Infinity", "NaN", "1 2", "1,500", "1,500h", "1,5,5h", "1h, 30m", ","]) {
    assert.equal(parseDuration(bad), null, JSON.stringify(bad));
  }
});

test("parseDuration: translated suffixes are accepted too", () => {
  const units = { h: " ч", m: " мин", s: " с" };
  assert.equal(parseDuration("1 ч 30 мин", { units }), 5400);
  assert.equal(parseDuration("1h 30m", { units }), 5400);
});

test("formatDuration and parseDuration round trip", () => {
  for (const seconds of [0, 1, 59, 60, 61, 3599, 3600, 3601, 5400, 86399, 360000, 1234567, -1, -5400]) {
    assert.equal(parseDuration(formatDuration(seconds)), seconds, String(seconds));
  }
});

test("parseDuration: exact values on request (the import), whole seconds by default", () => {
  assert.equal(parseDuration("1234.6"), 1235);
  assert.equal(parseDuration("1234.6", { whole: false }), 1234.6);
  assert.equal(parseDuration("1.1h", { whole: false }), 3960);
  assert.equal(parseDuration("-0.25", { whole: false }), -0.25);
});
