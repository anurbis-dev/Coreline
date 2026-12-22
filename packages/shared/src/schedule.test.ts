import { test } from "node:test";
import assert from "node:assert/strict";
import { fitPauses, joinAll, joinPause, moveSegment, pauseAt, segmentsOf, shiftSplit, splitAt, type SplitDates } from "./schedule.ts";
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
