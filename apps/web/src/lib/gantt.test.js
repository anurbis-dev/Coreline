import { test } from "node:test";
import assert from "node:assert/strict";
import { holidaySet } from "/shared/calendar.ts";
import { barEdges, barOf, dayOf, defaultRange, dragDates, drawnTaskFields, farLinks, ganttModelOf, ganttTip, groupDrag, isMilestone, linkLate, linkPath, linksOf, marqueeHits, missedMilestones, partAt, pausesOf, splitDatesOf, startsTooEarly, summaryBar, summaryOf, TAP_HOLD, TAP_MOVE, tapShowsTip, tipPlace, upstreamOf, valueOf, workdayDrag, workdaysOn } from "./gantt.js";

const f = (/** @type {string} */ key, /** @type {string} */ type) => ({ key, label: key, type, required: false, filterable: true, unique: false, builtin: false, description: "" });
const task = { key: "task", fields: [f("name", "text"), f("start", "date"), f("due", "date"), f("upstream_tasks", "multi_entity"), f("pauses", "date_ranges")] };
const schema = /** @type {any} */ ({ entityTypes: [task] });
const model = /** @type {any} */ ({ type: "task", start: "start", end: "due", dependencies: "upstream_tasks", name: "name", pauses: "pauses" });
const gm = /** @type {any} */ (ganttModelOf(schema, model, "task"));

test("the model: on the task page with date fields", () => {
  assert.equal(gm.start.key, "start");
  assert.equal(ganttModelOf(schema, model, "shot"), null);
  assert.equal(ganttModelOf(schema, { ...model, end: null }, "task"), null);
});

test("dates as days and back", () => {
  const d = dayOf("2026-12-07", "date");
  assert.equal(valueOf(/** @type {number} */ (d), "date"), "2026-12-07");
  assert.equal(dayOf("nope", "date"), null);
  assert.equal(valueOf(/** @type {number} */ (dayOf("2026-12-07T12:00:00.000Z", "datetime")), "datetime"), "2026-12-07T12:00:00.000Z");
});

test("bars: an end date reaches the end of its day; one date gives one day", () => {
  const s = /** @type {number} */ (dayOf("2026-12-07", "date"));
  assert.deepEqual(barOf({ start: "2026-12-07", due: "2026-12-09" }, gm), { from: s, to: s + 3, start: true, end: true });
  assert.deepEqual(barOf({ start: "2026-12-07" }, gm), { from: s, to: s + 1, start: true, end: false });
  assert.deepEqual(barOf({ due: "2026-12-07" }, gm), { from: s, to: s + 1, start: false, end: true });
  assert.equal(barOf({}, gm), null);
});

test("drags: move both dates, resize one end, never past the other", () => {
  const bar = /** @type {any} */ (barOf({ start: "2026-12-07", due: "2026-12-09" }, gm));
  assert.deepEqual(dragDates(bar, gm, "move", 2.4), { start: "2026-12-09", end: "2026-12-11" });
  assert.deepEqual(dragDates(bar, gm, "end", -1), { end: "2026-12-08" });
  assert.deepEqual(dragDates(bar, gm, "end", -9), { end: "2026-12-07" }, "at least one day");
  assert.deepEqual(dragDates(bar, gm, "start", 9), { start: "2026-12-09" });
  assert.equal(dragDates(bar, gm, "move", 0.3), null);
  const inverted = /** @type {any} */ (barOf({ start: "2026-12-10", due: "2026-12-07" }, gm));
  assert.equal(inverted.inverted, true);
  assert.equal(dragDates(inverted, gm, "move", 1), null, "a start after the end is not dragged");
  const onlyStart = /** @type {any} */ (barOf({ start: "2026-12-07" }, gm));
  assert.deepEqual(dragDates(onlyStart, gm, "move", 1), { start: "2026-12-08" }, "an empty date stays empty");
});

test("the timeline reaches every bar", () => {
  const r = defaultRange(20000, [{ from: 19000, to: 19003, start: true, end: true }, { from: 21000, to: 21002, start: true, end: true }]);
  assert.equal(r.from, 19000 - 14);
  assert.equal(r.to, 21002 + 30);
  assert.deepEqual(defaultRange(20000), { from: 20000 - 42, to: 20000 - 42 + 365 });
});

