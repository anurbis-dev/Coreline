import { test } from "node:test";
import assert from "node:assert/strict";
import { holidaySet } from "/shared/calendar.ts";
import { baselineBar, baselineMatches, baselineVariance, BASELINE_READ, idsToRead } from "./baseline.js";

const field = (key, type) => ({ key, label: key, type });
/** @type {any} */
const gm = { type: { key: "task" }, start: field("start", "date"), end: field("due", "date"), milestone: field("milestone", "checkbox"), pauses: null, holidays: undefined };
const baseline = { id: 1, name: "Bid", type: "task", project: 1, start: { field: "start", type: "date" }, end: { field: "due", type: "date" }, seq: 1, createdAt: "", createdBy: null };

test("a baseline compares only on the model's own fields and types", () => {
  assert.equal(baselineMatches(baseline, gm), true);
  assert.equal(baselineMatches({ ...baseline, end: { field: "end", type: "date" } }, gm), false);
  assert.equal(baselineMatches({ ...baseline, start: { field: "start", type: "datetime" } }, gm), false);
  assert.equal(baselineMatches({ ...baseline, type: "shot" }, gm), false);
});

test("a baseline bar spans its dates, whatever the live task is", () => {
  const day = (s) => Date.parse(`${s}T00:00:00Z`) / 86_400_000;
  assert.deepEqual(baselineBar({ start: "2027-01-04", end: "2027-01-08" }, gm), { from: day("2027-01-04"), to: day("2027-01-09"), start: true, end: true });
  assert.deepEqual(baselineBar({ start: "2027-01-04", end: "2027-01-04" }, gm), { from: day("2027-01-04"), to: day("2027-01-05"), start: true, end: true });
  assert.equal(baselineBar({ start: null, end: null }, gm), null);
});

test("variance counts working days on dates, later is positive", () => {
  // 2027-01-08 is a Friday: to Monday the 11th is one working day.
  assert.deepEqual(baselineVariance({ start: "2027-01-04", due: "2027-01-11" }, { start: "2027-01-04", end: "2027-01-08" }, gm), { start: 0, finish: 1 });
  assert.deepEqual(baselineVariance({ start: "2027-01-01", due: "2027-01-07" }, { start: "2027-01-04", end: "2027-01-08" }, gm), { start: -1, finish: -1 });
  // A holiday on the Monday: the Tuesday is the first working day after Friday.
  const h = holidaySet([{ date: "2027-01-11", name: "Off" }]);
  assert.equal(baselineVariance({ due: "2027-01-12" }, { start: null, end: "2027-01-08" }, gm, h).finish, 1);
  assert.deepEqual(baselineVariance({ start: "2027-01-04", due: null }, { start: "2027-01-04", end: "2027-01-08" }, gm), { start: 0, finish: null });
  // A milestone is its end on both sides.
  assert.deepEqual(baselineVariance({ start: "2027-01-01", due: "2027-01-12", milestone: true }, { start: "2027-01-08", end: "2027-01-08" }, gm), { start: 2, finish: 2 });
});

test("variance is in days to a tenth on date-times", () => {
  const dt = { ...gm, start: field("start", "datetime"), end: field("due", "datetime"), milestone: null };
  assert.deepEqual(baselineVariance({ start: "2027-01-04T12:00:00.000Z", due: "2027-01-05T00:00:00.000Z" }, { start: "2027-01-04T00:00:00.000Z", end: "2027-01-05T12:00:00.000Z" }, dt), { start: 0.5, finish: -0.5 });
});

test("ids are read once each, in chunks of the server's limit", () => {
  const loaded = Array.from({ length: BASELINE_READ + 3 }, (_, i) => i + 1);
  const chunks = idsToRead(loaded, new Set([1, 2]));
  assert.deepEqual(chunks.map((c) => c.length), [BASELINE_READ, 1]);
  assert.equal(chunks[0][0], 3);
  assert.deepEqual(idsToRead([1, 2], new Set([1, 2])), []);
});
