import { test } from "node:test";
import assert from "node:assert/strict";
import { criticalPath, dayNumber, fitPauses, joinAll, linkBound, linkHolds, termsById, withTerm, joinPause, moveSegment, pauseAt, segmentsOf, shiftSplit, splitAt, type SplitDates } from "./schedule.ts";
import { normalizeFieldValue } from "./values.ts";

const task = (start: string, end: string, pauses: [string, string][] | null = null): SplitDates => ({ start, end, pauses: pauses && pauses.map(([from, to]) => ({ from, to })) });

test("pauses fit strictly inside the dates, merged", () => {
  assert.deepEqual(fitPauses("2027-01-04", "2027-01-15", [{ from: "2027-01-01", to: "2027-01-05" }, { from: "2027-01-10", to: "2027-01-11" }, { from: "2027-01-12", to: "2027-01-20" }]), [
    { from: "2027-01-05", to: "2027-01-05" },
    { from: "2027-01-10", to: "2027-01-14" },
  ]);
  assert.equal(fitPauses("2027-01-04", "2027-01-05", [{ from: "2027-01-04", to: "2027-01-05" }]), null);
  assert.equal(fitPauses("2027-01-04", null, [{ from: "2027-01-05", to: "2027-01-05" }]), null);
  assert.equal(fitPauses("2027-01-04", "2027-01-10", "junk"), null);
});

test("segments are the dates without the pauses", () => {
  assert.deepEqual(segmentsOf("2027-01-04", "2027-01-08", null), [{ from: "2027-01-04", to: "2027-01-08" }]);
  assert.deepEqual(segmentsOf("2027-01-04", "2027-01-15", [{ from: "2027-01-07", to: "2027-01-10" }]), [
    { from: "2027-01-04", to: "2027-01-06" },
    { from: "2027-01-11", to: "2027-01-15" },
  ]);
});

test("a split inserts a pause and keeps the work's length", () => {
  assert.deepEqual(splitAt(task("2027-01-04", "2027-01-08"), "2027-01-06"), task("2027-01-04", "2027-01-09", [["2027-01-06", "2027-01-06"]]));
  assert.deepEqual(splitAt(task("2027-01-04", "2027-01-08"), "2027-01-06", 3), task("2027-01-04", "2027-01-11", [["2027-01-06", "2027-01-08"]]));
  // Later pauses move with the work after the split.
  assert.deepEqual(splitAt(task("2027-01-04", "2027-01-12", [["2027-01-08", "2027-01-09"]]), "2027-01-05"), task("2027-01-04", "2027-01-13", [["2027-01-05", "2027-01-05"], ["2027-01-09", "2027-01-10"]]));
  // Not on the first day, nor in a pause, nor on a segment's first day, nor outside.
  assert.equal(splitAt(task("2027-01-04", "2027-01-08"), "2027-01-04"), null);
  assert.equal(splitAt(task("2027-01-04", "2027-01-12", [["2027-01-08", "2027-01-09"]]), "2027-01-08"), null);
  assert.equal(splitAt(task("2027-01-04", "2027-01-12", [["2027-01-08", "2027-01-09"]]), "2027-01-10"), null);
  assert.equal(splitAt(task("2027-01-04", "2027-01-08"), "2027-01-20"), null);
  assert.equal(splitAt(task("2027-01-04", "2027-01-08"), "2027-01-06", 0), null);
  // A day that does not exist is not rolled into the next month.
  assert.equal(splitAt(task("2027-02-20", "2027-03-10"), "2027-02-30"), null);
  assert.equal(fitPauses("2027-02-20", "2027-03-10", [{ from: "2027-02-30", to: "2027-03-01" }]), null);
});