test("dependencies and early starts", () => {
  assert.deepEqual(upstreamOf({ upstream_tasks: [{ type: "task", id: 3 }, { type: "task", id: 4 }] }, gm), [3, 4]);
  assert.deepEqual(upstreamOf({}, gm), []);
  const a = /** @type {any} */ (barOf({ start: "2026-12-07", due: "2026-12-09" }, gm));
  const b = /** @type {any} */ (barOf({ start: "2026-12-10", due: "2026-12-12" }, gm));
  const c = /** @type {any} */ (barOf({ start: "2026-12-09", due: "2026-12-12" }, gm));
  assert.equal(startsTooEarly(b, a), false);
  assert.equal(startsTooEarly(c, a), true);
});

test("dependencies leaving the rows drawn: which way the other task is", () => {
  // Rows 10..19 are drawn; task 1 (row 12) waits for 2 (row 3) and 9 (not on the page); 4 (row 30) waits for 1;
  // 5 and 6 are both drawn, so their arrow is an ordinary one.
  // 7 is in a drawn row without a bar: no edge to run to.
  const rows = new Map([[1, 12], [2, 3], [4, 30], [5, 14], [6, 15], [7, 16]]);
  const loaded = [[1, [2, 9, 7]], [4, [1]], [6, [5]], [2, []]];
  const links = farLinks([1, 5, 6], /** @type {any} */ (loaded), (id) => rows.get(id) ?? null, 10, 20);
  assert.deepEqual(links, [
    { id: 1, other: 2, dir: "in", side: "up" },
    { id: 1, other: 9, dir: "in", side: "off" },
    { id: 1, other: 7, dir: "in", side: "off" },
    { id: 1, other: 4, dir: "out", side: "down" },
  ]);
});

test("split tasks: segments, the part under a day, and drags that keep the pauses (ADR-0071)", () => {
  const d = (/** @type {string} */ s) => /** @type {number} */ (dayOf(s, "date"));
  const fields = { start: "2027-01-04", due: "2027-01-12", pauses: [{ from: "2027-01-06", to: "2027-01-07" }, { from: "2027-01-20", to: "2027-01-21" }] };
  const bar = /** @type {any} */ (barOf(fields, gm));
  // The pause outside the dates is not drawn.
  assert.deepEqual(bar.segments, [
    { from: d("2027-01-04"), to: d("2027-01-06") },
    { from: d("2027-01-08"), to: d("2027-01-13") },
  ]);
  assert.deepEqual(pausesOf(bar), [{ from: "2027-01-06", to: "2027-01-07" }]);
  assert.deepEqual(partAt(bar, d("2027-01-05")), { segment: 0 });
  assert.deepEqual(partAt(bar, d("2027-01-07")), { pause: 0 });
  assert.deepEqual(partAt(bar, d("2027-01-12")), { segment: 1 });
  assert.equal(partAt(bar, d("2027-01-13")), null);
  assert.equal(barOf({ start: "2027-01-04", due: "2027-01-12" }, gm)?.segments, undefined);
  // A move takes the pauses along; a resize keeps them on their days, without the ones no longer inside.
  assert.deepEqual(dragDates(bar, gm, "move", 2), { start: "2027-01-06", end: "2027-01-14", pauses: [{ from: "2027-01-08", to: "2027-01-09" }] });
  assert.deepEqual(dragDates(bar, gm, "end", -1), { end: "2027-01-11", pauses: [{ from: "2027-01-06", to: "2027-01-07" }] });
  assert.deepEqual(dragDates(bar, gm, "start", 3), { start: "2027-01-07", pauses: null });
  assert.deepEqual(splitDatesOf(fields, gm), { start: "2027-01-04", end: "2027-01-12", pauses: [{ from: "2027-01-06", to: "2027-01-07" }] });
  assert.equal(splitDatesOf({ start: "2027-01-04" }, gm), null);
  // Without a date-ranges field of date tasks, there are no splits.
  assert.equal(ganttModelOf(schema, { ...model, pauses: "name" }, "task")?.pauses, null);
});

