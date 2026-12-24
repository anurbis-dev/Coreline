import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { MAX_WAIT_MS, localDay, msToNextDay, watchLocalDay } from "./local-day.js";

test("the local date and the time to the next local midnight", () => {
  const at = new Date(2026, 11, 24, 23, 59, 30).getTime();
  assert.equal(localDay(at), "2026-12-24");
  assert.equal(localDay(at + 30_000), "2026-12-25");
  assert.equal(msToNextDay(at), 30_000);
  assert.equal(msToNextDay(new Date(2026, 11, 31, 12).getTime()), 12 * 3600_000);
});

/** A fake document and window. */
function page() {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  return { doc, win };
}

test("fires once just after local midnight, not before, and again the next midnight", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date(2026, 11, 24, 23, 0).getTime() });
  const days = /** @type {string[]} */ ([]);
  const stop = watchLocalDay((d) => days.push(d), { ...page() });
  t.mock.timers.tick(59 * 60_000);
  assert.deepEqual(days, [], "still the 24th");
  t.mock.timers.tick(61_000);
  assert.deepEqual(days, ["2026-12-25"]);
  // Hourly checks in between say nothing: the date did not change.
  for (let i = 0; i < 23; i++) t.mock.timers.tick(MAX_WAIT_MS);
  assert.deepEqual(days, ["2026-12-25"]);
  t.mock.timers.tick(MAX_WAIT_MS);
  assert.deepEqual(days, ["2026-12-25", "2026-12-26"]);
  stop();
  t.mock.timers.tick(2 * 86_400_000);
  assert.equal(days.length, 2, "nothing after stop");
});

test("a tab that slept through midnight checks when shown or focused, once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date(2026, 11, 24, 22, 0).getTime() });
  const { doc, win } = page();
  const days = /** @type {string[]} */ ([]);
  const stop = watchLocalDay((d) => days.push(d), { doc, win });
  // The machine slept: the clock moved, no timer ran.
  t.mock.timers.setTime(new Date(2026, 11, 25, 8, 0).getTime());
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(days, [], "a hidden tab waits");
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(days, ["2026-12-25"]);
  win.dispatchEvent(new Event("focus"));
  win.dispatchEvent(new Event("pageshow"));
  assert.deepEqual(days, ["2026-12-25"], "the same date is said once");
  stop();
});

test("a clock or time zone change is noticed within the hour", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date(2026, 11, 24, 10, 0).getTime() });
  const days = /** @type {string[]} */ ([]);
  const stop = watchLocalDay((d) => days.push(d), { ...page() });
  t.mock.timers.setTime(new Date(2026, 11, 26, 10, 0).getTime() - MAX_WAIT_MS + 1);
  t.mock.timers.tick(MAX_WAIT_MS);
  assert.deepEqual(days, ["2026-12-26"]);
  stop();
});

test("works without a document or window", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const stop = watchLocalDay(() => {}, { doc: null, win: null });
    stop();
  } finally {
    mock.timers.reset();
  }
});
