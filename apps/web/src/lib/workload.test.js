import { test } from "node:test";
import assert from "node:assert/strict";
import { addWeeks, cellLevel, groupPeople, mondayOf } from "./workload.js";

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
