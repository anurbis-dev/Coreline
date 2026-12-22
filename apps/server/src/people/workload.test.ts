import { test } from "node:test";
import assert from "node:assert/strict";
import { holidaySet, isWorkday, workdaysBetween } from "@coreline/shared";
import { computeWorkload, dayOfDate, mondayOf, parseTaskLines, WorkloadSum, type WorkTask } from "./workload.ts";

const mon = dayOfDate("2027-01-04");
const ann = { id: 1, name: "Ann", group: null };
const bob = { id: 2, name: "Bob", group: null };

test("days and weeks", () => {
  assert.equal(mondayOf(dayOfDate("2027-01-10")), mon, "a Sunday belongs to the week before");
  assert.equal(isWorkday(dayOfDate("2027-01-09")), false);
  assert.equal(isWorkday(mon), true);
});

test("a bid spreads over working days and assignees; one date counts on that day", () => {
  const g = computeWorkload(mon, 2, [ann, bob], [
    // 6 days over Thu..Wed next week (Thu, Fri, Mon, Tue, Wed = 5 working days), shared by two: 0.6 a day each.
    { id: 10, assignees: [1, 2], bid: 6, start: mon + 3, end: mon + 9 },
    { id: 11, assignees: [1], bid: 1, start: mon, end: null },
    { id: 12, assignees: [2], bid: 2, start: null, end: null },
  ], []);
  const a = g.people[0]!;
  assert.deepEqual(a.weeks.map((w) => w.taskDays), [2.2, 1.8]);
  assert.deepEqual(a.weeks.map((w) => w.count), [2, 1], "the grid counts a cell's tasks");
  assert.equal("tasks" in a.weeks[0]!, false, "and does not list them (ADR-0064 amendment of 2026-12-22)");
  assert.deepEqual(g.people[1]!.unscheduled, { count: 1, days: 2 });
});

test("with detail, a cell lists its tasks, most days first", () => {
  const g = computeWorkload(mon, 1, [ann], [
    { id: 10, assignees: [1, 2], bid: 6, start: mon + 3, end: mon + 9 },
    { id: 11, assignees: [1], bid: 1, start: mon, end: null },
  ], [], undefined, { detail: true });
  const w = g.people[0]!.weeks[0]!;
  assert.deepEqual(w.tasks, [{ id: 10, days: 1.2 }, { id: 11, days: 1 }]);
  assert.equal(w.count, 2);
  assert.throws(() => new WorkloadSum(mon, 1, [ann]).detailed(), /detail/);
});

test("the sums do not depend on the order tasks come in", () => {
  // Thirds of a day add up to other hundredths in another order as floats; whole millionths do not.
  const tasks: WorkTask[] = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, assignees: [1], shares: 3, bid: 1 + (i % 7) / 3, start: mon + (i % 5), end: mon + 4 + (i % 9) }));
  const json = (list: WorkTask[]) => JSON.stringify(computeWorkload(mon, 3, [ann], list, []));
  const first = json(tasks);
  for (let k = 0; k < 5; k++) {
    const shuffled = tasks.map((t) => [Math.sin(t.id * (k + 1)), t] as const).sort((x, y) => x[0] - y[0]).map(([, t]) => t);
    assert.equal(json(shuffled), first);
  }
});

test("task lines: ids, bids, missing values, lists of people and of other types", () => {
  const seen: unknown[][] = [];
  const visit = (...v: unknown[]) => seen.push([v[0], [...(v[1] as number[])], ...v.slice(2)]);
  const text = [
    "7 1 4.5 0 4 12",
    "8 2 2   3,4",
    "9 1  -3 2 ",
    '10 3 6 1 1 [{"id": 5, "type": "person"}, {"id": 1, "type": "vendor"}, {"id": 6, "type": "person"}]',
  ].join("\n");
  parseTaskLines(text, true, "person", 1, visit);
  assert.deepEqual(seen, [
    [7, [12], 1, 4.5, 0, 4],
    [8, [3, 4], 2, 2, null, null],
    [9, [], 1, null, -3, 2],
    [10, [5, 6], 3, 6, 1, 1],
  ]);
  seen.length = 0;
  parseTaskLines("1 7200 10 11 3", false, "person", 1 / 3600 / 8, visit);
  assert.deepEqual(seen, [[0, [3], 1, 0.25, 10, 11]], "a duration bid in days; no id");
  seen.length = 0;
  parseTaskLines("", false, "person", 1, visit);
  assert.deepEqual(seen, []);
});