test("a join is the inverse of a split", () => {
  const t = task("2027-01-04", "2027-01-08");
  const split = splitAt(t, "2027-01-06", 3)!;
  assert.equal(pauseAt(split, "2027-01-07"), 0);
  assert.equal(pauseAt(split, "2027-01-05"), -1);
  assert.deepEqual(joinPause(split, 0), t);
  assert.equal(joinPause(split, 1), null);
  const two = task("2027-01-04", "2027-01-20", [["2027-01-06", "2027-01-07"], ["2027-01-12", "2027-01-14"]]);
  assert.deepEqual(joinPause(two, 1), task("2027-01-04", "2027-01-17", [["2027-01-06", "2027-01-07"]]));
  assert.deepEqual(joinAll(two), task("2027-01-04", "2027-01-15"));
});

test("moving a segment resizes the pauses beside it and joins on touch", () => {
  const t = task("2027-01-04", "2027-01-20", [["2027-01-08", "2027-01-11"]]);
  // The second segment later: the pause grows and the end moves.
  assert.deepEqual(moveSegment(t, 1, 2), task("2027-01-04", "2027-01-22", [["2027-01-08", "2027-01-13"]]));
  // The first segment earlier: the start moves.
  assert.deepEqual(moveSegment(t, 0, -3), task("2027-01-01", "2027-01-20", [["2027-01-05", "2027-01-11"]]));
  // Stops at its neighbour; a closed pause joins the segments.
  assert.deepEqual(moveSegment(t, 1, -10), task("2027-01-04", "2027-01-16"));
  assert.deepEqual(moveSegment(t, 0, 10), task("2027-01-08", "2027-01-20"));
  assert.equal(moveSegment(t, 2, 1), null);
  assert.equal(moveSegment(t, 1, 0), null);
});

test("a shift moves the pauses with the task", () => {
  assert.deepEqual(shiftSplit(task("2027-01-04", "2027-01-20", [["2027-01-08", "2027-01-11"]]), -2), task("2027-01-02", "2027-01-18", [["2027-01-06", "2027-01-09"]]));
  assert.deepEqual(shiftSplit(task("2027-01-04", "2027-01-20"), 1), task("2027-01-05", "2027-01-21"));
});

test("date_ranges values are sorted and merged", () => {
  const def = { key: "p", type: "date_ranges" as const };
  const r = normalizeFieldValue(def, [{ from: "2027-01-10", to: "2027-01-12" }, { from: "2027-01-01", to: "2027-01-02" }, { from: "2027-01-03", to: "2027-01-04" }, { from: "2027-01-11", to: "2027-01-11" }]);
  assert.deepEqual(r, { ok: true, value: [{ from: "2027-01-01", to: "2027-01-04" }, { from: "2027-01-10", to: "2027-01-12" }] });
  assert.deepEqual(normalizeFieldValue(def, []), { ok: true, value: null });
  for (const v of ["x", [{ from: "2027-01-02", to: "2027-01-01" }], [{ from: "2027-02-30", to: "2027-03-01" }], [{ from: "2027-01-01" }], [{ from: "2027-01-01", to: "2027-01-01", x: 1 }], [null], Array(101).fill({ from: "2027-01-01", to: "2027-01-01" })]) {
    assert.equal(normalizeFieldValue(def, v).ok, false, JSON.stringify(v).slice(0, 80));
  }
});

test("link_terms values: sorted by id, plain links dropped, bad entries refused (ADR-0075)", () => {
  const def = { key: "t", type: "link_terms" as const };
  assert.deepEqual(normalizeFieldValue(def, [{ id: 9, kind: "ss", lag: 2 }, { id: 3, kind: "fs", lag: 0 }, { id: 4, kind: "ff" }]), { ok: true, value: [{ id: 4, kind: "ff", lag: 0 }, { id: 9, kind: "ss", lag: 2 }] });
  assert.deepEqual(normalizeFieldValue(def, [{ id: 3, kind: "fs", lag: 0 }]), { ok: true, value: null });
  for (const bad of [[{ id: 1, kind: "xx", lag: 0 }], [{ id: 0, kind: "ss", lag: 0 }], [{ id: 1, kind: "ss", lag: 1.5 }], [{ id: 1, kind: "ss", lag: 366 }], [{ id: 1, kind: "ss", lag: 0, x: 1 }], [{ id: 1, kind: "ss" }, { id: 1, kind: "ff" }], "ss"]) {
    assert.equal(normalizeFieldValue(def, bad).ok, false, JSON.stringify(bad));
  }
});