test("a task drawn on a row: the days dragged, the row's link and group fields (ADR-0071)", () => {
  const d = (/** @type {string} */ s) => /** @type {number} */ (dayOf(s, "date"));
  const row = { name: "anim", entity: { type: "shot", id: 4 }, step: { type: "step", id: 2 }, status: "ip", start: "2027-01-01", due: "2027-01-02" };
  const withLink = { ...gm, link: f("entity", "entity"), step: f("step", "entity") };
  // Grouped by status: the link only, never the status of the task in the row.
  assert.deepEqual(drawnTaskFields(withLink, d("2027-01-04"), d("2027-01-07"), row, ["status"]), { entity: { type: "shot", id: 4 }, start: "2027-01-04", due: "2027-01-06" });
  // Grouped by link (or step): the row stands for that step of that shot.
  assert.deepEqual(drawnTaskFields(withLink, d("2027-01-04"), d("2027-01-05"), row, ["entity"]), { entity: { type: "shot", id: 4 }, step: { type: "step", id: 2 }, start: "2027-01-04", due: "2027-01-04" });
  assert.deepEqual(drawnTaskFields(gm, d("2027-01-04"), d("2027-01-05"), null, []), { start: "2027-01-04", due: "2027-01-04" });
});

test("a drag on a selected bar moves every selected bar by the same days; a marquee picks the bars it touches (ADR-0071)", () => {
  const a = /** @type {any} */ (barOf({ start: "2027-01-04", due: "2027-01-05" }, gm));
  const b = /** @type {any} */ (barOf({ start: "2027-01-06", due: "2027-01-06", pauses: null }, gm));
  const moved = groupDrag([{ id: 1, bar: a }, { id: 2, bar: b }], gm, "move", 2);
  assert.deepEqual(moved, [
    { id: 1, dates: { start: "2027-01-06", end: "2027-01-07" } },
    { id: 2, dates: { start: "2027-01-08", end: "2027-01-08" } },
  ]);
  // A resize that one bar cannot take (a one-day task's end before its start) leaves that bar out.
  assert.deepEqual(groupDrag([{ id: 1, bar: a }, { id: 2, bar: b }], gm, "end", -1).map((m) => m.id), [1]);
  assert.deepEqual(groupDrag([{ id: 1, bar: a }], gm, "move", 0), []);
  const rows = [{ id: 1, bar: a }, null, { id: 2, bar: b }, { id: 3, bar: null }];
  const at = (/** @type {number} */ i) => rows[i] ?? null;
  const day = (/** @type {string} */ d) => /** @type {number} */ (dayOf(d, "date"));
  assert.deepEqual(marqueeHits(at, 0, 3, day("2027-01-05"), day("2027-01-07")), [1, 2]);
  assert.deepEqual(marqueeHits(at, 3, 0, day("2027-01-07"), day("2027-01-06")), [2], "either direction; the day after a's end is not a's");
  assert.deepEqual(marqueeHits(at, 2, 3, day("2027-01-01"), day("2027-01-03")), []);
});

