import { test } from "node:test";
import assert from "node:assert/strict";
import { calendar, groupOf, groupedEntries } from "./my-tasks.js";

test("this week runs Monday to Sunday", () => {
  // Tuesday 2026-12-08 (local).
  assert.deepEqual(calendar(new Date(2026, 11, 8, 10)), { today: "2026-12-08", weekEnd: "2026-12-13" });
  // Sunday is the week's last day.
  assert.deepEqual(calendar(new Date(2026, 11, 13, 23)), { today: "2026-12-13", weekEnd: "2026-12-13" });
});

test("a due date's group", () => {
  const cal = { today: "2026-12-08", weekEnd: "2026-12-13" };
  assert.equal(groupOf("2026-12-01", cal), "overdue");
  assert.equal(groupOf("2026-12-08", cal), "today");
  assert.equal(groupOf("2026-12-13", cal), "week");
  assert.equal(groupOf("2026-12-14", cal), "later");
  assert.equal(groupOf(null, cal), "none");
  assert.equal(groupOf("soon", cal), "none");
});

test("entries: a heading before each group that has tasks, tasks keep their order", () => {
  const cal = { today: "2026-12-08", weekEnd: "2026-12-13" };
  const due = { 1: "2026-12-20", 2: "2026-12-01", 3: null, 4: "2026-12-08", 5: "2026-11-30" };
  assert.deepEqual(groupedEntries([2, 5, 4, 1, 3], (id) => due[/** @type {1} */ (id)], cal), [
    { group: "overdue", count: 2 },
    { id: 2 },
    { id: 5 },
    { group: "today", count: 1 },
    { id: 4 },
    { group: "later", count: 1 },
    { id: 1 },
    { group: "none", count: 1 },
    { id: 3 },
  ]);
});