test("withTerm sets, clears and drops the terms of links that are gone", () => {
  const now = [{ id: 2, kind: "ss", lag: 1 }, { id: 5, kind: "ff", lag: 0 }];
  assert.deepEqual(withTerm(now, 3, { kind: "sf", lag: -2 }, [2, 3, 5]), [{ id: 2, kind: "ss", lag: 1 }, { id: 3, kind: "sf", lag: -2 }, { id: 5, kind: "ff", lag: 0 }]);
  assert.deepEqual(withTerm(now, 2, { kind: "fs", lag: 0 }, [2, 5]), [{ id: 5, kind: "ff", lag: 0 }]);
  assert.equal(withTerm(now, 5, null, [5]), null);
  assert.deepEqual([...termsById([{ id: 1, kind: "zz", lag: 0 }, null, { id: 2, kind: "ss", lag: 3 }])], [[2, { kind: "ss", lag: 3 }]]);
});

test("linkBound and linkHolds: the four kinds on whole days with working-day lags, and on instants", () => {
  // Monday 2027-04-05 is day 20913; P runs Monday to Friday.
  const mon = 20913;
  const p = { start: mon, end: mon + 4 };
  assert.deepEqual(linkBound("fs", 0, p, true), { side: "start", min: mon + 5 }, "the day after the last day, a Saturday");
  assert.deepEqual(linkBound("fs", 2, p, true), { side: "start", min: mon + 9 }, "after Tuesday, two working days after Friday");
  assert.deepEqual(linkBound("fs", -1, p, true), { side: "start", min: mon + 4 }, "a lead of one day overlaps the Friday");
  assert.deepEqual(linkBound("ss", 2, p, true), { side: "start", min: mon + 2 });
  assert.deepEqual(linkBound("ff", 1, p, true), { side: "end", min: mon + 7 }, "the next Monday");
  assert.deepEqual(linkBound("sf", 0, p, true), { side: "end", min: mon - 1 });
  assert.deepEqual(linkBound("fs", 1.5, { start: 1, end: 3.25 }, false), { side: "start", min: 4.75 });
  assert.equal(linkBound("fs", 0, { start: null, end: null }, true), null);
  // A predecessor with one date stands for both sides.
  assert.deepEqual(linkBound("ss", 0, { start: null, end: mon }, true), { side: "start", min: mon });
  assert.equal(linkHolds("fs", 0, p, { start: mon + 5, end: mon + 6 }, true), true);
  assert.equal(linkHolds("fs", 0, p, { start: mon + 4, end: mon + 6 }, true), false);
  assert.equal(linkHolds("ff", 0, p, { start: mon, end: mon + 3 }, true), false);
  assert.equal(linkHolds("ff", 0, p, { start: null, end: null }, true), true);
});