test("working days (ADR-0071): a drag snaps to working days and a moved bar keeps its working days", () => {
  const day = (/** @type {string} */ d) => /** @type {number} */ (dayOf(d, "date"));
  // Thu 2027-01-07 – Fri 01-08.
  const bar = /** @type {any} */ (barOf({ start: "2027-01-07", due: "2027-01-08" }, gm));
  assert.equal(workdaysOn(gm, true), true);
  assert.equal(workdaysOn(gm, false), false);
  assert.equal(workdaysOn({ ...gm, end: f("due", "datetime") }, true), false, "date-times move as they are");
  // The pointer two days on (Saturday under the start) passes one working day; one day on, one too.
  assert.equal(workdayDrag(bar, "move", 2), 1);
  assert.equal(workdayDrag(bar, "move", 4.4), 2);
  // The end dragged from Friday to Sunday passes none.
  assert.equal(workdayDrag(bar, "end", 2), 0);
  assert.equal(workdayDrag(bar, "end", 3), 1);
  // The start dragged from Thursday back to Sunday passes Wed, Tue and Mon.
  assert.equal(workdayDrag(bar, "start", -4), -3);
  // Moved by one working day: Fri – Mon.
  assert.deepEqual(dragDates(bar, gm, "move", 1, true), { start: "2027-01-08", end: "2027-01-11" });
  assert.deepEqual(dragDates(bar, gm, "move", 1), { start: "2027-01-08", end: "2027-01-09" }, "calendar days without the flag");
  assert.deepEqual(dragDates(bar, gm, "end", 1, true), { end: "2027-01-11" });
  assert.deepEqual(dragDates(bar, gm, "start", 5, true), { start: "2027-01-08" }, "never past the end");
  assert.deepEqual(dragDates(bar, gm, "end", -5, true), { end: "2027-01-07" });
  assert.equal(dragDates(bar, gm, "move", 0, true), null);
  // One date only: that date moves.
  assert.deepEqual(dragDates(/** @type {any} */ (barOf({ start: "2027-01-08" }, gm)), gm, "move", 1, true), { start: "2027-01-11" });
  assert.deepEqual(dragDates(/** @type {any} */ (barOf({ due: "2027-01-11" }, gm)), gm, "move", -1, true), { end: "2027-01-08" });
  // A split bar moves segment by segment: Mon–Tue, pause Wed, Thu–Fri; by 2: Wed–Thu, pause Fri–Sun, Mon–Tue.
  const split = /** @type {any} */ (barOf({ start: "2027-01-04", due: "2027-01-08", pauses: [{ from: "2027-01-06", to: "2027-01-06" }] }, gm));
  assert.deepEqual(dragDates(split, gm, "move", 2, true), { start: "2027-01-06", end: "2027-01-12", pauses: [{ from: "2027-01-08", to: "2027-01-10" }] });
  // A group moves each bar by the same working days from its own dates.
  const mon = /** @type {any} */ (barOf({ start: "2027-01-11", due: "2027-01-11" }, gm));
  assert.deepEqual(groupDrag([{ id: 1, bar }, { id: 2, bar: mon }], gm, "move", -1, true), [
    { id: 1, dates: { start: "2027-01-06", end: "2027-01-07" } },
    { id: 2, dates: { start: "2027-01-08", end: "2027-01-08" } },
  ]);
  assert.equal(day("2027-01-11") - day("2027-01-08"), 3);
});

test("the model: assignees from the workload model, when the field is there", () => {
  const people = { ...task, fields: [...task.fields, f("assignees", "multi_entity")] };
  const s = /** @type {any} */ ({ entityTypes: [people] });
  assert.equal(ganttModelOf(s, model, "task", "assignees")?.assignees?.key, "assignees");
  assert.equal(ganttModelOf(s, model, "task")?.assignees, null);
  // A field the reader may not see is not in their schema.
  assert.equal(ganttModelOf(schema, model, "task", "assignees")?.assignees, null);
});

test("tooltip: dates, working days, status, assignees", () => {
  // Monday 2026-12-07 to Monday 2026-12-14: six working days.
  const bar = /** @type {any} */ (barOf({ start: "2026-12-07", due: "2026-12-14" }, gm));
  const tip = ganttTip({ name: "Anim", bar, status: "In progress", assignees: ["Ann", "Bob"] });
  assert.equal(tip.workdays, 6);
  assert.equal(tip.name, "Anim");
  assert.equal(tip.status, "In progress");
  assert.deepEqual(tip.assignees, ["Ann", "Bob"]);
  assert.deepEqual(tip.segments, []);
  assert.equal(tip.part, null);
  assert.equal(tip.early, false);
  // One date: no duration.
  const one = ganttTip({ name: "x", bar: /** @type {any} */ (barOf({ start: "2026-12-07" }, gm)) });
  assert.equal(one.workdays, null);
  assert.equal(one.end, false);
  // A start after the end: no duration.
  assert.equal(ganttTip({ name: "x", bar: /** @type {any} */ (barOf({ start: "2026-12-09", due: "2026-12-07" }, gm)) }).workdays, null);
  // Date-time tasks: no working days (their days are UTC days, not the reader's).
  assert.equal(ganttTip({ name: "x", bar, wholeDays: false }).workdays, null);
  // A weekend task has no working days.
  assert.equal(ganttTip({ name: "x", bar: /** @type {any} */ (barOf({ start: "2026-12-12", due: "2026-12-13" }, gm)) }).workdays, 0);
});

