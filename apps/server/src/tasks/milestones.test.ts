// Milestones (ADR-0075): the dates an operation must also write so a milestone keeps one date.

import { test } from "node:test";
import assert from "node:assert/strict";
import { milestoneAlign } from "./milestones.ts";

const k = { start: "start", end: "due", milestone: "milestone" };

test("milestoneAlign: the date the operation wrote, its end first; checking the box alone takes the stored end, else start", () => {
  const stored = { start: "2027-01-04", due: "2027-01-08", milestone: true };
  assert.deepEqual(milestoneAlign({ due: "2027-01-12" }, stored, k), { start: "2027-01-12" });
  assert.deepEqual(milestoneAlign({ start: "2027-01-05" }, stored, k), { due: "2027-01-05" });
  assert.deepEqual(milestoneAlign({ start: "2027-01-05", due: "2027-01-09" }, stored, k), { start: "2027-01-09" });
  assert.deepEqual(milestoneAlign({ milestone: true }, { ...stored, milestone: false }, k), { start: "2027-01-08" });
  assert.deepEqual(milestoneAlign({ milestone: true }, { start: "2027-01-04", due: null, milestone: false }, k), { due: "2027-01-04" });
  // A create: only what it writes.
  assert.deepEqual(milestoneAlign({ start: "2027-01-04", due: "2027-01-06", milestone: true }, null, k), { start: "2027-01-06" });
});

test("milestoneAlign: nothing for a task, an unchecked box, an aligned milestone, or no date at all", () => {
  assert.equal(milestoneAlign({ due: "2027-01-12" }, { start: "2027-01-04", due: "2027-01-08", milestone: false }, k), null);
  assert.equal(milestoneAlign({ milestone: false }, { start: "2027-01-04", due: "2027-01-08", milestone: true }, k), null);
  assert.equal(milestoneAlign({ due: "2027-01-12", start: "2027-01-12" }, { milestone: true }, k), null);
  assert.equal(milestoneAlign({ milestone: true }, { start: null, due: null, milestone: false }, k), null);
  assert.equal(milestoneAlign({ start: null, due: null }, { start: "2027-01-04", due: "2027-01-04", milestone: true }, k), null);
});

test("milestoneAlign: a milestone's pauses are cleared; a create reads the box's default", () => {
  const kp = { ...k, pauses: "pauses" };
  const split = { start: "2027-01-04", due: "2027-01-15", milestone: false, pauses: [{ from: "2027-01-07", to: "2027-01-08" }] };
  assert.deepEqual(milestoneAlign({ milestone: true }, split, kp), { start: "2027-01-15", pauses: null });
  // Without a pauses key the writer may edit, they stay.
  assert.deepEqual(milestoneAlign({ milestone: true }, split, k), { start: "2027-01-15" });
  assert.deepEqual(milestoneAlign({ start: "2027-01-04", due: "2027-01-06" }, { milestone: true }, k), { start: "2027-01-06" });
});
