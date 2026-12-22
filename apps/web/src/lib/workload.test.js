import { test } from "node:test";
import assert from "node:assert/strict";
import { workloadHref, addWeeks, cellLevel, groupPeople, mondayOf, rowOffsets, windowRange } from "./workload.js";

test("weeks start on Monday", () => {
  assert.equal(mondayOf("2027-01-06"), "2027-01-04");
  assert.equal(mondayOf("2027-01-10"), "2027-01-04", "Sunday");
  assert.equal(mondayOf("2027-01-04"), "2027-01-04");
  assert.equal(addWeeks("2027-01-04", 2), "2027-01-18");
  assert.equal(addWeeks("2027-01-04", -1), "2026-12-28");
});

test("cell levels", () => {
  assert.equal(cellLevel({ load: 0, over: false, taskDays: 0, booked: 0 }), "empty");
  assert.equal(cellLevel({ load: 0.3, over: false, taskDays: 1.5, booked: 0 }), "light");
  assert.equal(cellLevel({ load: 0.7, over: false, taskDays: 3.5, booked: 0 }), "normal");
  assert.equal(cellLevel({ load: 1, over: false, taskDays: 5, booked: 0 }), "full");
  assert.equal(cellLevel({ load: 1.2, over: true, taskDays: 6, booked: 0 }), "over");
});

test("people in groups by name, without a group last", () => {
  const people = [{ id: 1, group: { type: "department", id: 2 } }, { id: 2, group: null }, { id: 3, group: { type: "department", id: 1 } }];
  const g = groupPeople(people, (id) => (id === 1 ? "Anim" : "Comp"));
  assert.deepEqual(g.map((x) => [x.name, x.people.map((p) => p.id)]), [["Anim", [3]], ["Comp", [1]], ["", [2]]]);
});

test("the rows a windowed grid draws for a view", () => {
  const offsets = rowOffsets([30, 40, 40, 40, 30, 40]);
  assert.deepEqual(offsets, [0, 30, 70, 110, 150, 180, 220]);
  assert.deepEqual(windowRange(offsets, 0, 60, 0), { first: 0, last: 2 });
  assert.deepEqual(windowRange(offsets, 75, 50, 0), { first: 2, last: 4 });
  assert.deepEqual(windowRange(offsets, 75, 50, 1), { first: 1, last: 5 });
  assert.deepEqual(windowRange(offsets, -100, 50, 2), { first: 0, last: 3 }, "above the first row: from the top");
  assert.deepEqual(windowRange(offsets, 500, 50, 0), { first: 5, last: 6 }, "past the end: the last row");
  assert.deepEqual(windowRange([0], 0, 100, 3), { first: 0, last: 0 }, "no rows");
});

test("a dashboard heatmap opens the workload page at its weeks (ADR-0074)", () => {
  assert.equal(workloadHref(7, { from: "2026-12-23", weeks: 8 }), "/projects/7/workload?from=2026-12-21&weeks=8");
  assert.equal(workloadHref(null, { from: "2026-12-21", weeks: 4, group: 3 }), "/workload?from=2026-12-21&weeks=4&group=3");
  assert.equal(workloadHref(null, {}), "/workload");
});