test("tooltip: a split task shows the part under the pointer and the total", () => {
  // Mon 7 to Fri 18, paused Thu 10 to Tue 15: parts Mon 7–Wed 9 (3) and Wed 16–Fri 18 (3).
  const bar = /** @type {any} */ (barOf({ start: "2026-12-07", due: "2026-12-18", pauses: [{ from: "2026-12-10", to: "2026-12-15" }] }, gm));
  const d = (/** @type {string} */ s) => /** @type {number} */ (dayOf(s, "date"));
  const tip = ganttTip({ name: "x", bar, day: d("2026-12-17") + 0.4 });
  assert.equal(tip.workdays, 6);
  assert.deepEqual(tip.segments.map((s) => s.workdays), [3, 3]);
  assert.deepEqual(tip.part, { segment: 1, from: d("2026-12-16"), to: d("2026-12-19"), workdays: 3 });
  const pause = ganttTip({ name: "x", bar, day: d("2026-12-11") });
  assert.deepEqual(pause.part, { pause: 0, from: d("2026-12-10"), to: d("2026-12-16"), workdays: 4 });
  // On keyboard focus there is no pointer: the total only.
  assert.equal(ganttTip({ name: "x", bar }).part, null);
});

test("tooltip: the tasks it waits for, marked when it starts before they end", () => {
  const bar = /** @type {any} */ (barOf({ start: "2026-12-08", due: "2026-12-09" }, gm));
  const up = /** @type {any} */ (barOf({ start: "2026-12-07", due: "2026-12-08" }, gm));
  const done = /** @type {any} */ (barOf({ start: "2026-12-01", due: "2026-12-02" }, gm));
  const tip = ganttTip({ name: "x", bar, upstream: [{ name: "Layout", bar: up }, { name: "Model", bar: done }, { name: "#9", bar: null }] });
  const plain = { kind: "fs", lag: 0 };
  assert.deepEqual(tip.waitsFor, [{ name: "Layout", ...plain, early: true }, { name: "Model", ...plain, early: false }, { name: "#9", ...plain, early: false }]);
  assert.equal(tip.early, true);
  // A start-to-start link (ADR-0075) holds although the task starts before Layout ends.
  const ss = ganttTip({ name: "x", bar, upstream: [{ name: "Layout", bar: up, kind: "ss", lag: 1 }] });
  assert.deepEqual(ss.waitsFor, [{ name: "Layout", kind: "ss", lag: 1, early: false }]);
});

test("studio holidays: drags skip them like weekends; the tooltip leaves them out and names the one under the pointer", () => {
  // Wednesday 2027-01-06 off.
  const holidays = holidaySet([{ date: "2027-01-06", name: "Studio day" }]);
  const hm = /** @type {any} */ (ganttModelOf(schema, model, "task", null, holidays));
  assert.equal(hm.holidays, holidays);
  const bar = /** @type {any} */ (barOf({ start: "2027-01-04", due: "2027-01-05" }, hm));
  // A pointer over the holiday moves the start nothing yet: Monday → Wednesday passes one working day (Tuesday).
  assert.equal(workdayDrag(bar, "move", 2, holidays), 1);
  assert.equal(workdayDrag(bar, "move", 2), 2);
  // One working day later: Tuesday and Thursday, keeping two working days.
  assert.deepEqual(dragDates(bar, hm, "move", 1, true), { start: "2027-01-05", end: "2027-01-07" });
  assert.deepEqual(dragDates(bar, gm, "move", 1, true), { start: "2027-01-05", end: "2027-01-06" });
  assert.deepEqual(dragDates(bar, hm, "end", 1, true), { end: "2027-01-07" });
  const week = /** @type {any} */ (barOf({ start: "2027-01-04", due: "2027-01-08" }, hm));
  const tip = ganttTip({ name: "Comp", bar: week, day: /** @type {number} */ (dayOf("2027-01-06", "date")) + 0.5, holidays });
  assert.equal(tip.workdays, 4);
  assert.equal(tip.holiday, "Studio day");
  assert.equal(ganttTip({ name: "Comp", bar: week, day: /** @type {number} */ (dayOf("2027-01-07", "date")), holidays }).holiday, null);
  assert.equal(ganttTip({ name: "Comp", bar: week }).workdays, 5);
});