test("leave lowers capacity; bookings are planned load; overbooking", () => {
  const g = computeWorkload(mon, 1, [ann], [{ id: 10, assignees: [1], bid: 5, start: mon, end: mon + 4 }], [
    { person: 1, leave: true, from: mon + 4, to: mon + 4, share: 1 },
    { person: 1, leave: false, from: mon, to: mon + 6, share: 0.5 },
  ]);
  const w = g.people[0]!.weeks[0]!;
  assert.deepEqual([w.capacity, w.taskDays, w.booked, w.leave], [4, 5, 2.5, 1]);
  assert.equal(w.load, 1.25);
  assert.equal(w.over, true);
  const free = computeWorkload(mon, 1, [ann], [], [{ person: 1, leave: true, from: mon, to: mon + 6, share: 1 }]).people[0]!.weeks[0]!;
  assert.deepEqual([free.capacity, free.load, free.over], [0, 0, false], "a week of leave with nothing to do is not over");
});

test("working days are counted however long the task; its days in the range get their share", () => {
  assert.equal(workdaysBetween(mon, mon + 6), 5);
  assert.equal(workdaysBetween(mon + 5, mon + 6), 0);
  assert.equal(workdaysBetween(mon, mon + 13), 10);
  const from = dayOfDate("2023-01-02");
  const to = dayOfDate("2027-12-31");
  const g = computeWorkload(mon, 1, [ann], [{ id: 1, assignees: [1], bid: workdaysBetween(from, to), start: from, end: to }], []);
  assert.equal(g.people[0]!.weeks[0]!.taskDays, 5, "a day a day, years in");
  const weekend = computeWorkload(mon, 1, [ann], [{ id: 2, assignees: [1], bid: 2, start: mon + 5, end: mon + 6 }], []);
  assert.equal(weekend.people[0]!.weeks[0]!.taskDays, 2, "a weekend task counts on its days");
  const noBid = computeWorkload(mon, 1, [ann], [{ id: 3, assignees: [1], bid: null, start: mon, end: mon + 2 }], []);
  assert.deepEqual([noBid.people[0]!.weeks[0]!.taskDays, noBid.people[0]!.unscheduled.count], [0, 0], "dated without a bid: no load, not unscheduled");
});

test("holidays are not working days: they leave the capacity and the bid spreads over the other days", () => {
  // Wednesday 6 January off: a 4-day bid over the week fills the four working days; capacity is 4.
  const h = holidaySet([{ date: "2027-01-06", name: "Studio day" }]);
  const g = computeWorkload(mon, 2, [ann], [{ id: 1, assignees: [1], bid: 4, start: mon, end: mon + 4 }], [{ person: 1, leave: false, from: mon, to: mon + 13, share: 1 }], h);
  const [w1, w2] = g.people[0]!.weeks;
  assert.deepEqual([w1!.capacity, w1!.taskDays, w1!.booked, w1!.load, w1!.over], [4, 4, 4, 1, false]);
  assert.deepEqual([w2!.capacity, w2!.booked], [5, 5]);
  // Without the holiday the same week has room left.
  assert.equal(computeWorkload(mon, 1, [ann], [{ id: 1, assignees: [1], bid: 4, start: mon, end: mon + 4 }], []).people[0]!.weeks[0]!.load, 0.8);
});
