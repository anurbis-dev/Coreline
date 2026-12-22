import { test } from "node:test";
import assert from "node:assert/strict";
import { addWorkdays, isWorkday, weekday, workdayDiff, workdaysBetween } from "./calendar.ts";
import { addWorkdaysTo, dayNumber, shiftWorkdays, workdayDiffOf, type SplitDates } from "./schedule.ts";

const day = (s: string) => dayNumber(s) as number;

test("Monday to Friday are working days", () => {
  // 2027-01-04 is a Monday.
  assert.equal(weekday(day("2027-01-04")), 1);
  assert.deepEqual(
    ["2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08", "2027-01-09", "2027-01-10"].map((d) => isWorkday(day(d))),
    [true, true, true, true, true, false, false],
  );
  assert.equal(isWorkday(-1), true); // 1969-12-31, a Wednesday
});

test("working days between two days, both included", () => {
  assert.equal(workdaysBetween(day("2027-01-04"), day("2027-01-10")), 5);
  assert.equal(workdaysBetween(day("2027-01-09"), day("2027-01-10")), 0);
  assert.equal(workdaysBetween(day("2027-01-08"), day("2027-01-11")), 2);
  assert.equal(workdaysBetween(day("2027-01-11"), day("2027-01-08")), 0);
});

test("working days passed, signed", () => {
  assert.equal(workdayDiff(day("2027-01-08"), day("2027-01-09")), 0); // Friday to Saturday
  assert.equal(workdayDiff(day("2027-01-08"), day("2027-01-11")), 1); // Friday to Monday
  assert.equal(workdayDiff(day("2027-01-11"), day("2027-01-08")), -1);
  assert.equal(workdayDiff(day("2027-01-11"), day("2027-01-09")), 0); // Monday back to Saturday: not yet Friday
  assert.equal(workdayDiff(day("2027-01-04"), day("2027-01-04")), 0);
  assert.equal(workdayDiffOf("2027-01-04", "2027-01-18"), 10);
  assert.equal(workdayDiffOf("2027-01-04", null), null);
});

test("a day moved by working days lands on one", () => {
  assert.equal(addWorkdaysTo("2027-01-08", 1), "2027-01-11");
  assert.equal(addWorkdaysTo("2027-01-11", -1), "2027-01-08");
  assert.equal(addWorkdaysTo("2027-01-09", 1), "2027-01-11"); // Saturday + 1 is Monday
  assert.equal(addWorkdaysTo("2027-01-10", -1), "2027-01-08"); // Sunday - 1 is Friday
  assert.equal(addWorkdaysTo("2027-01-09", 0), "2027-01-09");
  assert.equal(addWorkdaysTo("2027-01-04", 10), "2027-01-18");
});

test("addWorkdays agrees with walking the days, and workdayDiff undoes it", () => {
  const walk = (d: number, n: number) => {
    let left = Math.abs(n);
    while (left > 0) {
      d += Math.sign(n);
      if (isWorkday(d)) left--;
    }
    return d;
  };
  for (let d = day("2027-01-01"); d < day("2027-01-15"); d++) {
    for (let n = -23; n <= 23; n++) {
      const got = addWorkdays(d, n);
      assert.equal(got, walk(d, n), `day ${d} + ${n}`);
      if (n !== 0) assert.equal(isWorkday(got), true);
      if (isWorkday(d)) assert.equal(workdayDiff(d, got), n);
    }
  }
});

const task = (start: string, end: string, pauses: [string, string][] | null = null): SplitDates => ({ start, end, pauses: pauses && pauses.map(([from, to]) => ({ from, to })) });

test("a task moved by working days keeps its working days", () => {
  // Thu–Fri moved by 1: Fri–Mon (two working days).
  assert.deepEqual(shiftWorkdays(task("2027-01-07", "2027-01-08"), 1), task("2027-01-08", "2027-01-11"));
  // Mon–Fri moved back by 1: Fri–Thu.
  assert.deepEqual(shiftWorkdays(task("2027-01-11", "2027-01-15"), -1), task("2027-01-08", "2027-01-14"));
  // A start on a weekend lands on a working day; Sat–Tue holds two working days.
  assert.deepEqual(shiftWorkdays(task("2027-01-09", "2027-01-12"), 1), task("2027-01-11", "2027-01-12"));
  assert.deepEqual(shiftWorkdays(task("2027-01-04", "2027-01-08"), 0), task("2027-01-04", "2027-01-08"));
});

test("a split task moves segment by segment", () => {
  // Mon–Tue, pause Wed, Thu–Fri; by 2: Wed–Thu, pause Fri–Sun, Mon–Tue.
  assert.deepEqual(shiftWorkdays(task("2027-01-04", "2027-01-08", [["2027-01-06", "2027-01-06"]]), 2), task("2027-01-06", "2027-01-12", [["2027-01-08", "2027-01-10"]]));
  // A pause of only a weekend closes when the move takes it off the weekend: Thu–Fri, Sat–Sun off, Mon by 1.
  assert.deepEqual(shiftWorkdays(task("2027-01-07", "2027-01-11", [["2027-01-09", "2027-01-10"]]), 1), task("2027-01-08", "2027-01-12"));
});

test("weekend work keeps its days of the week, by whole weeks", () => {
  // Sat–Sun: one or two working days are nearer no week than this one; four are nearer the next weekend.
  assert.deepEqual(shiftWorkdays(task("2027-01-09", "2027-01-10"), 1), task("2027-01-09", "2027-01-10"));
  assert.deepEqual(shiftWorkdays(task("2027-01-09", "2027-01-10"), 4), task("2027-01-16", "2027-01-17"));
  assert.deepEqual(shiftWorkdays(task("2027-01-09", "2027-01-10"), -5), task("2027-01-02", "2027-01-03"));
  // Mon, pause Tue–Fri, Sat–Sun: by 1 the Monday moves to Tuesday, the weekend part stays; the work stays one day.
  assert.deepEqual(shiftWorkdays(task("2027-01-04", "2027-01-10", [["2027-01-05", "2027-01-08"]]), 1), task("2027-01-05", "2027-01-10", [["2027-01-06", "2027-01-08"]]));
});