test("tooltip on touch: a short touch or pen tap shows it; a mouse, a long press or a menu does not", () => {
  assert.equal(tapShowsTip({ pointerType: "touch", held: 120, moved: 0, menu: false }), true);
  assert.equal(tapShowsTip({ pointerType: "pen", held: 120, moved: 0, menu: false }), true);
  assert.equal(tapShowsTip({ pointerType: "mouse", held: 120, moved: 0, menu: false }), false);
  assert.equal(tapShowsTip({ pointerType: "", held: 120, moved: 0, menu: false }), false);
  assert.equal(tapShowsTip({ pointerType: "touch", held: TAP_HOLD, moved: 0, menu: false }), false);
  assert.equal(tapShowsTip({ pointerType: "touch", held: 120, moved: 0, menu: true }), false);
  // A swipe over a bar (down, which a bar cannot scroll) is not a tap.
  assert.equal(tapShowsTip({ pointerType: "touch", held: 120, moved: TAP_MOVE, menu: false }), false);
  assert.equal(tapShowsTip({ pointerType: "touch", held: 120, moved: 3, menu: false }), true);
});

test("tooltip place: inside the viewport, next to the mouse, under the focused bar, centred on a tap", () => {
  const viewport = { w: 800, h: 600 };
  const size = { w: 200, h: 100 };
  const bar = { left: 300, top: 200, bottom: 220 };
  const point = { x: 400, y: 210 };
  assert.deepEqual(tipPlace({ by: "mouse", size, point, bar, paneLeft: 0, viewport }), { x: 412, y: 230 });
  assert.deepEqual(tipPlace({ by: "focus", size, point, bar, paneLeft: 0, viewport }), { x: 300, y: 226 });
  // A bar starting left of the pane: the tooltip starts at the pane.
  assert.deepEqual(tipPlace({ by: "focus", size, point, bar: { ...bar, left: -50 }, paneLeft: 20, viewport }), { x: 20, y: 226 });
  assert.deepEqual(tipPlace({ by: "touch", size, point, bar, paneLeft: 0, viewport }), { x: 300, y: 226 });
  // No room under the bar: above it.
  assert.deepEqual(tipPlace({ by: "touch", size, point: { x: 400, y: 560 }, bar: { left: 0, top: 550, bottom: 570 }, paneLeft: 0, viewport }), { x: 300, y: 444 });
  // At the screen's edge: kept inside.
  assert.deepEqual(tipPlace({ by: "touch", size, point: { x: 790, y: 210 }, bar, paneLeft: 0, viewport }), { x: 596, y: 226 });
  assert.deepEqual(tipPlace({ by: "touch", size, point: { x: 10, y: 210 }, bar, paneLeft: 0, viewport }), { x: 4, y: 226 });
});