test("critical path: the chain that sets the finish, with slack in working days", () => {
  const d = (s: string) => dayNumber(s)!;
  const span = (a: string, b: string) => ({ start: d(a), end: d(b) });
  // A (Mon-Wed) -> B (Thu-Fri) -> D (next Mon-Tue): the finish. A -> C (Thu only): C has 3 working days to spare.
  const tasks = [
    { id: 1, span: span("2027-01-04", "2027-01-06"), upstream: [] },
    { id: 2, span: span("2027-01-07", "2027-01-08"), upstream: [{ id: 1, kind: "fs" as const, lag: 0 }] },
    { id: 3, span: span("2027-01-07", "2027-01-07"), upstream: [{ id: 1, kind: "fs" as const, lag: 0 }] },
    // Starts on Monday after B ends on Friday: no working day between, so the link is tight.
    { id: 4, span: span("2027-01-11", "2027-01-12"), upstream: [{ id: 2, kind: "fs" as const, lag: 0 }] },
    // Undated: left out.
    { id: 5, span: { start: null, end: null }, upstream: [{ id: 4, kind: "fs" as const, lag: 0 }] },
  ];
  const cp = criticalPath(tasks, true);
  assert.equal(cp.finish, d("2027-01-12"));
  assert.deepEqual(cp.tasks, [1, 2, 4]);
  assert.deepEqual(cp.links, [{ from: 1, to: 2 }, { from: 2, to: 4 }]);
  assert.equal(cp.slack.get(3), 3);
  assert.equal(cp.slack.has(5), false);
  // A lag of one working day on B -> D makes the link late: negative slack runs up the chain.
  const late = criticalPath(tasks.map((t) => (t.id === 4 ? { ...t, upstream: [{ id: 2, kind: "fs" as const, lag: 1 }] } : t)), true);
  assert.equal(late.slack.get(2), -1);
  assert.equal(late.slack.get(1), -1);
  assert.equal(late.slack.get(4), 0);
  assert.deepEqual(late.tasks, [1, 2, 4]);
});

test("critical path: start-to-start and finish-to-finish links, instants, loops", () => {
  // Instants in days: B starts two days after A starts (SS +2), B ends with A (FF): A sets the finish alone.
  const tasks = [
    { id: 1, span: { start: 0, end: 10 }, upstream: [] },
    { id: 2, span: { start: 2, end: 10 }, upstream: [{ id: 1, kind: "ss" as const, lag: 2 }] },
    { id: 3, span: { start: 1, end: 5 }, upstream: [{ id: 1, kind: "ff" as const, lag: -6 }] },
  ];
  const cp = criticalPath(tasks, false);
  assert.deepEqual(cp.tasks, [1, 2]);
  assert.deepEqual(cp.links, [{ from: 1, to: 2 }]);
  // C ends at 5; FF -6 asks for at least 4, so the link has 1 day; C's own gap to the finish is 5.
  assert.equal(cp.slack.get(3), 5);
  const loop = criticalPath([
    { id: 1, span: { start: 0, end: 1 }, upstream: [{ id: 2, kind: "fs" as const, lag: 0 }] },
    { id: 2, span: { start: 1, end: 2 }, upstream: [{ id: 1, kind: "fs" as const, lag: 0 }] },
    { id: 3, span: { start: 0, end: 3 }, upstream: [] },
  ], false);
  assert.equal(loop.looped, 2);
  assert.deepEqual(loop.tasks, [3]);
  // A task after a loop, and one before it, are still taken: 4 waits for the loop and sets the finish; 5 leads to 4.
  const around = criticalPath([
    { id: 1, span: { start: 0, end: 1 }, upstream: [{ id: 2, kind: "fs" as const, lag: 0 }] },
    { id: 2, span: { start: 1, end: 2 }, upstream: [{ id: 1, kind: "fs" as const, lag: 0 }, { id: 5, kind: "fs" as const, lag: 0 }] },
    { id: 4, span: { start: 6, end: 9 }, upstream: [{ id: 2, kind: "fs" as const, lag: 0 }, { id: 5, kind: "fs" as const, lag: 0 }] },
    { id: 5, span: { start: 2, end: 6 }, upstream: [] },
  ], false);
  assert.equal(around.looped, 2);
  assert.deepEqual(around.tasks, [5, 4]);
  assert.deepEqual(around.links, [{ from: 5, to: 4 }]);
  assert.equal(around.finish, 9);
  assert.deepEqual(criticalPath([], true), { finish: null, slack: new Map(), tasks: [], links: [], looped: 0 });
});
