import { test } from "node:test";
import assert from "node:assert/strict";
import { addWorkdays, holidayName, holidaySet, isHolidayList, isWorkday, NO_HOLIDAYS, weekday, workdayDiff, workdaysBetween, type HolidaySet } from "./calendar.ts";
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

// Holidays (ADR-0071 amendment "holidays").

const walkBetween = (from: number, to: number, h: HolidaySet) => {
  let n = 0;
  for (let d = from; d <= to; d++) if (isWorkday(d, h)) n++;
  return n;
};
const walkAdd = (day: number, n: number, h: HolidaySet) => {
  let d = day;
  let left = Math.abs(n);
  while (left > 0) {
    d += Math.sign(n);
    if (isWorkday(d, h)) left--;
  }
  return d;
};

test("holidays are days off; on a weekend they change nothing", () => {
  const h = holidaySet([
    { date: "2027-01-06", name: "Studio day" },
    { date: "2027-01-09", name: "Saturday party" },
  ]);
  assert.equal(isWorkday(day("2027-01-06"), h), false);
  assert.equal(isWorkday(day("2027-01-06")), true);
  assert.equal(holidayName(day("2027-01-06"), h), "Studio day");
  assert.equal(holidayName(day("2027-01-07"), h), null);
  assert.deepEqual([...h.days], [day("2027-01-06")]);
  assert.equal(workdaysBetween(day("2027-01-04"), day("2027-01-10"), h), 4);
  assert.equal(workdayDiff(day("2027-01-05"), day("2027-01-07"), h), 1);
  assert.equal(workdayDiff(day("2027-01-07"), day("2027-01-05"), h), -1);
  assert.equal(addWorkdays(day("2027-01-05"), 1, h), day("2027-01-07"));
  assert.equal(addWorkdays(day("2027-01-07"), -1, h), day("2027-01-05"));
  // From the holiday itself, as from a weekend: +1 is the next working day, -1 the one before.
  assert.equal(addWorkdays(day("2027-01-06"), 1, h), day("2027-01-07"));
  assert.equal(addWorkdays(day("2027-01-06"), -1, h), day("2027-01-05"));
});

test("yearly holidays repeat from their year on; 29 February only in leap years", () => {
  const h = holidaySet([
    { date: "2026-12-25", name: "Christmas", yearly: true },
    { date: "2024-02-29", name: "Leap", yearly: true },
  ]);
  assert.equal(isWorkday(day("2025-12-25"), h), true); // before its first year
  assert.equal(holidayName(day("2026-12-25"), h), "Christmas"); // Friday
  assert.equal(holidayName(day("2028-12-25"), h), "Christmas"); // Monday
  assert.equal(holidayName(day("2027-12-25"), h), null); // Saturday: left out, a day off anyway
  assert.equal(holidayName(day("2028-02-29"), h), "Leap");
  assert.equal(holidayName(day("2027-03-01"), h), null);
  // A one-off name wins over a yearly one on the same day.
  const both = holidaySet([
    { date: "2026-12-25", name: "Christmas", yearly: true },
    { date: "2030-12-25", name: "Big Christmas" },
  ]);
  assert.equal(holidayName(day("2030-12-25"), both), "Big Christmas");
});

test("a bad list is skipped, not thrown on", () => {
  assert.equal(holidaySet(null), NO_HOLIDAYS);
  assert.equal(holidaySet([{ date: "2027-02-30", name: "x" }, "nope"]), NO_HOLIDAYS);
  assert.equal(isHolidayList([{ date: "2027-01-06", name: "A" }]), true);
  assert.equal(isHolidayList([{ date: "2027-01-06", name: "A" }, { date: "2027-01-06", name: "B" }]), false);
  assert.equal(isHolidayList([{ date: "2027-01-06", name: " " }]), false);
  assert.equal(isHolidayList([{ date: "2027-1-6", name: "A" }]), false);
  assert.equal(isHolidayList([{ date: "2027-01-06", name: "A", extra: 1 }]), false);
});

test("counts and moves with holidays match walking the days", () => {
  let seed = 7;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  const base = day("2027-01-01");
  const list = Array.from({ length: 40 }, (_, i) => ({ date: new Date((base + i * 9 + rand(5)) * 86_400_000).toISOString().slice(0, 10), name: `H${i}` }));
  const h = holidaySet(list.filter((x, i, a) => a.findIndex((y) => y.date === x.date) === i));
  for (let i = 0; i < 2000; i++) {
    const a = base - 20 + rand(420);
    const b = a + rand(60) - 10;
    assert.equal(workdaysBetween(a, b, h), walkBetween(a, b, h), `between ${a} ${b}`);
    const n = rand(41) - 20;
    assert.equal(addWorkdays(a, n, h), walkAdd(a, n, h), `add ${a} ${n}`);
    assert.equal(workdayDiff(a, b, h), b >= a ? walkBetween(a + 1, b, h) : 0 - walkBetween(b, a - 1, h));
  }
});

test("a task moved by working days skips holidays and keeps its working days", () => {
  const h = holidaySet([{ date: "2027-01-06", name: "Studio day" }]);
  // Monday 4th to Tuesday 5th, moved by one: Tuesday 5th and Thursday 7th.
  assert.deepEqual(shiftWorkdays({ start: "2027-01-04", end: "2027-01-05", pauses: null }, 1, h), { start: "2027-01-05", end: "2027-01-07", pauses: null });
  assert.equal(addWorkdaysTo("2027-01-05", 1, h), "2027-01-07");
  assert.equal(workdayDiffOf("2027-01-05", "2027-01-07", h), 1);
  // A task left on a holiday moves off it one working day at a time, both ways.
  assert.deepEqual(shiftWorkdays({ start: "2027-01-06", end: "2027-01-06", pauses: null }, 1, h), { start: "2027-01-07", end: "2027-01-07", pauses: null });
  assert.deepEqual(shiftWorkdays({ start: "2027-01-06", end: "2027-01-06", pauses: null }, -1, h), { start: "2027-01-05", end: "2027-01-05", pauses: null });
  // Weekend work still keeps its days of the week.
  assert.deepEqual(shiftWorkdays({ start: "2027-01-09", end: "2027-01-10", pauses: null }, 1, h), { start: "2027-01-09", end: "2027-01-10", pauses: null });
});

test("holiday lookups stay fast", () => {
  const list = Array.from({ length: 30 }, (_, i) => ({ date: `2027-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 27) + 1).padStart(2, "0")}`, name: `H${i}`, yearly: true }));
  let t = performance.now();
  const h = holidaySet(list);
  const build = performance.now() - t;
  t = performance.now();
  let sum = 0;
  for (let i = 0; i < 100_000; i++) sum += workdaysBetween(20_000 + (i % 500), 20_100 + (i % 700), h) + addWorkdays(20_000 + (i % 900), (i % 30) - 15, h);
  const ops = performance.now() - t;
  assert.ok(sum > 0);
  assert.ok(build < 50, `building took ${build} ms`);
  assert.ok(ops < 1500, `200k operations took ${ops} ms`);
});