test("links with kind and lag (ADR-0075): read from the terms field, checked by the shared rules, drawn side to side", () => {
  const t2 = { key: "task", fields: [...task.fields, f("terms", "link_terms")] };
  const g2 = /** @type {any} */ (ganttModelOf(/** @type {any} */ ({ entityTypes: [t2] }), { ...model, dependencyTerms: "terms" }, "task"));
  assert.equal(g2.terms.key, "terms");
  assert.equal(gm.terms, null, "no terms field in the model");
  assert.equal(/** @type {any} */ (ganttModelOf(/** @type {any} */ ({ entityTypes: [t2] }), { ...model, dependencies: null, dependencyTerms: "terms" }, "task")).terms, null, "no terms without dependencies");
  const fields = { upstream_tasks: [{ type: "task", id: 1 }, { type: "task", id: 2 }], terms: [{ id: 2, kind: "ss", lag: 2 }, { id: 9, kind: "ff", lag: 0 }] };
  assert.deepEqual(linksOf(fields, g2), [{ id: 1, kind: "fs", lag: 0 }, { id: 2, kind: "ss", lag: 2 }], "a term of a link that is gone is ignored");
  // P Monday 2027-04-05 to Friday 9; T Wednesday 7 to Thursday 8.
  const p = /** @type {any} */ (barOf({ start: "2027-04-05", due: "2027-04-09" }, gm));
  const tb = /** @type {any} */ (barOf({ start: "2027-04-07", due: "2027-04-08" }, gm));
  assert.equal(linkLate(tb, p, { kind: "fs", lag: 0 }, true), true);
  assert.equal(linkLate(tb, p, { kind: "ss", lag: 2 }, true), false);
  assert.equal(linkLate(tb, p, { kind: "ss", lag: 3 }, true), true);
  assert.equal(linkLate(tb, p, { kind: "ff", lag: 0 }, true), true);
  assert.equal(linkLate(tb, p, { kind: "sf", lag: 0 }, true), false);
  // Holidays count: with Thursday 8 off, two working days after Monday is Friday.
  assert.equal(linkLate(tb, p, { kind: "ss", lag: 2 }, true, holidaySet([{ date: "2027-04-07", name: "Off" }])), true);
  const from = { x0: 0, x1: 50, y: 10 };
  const to = { x0: 80, x1: 120, y: 30 };
  assert.equal(linkPath("fs", from, to), "M50,10 H62 V30 H80");
  assert.equal(linkPath("ss", from, to), "M0,10 H-10 V30 H80");
  assert.equal(linkPath("ff", from, to), "M50,10 H130 V30 H120");
  assert.equal(linkPath("sf", { x0: 200, x1: 250, y: 10 }, to), "M200,10 H188 V30 H120");
});

test("milestones (ADR-0075): a diamond on the end's day, moved whole, flagged links to and from it", () => {
  const box = f("milestone", "checkbox");
  const mschema = /** @type {any} */ ({ entityTypes: [{ ...task, fields: [...task.fields, box] }] });
  const mgm = /** @type {any} */ (ganttModelOf(mschema, { ...model, milestone: "milestone" }, "task"));
  assert.equal(mgm.milestone.key, "milestone");
  // Not with start and end of different types, nor a field that is not a checkbox.
  const mixed = /** @type {any} */ ({ entityTypes: [{ ...task, fields: [f("start", "date"), f("due", "datetime"), box] }] });
  assert.equal(/** @type {any} */ (ganttModelOf(mixed, { ...model, milestone: "milestone" }, "task")).milestone, null);
  assert.equal(/** @type {any} */ (ganttModelOf(mschema, { ...model, milestone: "name" }, "task")).milestone, null);

  const d = /** @type {number} */ (dayOf("2027-01-08", "date"));
  // Its end whatever the start says; its start when it has no end.
  assert.deepEqual(barOf({ start: "2027-01-04", due: "2027-01-08", milestone: true }, mgm), { from: d, to: d + 1, start: true, end: true, milestone: true });
  assert.deepEqual(barOf({ start: "2027-01-08", milestone: true }, mgm), { from: d, to: d + 1, start: true, end: true, milestone: true });
  assert.equal(barOf({ milestone: true }, mgm), null);
  assert.equal(isMilestone({ milestone: true }, gm), false, "no box in the model: a task");
  const m = /** @type {any} */ (barOf({ due: "2027-01-08", milestone: true }, mgm));
  // Any drag moves both dates; in working days it lands on one (Friday 8 + 1 working day = Monday 11).
  assert.deepEqual(dragDates(m, mgm, "end", 2), { start: "2027-01-10", end: "2027-01-10" });
  assert.deepEqual(dragDates(m, mgm, "move", 1, true), { start: "2027-01-11", end: "2027-01-11" });
  // Drawn as a diamond around its day's middle.
  assert.deepEqual(barEdges(m, (x) => (x - d) * 10, 14), { x0: -2, x1: 12 });
  assert.deepEqual(barEdges(/** @type {any} */ ({ from: d, to: d + 2 }), (x) => (x - d) * 10, 14), { x0: 0, x1: 20 });
  // The tooltip has no working days for it.
  assert.equal(ganttTip({ name: "M", bar: m }).workdays, null);
  assert.equal(ganttTip({ name: "M", bar: m }).milestone, true);

  // A task ending Monday 11 misses the milestone on Friday 8 that waits for it; one ending Thursday 7 does not.
  const late = /** @type {any} */ (barOf({ start: "2027-01-05", due: "2027-01-11" }, mgm));
  const onTime = /** @type {any} */ (barOf({ start: "2027-01-05", due: "2027-01-07" }, mgm));
  const waitingM = { id: 9, bar: m, milestone: true, kind: /** @type {const} */ ("fs"), lag: 0 };
  assert.deepEqual(missedMilestones(late, [], [waitingM], true), [{ id: 9, side: "awaited" }]);
  assert.deepEqual(missedMilestones(onTime, [], [waitingM], true), []);
  // A finish-to-finish link: ending by the milestone is enough.
  assert.deepEqual(missedMilestones(/** @type {any} */ (barOf({ start: "2027-01-05", due: "2027-01-08" }, mgm)), [], [{ ...waitingM, kind: "ff" }], true), [{ id: 9, side: "awaited" }].slice(1));
  // A task that waits for the milestone and starts on its day breaks the link; the next day holds.
  assert.deepEqual(missedMilestones(/** @type {any} */ (barOf({ start: "2027-01-08", due: "2027-01-09" }, mgm)), [waitingM], [], true), [{ id: 9, side: "waits" }]);
  assert.deepEqual(missedMilestones(/** @type {any} */ (barOf({ start: "2027-01-09", due: "2027-01-10" }, mgm)), [waitingM], [], true), []);
  // A link between plain tasks is no milestone's; a milestone misses nothing itself.
  assert.deepEqual(missedMilestones(late, [], [{ ...waitingM, milestone: false }], true), []);
  assert.deepEqual(missedMilestones(m, [], [{ ...waitingM, bar: late }], true), []);
});

test("a group's summary (ADR-0075): its tasks' span, milestones as points, tasks without dates counted apart", () => {
  const d = (/** @type {string} */ s) => /** @type {number} */ (dayOf(s, "date"));
  const box = f("milestone", "checkbox");
  const mgm = /** @type {any} */ (ganttModelOf({ entityTypes: [{ ...task, fields: [...task.fields, box] }] }, { ...model, milestone: "milestone" }, "task"));
  const bars = [
    barOf({ start: "2027-01-04", due: "2027-01-05" }, mgm),
    barOf({ start: "2027-01-11" }, mgm),
    barOf({ due: "2027-01-15", milestone: true }, mgm),
    barOf({}, mgm),
  ];
  assert.deepEqual(summaryOf(bars), { from: d("2027-01-04"), to: d("2027-01-16"), milestones: [d("2027-01-15") + 0.5], dated: 3, undated: 1 });
  assert.equal(summaryOf([null, null]), null);
  assert.equal(summaryOf([]), null);
  // On date-times a milestone is an instant: a group of one milestone has no length, and its point is the instant.
  const dt = { ...task, fields: [f("start", "datetime"), f("due", "datetime"), box] };
  const tgm = /** @type {any} */ (ganttModelOf({ entityTypes: [dt] }, { type: "task", start: "start", end: "due", milestone: "milestone" }, "task"));
  const at = /** @type {number} */ (dayOf("2027-01-15T12:00:00Z", "datetime"));
  assert.deepEqual(summaryOf([barOf({ due: "2027-01-15T12:00:00Z", milestone: true }, tgm)]), { from: at, to: at, milestones: [at], dated: 1, undated: 0 });
  // The drag counts working days from the summary's start, as a bar there would; one with no length still has a day.
  assert.deepEqual(summaryBar({ from: 10, to: 20, milestones: [], dated: 2, undated: 0 }), { from: 10, to: 20, start: true, end: true });
  assert.deepEqual(summaryBar({ from: at, to: at, milestones: [at], dated: 1, undated: 0 }), { from: at, to: at + 1, start: true, end: true });
  // A summary drag moves every dated task the same days, a milestone whole (both dates to its new day).
  const moved = groupDrag(bars.flatMap((bar, i) => (bar ? [{ id: i + 1, bar }] : [])), mgm, "move", 3, true);
  assert.deepEqual(moved, [
    { id: 1, dates: { start: "2027-01-07", end: "2027-01-08" } },
    { id: 2, dates: { start: "2027-01-14" } },
    { id: 3, dates: { start: "2027-01-20", end: "2027-01-20" } },
  ]);
});
