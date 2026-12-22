// The Gantt panel of the tasks page (plan B4, ADR-0059), the pure part: which fields are the bar's dates and the
// dependencies (from `tasks.model`, rule 1), dates as day positions and back, bars, the change a drag makes, and the
// warnings for tasks that start before what they wait for ends.
//
// Positions are in days since 1970-01-01 (UTC). A date field's value is a whole day; the end date is the bar's last
// day, so the bar ends at the next day's start. A date-time is exact.

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ type: EntityType, start: Field, end: Field, dependencies: Field | null, name: Field | null, status: Field | null,
 *   pauses: Field | null, link: Field | null, step: Field | null, assignees: Field | null, terms: Field | null,
 *   milestone: Field | null, holidays: import("/shared/calendar.ts").HolidaySet }} GanttModel `terms`: the kind and lag
 *   of each dependency (ADR-0075), only with the dependencies; `milestone`: the checkbox that makes a task a milestone
 *   (ADR-0075), only with start and end of one type; `link`: the record a task belongs to (a shot);
 *   `pauses`: the split task's pauses (ADR-0071), only with date start and end; `assignees`: the people a task is
 *   assigned to, from the workload model (ADR-0064), shown in the bar's tooltip; `holidays`: the studio's holidays,
 *   which working days skip (ADR-0071 amendment "holidays")
 * @typedef {{ from: number, to: number }} Span days, `to` excluded
 * @typedef {{ from: number, to: number, start: boolean, end: boolean, inverted?: boolean, segments?: Span[], milestone?: boolean }} Bar
 *   `from`/`to` in days; `start`/`end`: whether that date is set (a bar with one date is one day long); `inverted`: the
 *   start is after the end (drawn between them, not dragged); `segments`: the work of a split task, when it has pauses;
 *   `milestone`: a milestone (ADR-0075), its one date on both sides: its day on dates, its instant (`from` = `to`) on
 *   date-times
 * @typedef {"move" | "start" | "end"} DragMode
 * @typedef {{ start?: string, end?: string, pauses?: import("/shared/schedule.ts").DayRange[] | null }} ScheduleDates
 */

import { addWorkdays, holidayName, NO_HOLIDAYS, workdayDiff, workdaysBetween } from "/shared/calendar.ts";
import { dayNumber, fitPauses, linkHolds, PLAIN_TERM, segmentsOf, shiftWorkdays, termsById } from "/shared/schedule.ts";

const DAY = 86_400_000;

/**
 * The task model as the Gantt needs it, on the task type's page; null elsewhere, or without start and end fields.
 * @param {Schema} schema
 * @param {import("./ui-settings.js").TasksModel | null} model
 * @param {string} typeKey
 * @param {string | null} [assignees] the workload model's assignee field (`tasks.assignees`), when the reader gets it
 * @param {import("/shared/calendar.ts").HolidaySet} [holidays] the studio's holidays (`holidaysOf` in ui-settings.js)
 * @returns {GanttModel | null}
 */
export function ganttModelOf(schema, model, typeKey, assignees = null, holidays = NO_HOLIDAYS) {
  if (!model || model.type !== typeKey || !model.start || !model.end) return null;
  const type = schema.entityTypes.find((t) => t.key === typeKey && t.enabled !== false);
  const field = (/** @type {string | null} */ key) => (key ? (type?.fields.find((f) => f.key === key && f.enabled !== false) ?? null) : null);
  const start = field(model.start);
  const end = field(model.end);
  const dated = (/** @type {Field | null} */ f) => f !== null && (f.type === "date" || f.type === "datetime");
  if (!type || !dated(start) || !dated(end)) return null;
  const pauses = field(model.pauses ?? null);
  const split = pauses?.type === "date_ranges" && start?.type === "date" && end?.type === "date";
  const dependencies = field(model.dependencies);
  const terms = dependencies ? field(model.dependencyTerms ?? null) : null;
  // A milestone has one date on both sides, so start and end are of one type (the server aligns them so too).
  const milestone = field(model.milestone ?? null);
  return {
    type,
    start: /** @type {Field} */ (start),
    end: /** @type {Field} */ (end),
    dependencies,
    terms: terms?.type === "link_terms" ? terms : null,
    name: field(model.name),
    status: field(model.status),
    pauses: split ? pauses : null,
    link: field(model.link),
    step: field(model.step),
    assignees: field(assignees),
    milestone: milestone?.type === "checkbox" && start?.type === end?.type ? milestone : null,
    holidays,
  };
}

/**
 * A date or date-time value as a day position; null for no value or one that cannot be read.
 * @param {unknown} value
 * @param {string} fieldType
 * @returns {number | null}
 */
export function dayOf(value, fieldType) {
  if (typeof value !== "string" || !value) return null;
  if (fieldType === "date") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY : null;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms / DAY;
}

/**
 * A day position as a value of the field's type: a date is the day it falls in, a date-time the exact instant.
 * @param {number} day
 * @param {string} fieldType
 */
export function valueOf(day, fieldType) {
  const d = new Date(Math.round(day * DAY));
  return fieldType === "date" ? d.toISOString().slice(0, 10) : d.toISOString();
}

/**
 * A task's bar, or null when it has neither date.
 * @param {Record<string, unknown>} fields
 * @param {GanttModel} gm
 * @returns {Bar | null}
 */
export function barOf(fields, gm) {
  const s = dayOf(fields[gm.start.key], gm.start.type);
  const e0 = dayOf(fields[gm.end.key], gm.end.type);
  // A milestone (ADR-0075): its end, else its start, whatever the other date says.
  if (isMilestone(fields, gm)) {
    const d = e0 ?? s;
    if (d === null) return null;
    return gm.end.type === "date" ? { from: d, to: d + 1, start: true, end: true, milestone: true } : { from: d, to: d, start: true, end: true, milestone: true };
  }
  // A date end is the last day: the bar reaches the end of it.
  const e = e0 === null ? null : gm.end.type === "date" ? e0 + 1 : e0;
  if (s === null && e === null) return null;
  if (s !== null && e !== null) {
    const startEnd = s + (gm.start.type === "date" ? 1 : 0);
    const bar = { from: Math.min(s, e), to: Math.max(e, startEnd), start: true, end: true, ...(startEnd > e ? { inverted: true } : {}) };
    const pauses = gm.pauses ? fitPauses(fields[gm.start.key], fields[gm.end.key], fields[gm.pauses.key]) : null;
    if (!pauses) return bar;
    const segments = segmentsOf(/** @type {string} */ (fields[gm.start.key]), /** @type {string} */ (fields[gm.end.key]), pauses).map((r) => ({ from: /** @type {number} */ (dayNumber(r.from)), to: /** @type {number} */ (dayNumber(r.to)) + 1 }));
    return { ...bar, segments };
  }
  if (s !== null) return { from: s, to: s + 1, start: true, end: false };
  return { from: /** @type {number} */ (e) - 1, to: /** @type {number} */ (e), start: false, end: true };
}

/**
 * Whether a task is a milestone (ADR-0075): its box is checked.
 * @param {Record<string, unknown>} fields
 * @param {GanttModel} gm
 */
export function isMilestone(fields, gm) {
  return gm.milestone !== null && gm.milestone !== undefined && fields[gm.milestone.key] === true;
}

/**
 * Whether the Gantt counts working days (ADR-0071): the page's toggle is on and both dates are date fields (a working
 * day is a whole day; date-times move as they are).
 * @param {GanttModel} gm
 * @param {boolean} on
 */
export function workdaysOn(gm, on) {
  return on && gm.start.type === "date" && gm.end.type === "date";
}

/**
 * The working days a pointer drag of `days` calendar days gives a bar, counted from the edge dragged (the start for a
 * move): the edge snaps from working day to working day, and a weekend or holiday under the pointer moves nothing yet.
 * @param {Bar} bar
 * @param {DragMode} mode
 * @param {number} days
 * @param {import("/shared/calendar.ts").HolidaySet} [holidays]
 */
export function workdayDrag(bar, mode, days, holidays = NO_HOLIDAYS) {
  const from = mode === "end" ? bar.to - 1 : bar.from;
  return workdayDiff(from, from + Math.round(days), holidays);
}

/**
 * The dates a drag gives: the bar moved, or one of its ends moved, by a number of days (whole days when either field
 * is a date). Only dates the task has, or the one end dragged, are written; an end never passes the other.
 * @param {Bar} bar
 * @param {GanttModel} gm
 * @param {DragMode} mode
 * @param {number} days
 * @param {boolean} [workdays] `days` counts working days (see `workdaysOn`): each date lands on a working day, and a
 *   moved task keeps its working days, segment by segment when it is split (the shared `shiftWorkdays`)
 * A split task's pauses move with it, and stay on their days on a resize (the ones no longer inside dropped).
 * @returns {ScheduleDates | null} null when nothing changes
 */
export function dragDates(bar, gm, mode, days, workdays = false) {
  const whole = gm.start.type === "date" || gm.end.type === "date";
  const by = whole ? Math.round(days) : days;
  // A start after the end is fixed in the table first: a drag would write dates nobody chose.
  if (by === 0 || bar.inverted) return null;
  // A milestone moves whatever the mode: both dates to its new day (in working days, landing on one).
  if (bar.milestone) {
    const d = workdays && workdaysOn(gm, true) ? addWorkdays(bar.from, by, gm.holidays ?? NO_HOLIDAYS) : bar.from + by;
    return d === bar.from ? null : { start: valueOf(d, gm.start.type), end: valueOf(d, gm.end.type) };
  }
  if (workdays && workdaysOn(gm, true)) return workdayDates(bar, mode, by, gm.holidays ?? NO_HOLIDAYS);
  const endValue = (/** @type {number} */ to) => valueOf(gm.end.type === "date" ? to - 1 : to, gm.end.type);
  /** @type {ScheduleDates} */
  const out = {};
  if (mode === "move") {
    if (bar.start) out.start = valueOf(bar.from + by, gm.start.type);
    if (bar.end) out.end = endValue(bar.to + by);
    if (!bar.start && !bar.end) return null;
  } else if (mode === "start") {
    const from = Math.min(bar.from + by, bar.to - (whole ? 1 : 0));
    if (from === bar.from) return null;
    out.start = valueOf(from, gm.start.type);
  } else {
    const to = Math.max(bar.to + by, bar.from + (whole ? 1 : 0));
    if (to === bar.to) return null;
    out.end = endValue(to);
  }
  if (bar.segments) {
    const pauses = pausesOf(bar);
    const at = (/** @type {string} */ d) => valueOf(/** @type {number} */ (dayNumber(d)) + by, "date");
    if (mode === "move") out.pauses = pauses.map((p) => ({ from: at(p.from), to: at(p.to) }));
    else out.pauses = fitPauses(out.start ?? valueOf(bar.from, "date"), out.end ?? valueOf(bar.to - 1, "date"), pauses);
  }
  return out;
}

/**
 * `dragDates` in working days: the bar's dates as date values, moved or resized by `by` working days.
 * @param {Bar} bar
 * @param {DragMode} mode
 * @param {number} by
 * @param {import("/shared/calendar.ts").HolidaySet} holidays
 * @returns {ScheduleDates | null}
 */
function workdayDates(bar, mode, by, holidays) {
  const date = (/** @type {number} */ d) => valueOf(d, "date");
  /** @type {ScheduleDates} */
  const out = {};
  if (mode === "move") {
    if (bar.start && bar.end) {
      const next = shiftWorkdays({ start: date(bar.from), end: date(bar.to - 1), pauses: bar.segments ? pausesOf(bar) : null }, by, holidays);
      // Weekend work moves by whole weeks: a short drag leaves it where it is.
      if (next.start === date(bar.from) && next.end === date(bar.to - 1)) return null;
      out.start = next.start;
      out.end = next.end;
      if (bar.segments) out.pauses = next.pauses;
      return out;
    }
    if (bar.start) out.start = date(addWorkdays(bar.from, by, holidays));
    else if (bar.end) out.end = date(addWorkdays(bar.to - 1, by, holidays));
    else return null;
    return out;
  }
  if (mode === "start") {
    const from = Math.min(addWorkdays(bar.from, by, holidays), bar.to - 1);
    if (from === bar.from) return null;
    out.start = date(from);
  } else {
    const last = Math.max(addWorkdays(bar.to - 1, by, holidays), bar.from);
    if (last === bar.to - 1) return null;
    out.end = date(last);
  }
  if (bar.segments) out.pauses = fitPauses(out.start ?? date(bar.from), out.end ?? date(bar.to - 1), pausesOf(bar));
  return out;
}

/**
 * The pauses of a split bar: the days between its segments.
 * @param {Bar} bar
 * @returns {{ from: string, to: string }[]}
 */
export function pausesOf(bar) {
  const segs = bar.segments ?? [];
  return segs.slice(1).map((s, i) => ({ from: valueOf(/** @type {Span} */ (segs[i]).to, "date"), to: valueOf(s.from - 1, "date") }));
}

/**
 * Where a day falls on a bar: the index of the segment, or of the pause, that holds it.
 * @param {Bar} bar
 * @param {number} day
 * @returns {{ segment: number } | { pause: number } | null}
 */
export function partAt(bar, day) {
  if (day < bar.from || day >= bar.to) return null;
  const segs = bar.segments;
  if (!segs) return { segment: 0 };
  for (let i = 0; i < segs.length; i++) {
    const s = /** @type {Span} */ (segs[i]);
    if (day >= s.from && day < s.to) return { segment: i };
    if (day < s.from) return { pause: i - 1 };
  }
  return null;
}

/**
 * A task's dates and pauses as the shared split functions take them, or null when it cannot be split (no pause field,
 * a missing date, or a start after the end).
 * @param {Record<string, unknown>} fields
 * @param {GanttModel} gm
 * @returns {import("/shared/schedule.ts").SplitDates | null}
 */
export function splitDatesOf(fields, gm) {
  if (!gm.pauses) return null;
  const start = fields[gm.start.key];
  const end = fields[gm.end.key];
  if (typeof start !== "string" || typeof end !== "string" || dayNumber(start) === null || dayNumber(end) === null || start > end) return null;
  return { start, end, pauses: fitPauses(start, end, fields[gm.pauses.key]) };
}

/**
 * The tasks a task waits for, from its dependency field.
 * @param {Record<string, unknown>} fields
 * @param {GanttModel} gm
 * @returns {number[]}
 */
export function upstreamOf(fields, gm) {
  if (!gm.dependencies) return [];
  const v = fields[gm.dependencies.key];
  return Array.isArray(v) ? v.map((r) => Number(/** @type {{ id?: unknown }} */ (r)?.id)).filter((id) => Number.isInteger(id)) : [];
}

/**
 * @typedef {{ id: number, kind: import("/shared/schedule.ts").LinkKind, lag: number }} Link a dependency with its kind
 *   and lag (ADR-0075)
 */

/**
 * The tasks a task waits for, each with its kind and lag (finish-to-start with no lag without a term).
 * @param {Record<string, unknown>} fields
 * @param {GanttModel} gm
 * @returns {Link[]}
 */
export function linksOf(fields, gm) {
  const terms = gm.terms ? termsById(fields[gm.terms.key]) : null;
  return upstreamOf(fields, gm).map((id) => ({ id, ...(terms?.get(id) ?? PLAIN_TERM) }));
}

/**
 * A bar as the positions the shared link rules take: whole days (the end is the last day) when both dates are date
 * fields, otherwise instants.
 * @param {Bar} bar
 * @param {boolean} wholeDays
 * @returns {import("/shared/schedule.ts").Span}
 */
export function spanOfBar(bar, wholeDays) {
  return { start: bar.start ? bar.from : null, end: bar.end ? (wholeDays ? bar.to - 1 : bar.to) : null };
}

/**
 * Whether a link does not hold (ADR-0075): the waiting task's side it binds comes before the predecessor allows.
 * @param {Bar} bar the waiting task
 * @param {Bar} upstream the predecessor
 * @param {Omit<Link, "id">} link
 * @param {boolean} wholeDays
 * @param {import("/shared/calendar.ts").HolidaySet} [holidays]
 */
export function linkLate(bar, upstream, link, wholeDays, holidays = NO_HOLIDAYS) {
  if (bar.inverted || upstream.inverted) return startsTooEarly(bar, upstream);
  return !linkHolds(link.kind, link.lag, spanOfBar(upstream, wholeDays), spanOfBar(bar, wholeDays), wholeDays, holidays);
}

/**
 * The path of a link's arrow (ADR-0075): from the predecessor's side (its end for finish-to-*, its start for
 * start-to-*) to the waiting task's side, leaving and entering each bar horizontally on that side.
 * @param {import("/shared/schedule.ts").LinkKind} kind
 * @param {{ x0: number, x1: number, y: number }} from the predecessor's left and right edges and middle
 * @param {{ x0: number, x1: number, y: number }} to the waiting task's
 */
export function linkPath(kind, from, to) {
  const out = kind === "fs" || kind === "ff" ? 1 : -1;
  const into = kind === "fs" || kind === "ss" ? 1 : -1;
  const x1 = out > 0 ? from.x1 : from.x0;
  const x2 = into > 0 ? to.x0 : to.x1;
  if (out === into) {
    // Finish-to-start (as before) and its mirror, start-to-finish: one bend between the two when there is room.
    const bend = out > 0 ? Math.max(x1 + 6, Math.min(x2 - 6, x1 + 12)) : Math.min(x1 - 6, Math.max(x2 + 6, x1 - 12));
    return `M${x1},${from.y} H${bend} V${to.y} H${x2}`;
  }
  // Start-to-start runs out to the left of both, finish-to-finish to the right of both.
  const side = out < 0 ? Math.min(x1, x2) - 10 : Math.max(x1, x2) + 10;
  return `M${x1},${from.y} H${side} V${to.y} H${x2}`;
}

/**
 * Whether a task starts before a task it waits for ends.
 * @param {Bar} bar
 * @param {Bar} upstream
 */
export function startsTooEarly(bar, upstream) {
  return bar.from < upstream.to - 1e-9;
}

/**
 * The days the timeline shows: from some weeks before today to some months after, widened to the bars given (with
 * some room around them), so every task can be reached.
 * @param {number} today a day position
 * @param {Bar[]} [bars]
 */
export function defaultRange(today, bars = []) {
  let from = Math.floor(today) - 42;
  let to = from + 365;
  for (const b of bars) {
    from = Math.min(from, Math.floor(b.from) - 14);
    to = Math.max(to, Math.ceil(b.to) + 30);
  }
  return { from, to };
}

/** Today as a day position, in the viewer's time zone (a date field's day). @param {Date} [now] */
export function todayDay(now = new Date()) {
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / DAY;
}

/**
 * @typedef {{ id: number, other: number, dir: "in" | "out", side: "up" | "down" | "off" }} FarLink a dependency with one
 *   end drawn (`id`) and the other not: `in` the drawn task waits for `other`, `out` `other` waits for it; `side` where
 *   `other` is: in a row above or below the rows drawn, or nowhere to draw an arrow to (not on the page, or in a row
 *   drawn without a bar)
 */

/**
 * The dependencies that leave the rows drawn, so their arrows can run to the edge instead of vanishing.
 * @param {Iterable<number>} drawn the tasks with a bar in the rows drawn
 * @param {Iterable<[number, number[]]>} loaded every loaded task with the tasks it waits for
 * @param {(id: number) => number | null} rowOf a task's row on the page, or null when it has none
 * @param {number} first the first row drawn
 * @param {number} last the row after the last one drawn
 * @returns {FarLink[]}
 */
export function farLinks(drawn, loaded, rowOf, first, last) {
  const here = new Set(drawn);
  /** @param {number} other @returns {"up" | "down" | "off"} */
  const side = (other) => {
    const row = rowOf(other);
    return row === null || (row >= first && row < last) ? "off" : row < first ? "up" : "down";
  };
  /** @type {FarLink[]} */
  const out = [];
  // Each pair once: a dependency between two tasks drawn, or between two tasks not drawn, is not a far link.
  for (const [id, ups] of loaded) {
    for (const up of ups) {
      if (up === id) continue;
      const a = here.has(id);
      const b = here.has(up);
      if (a && !b) out.push({ id, other: up, dir: "in", side: side(up) });
      else if (b && !a) out.push({ id: up, other: id, dir: "out", side: side(id) });
    }
  }
  return out;
}

/**
 * The fields a task drawn on a row starts with (ADR-0071): the days dragged as its start and end, and what the row
 * implies from the task drawn in it: its link (the shot or asset), and its step when the page groups by step or link
 * (the row then stands for that step of that shot). Only fields the create form takes are kept by the dialog.
 * @param {GanttModel} gm
 * @param {number} from the first day dragged
 * @param {number} to the day after the last one
 * @param {Record<string, unknown> | null} row the fields of the task drawn in the row, or null
 * @param {string[]} groupKeys the fields the page groups by
 * @returns {Record<string, unknown>}
 */
export function drawnTaskFields(gm, from, to, row, groupKeys) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (row) {
    const copy = gm.link ? [gm.link.key] : [];
    if (gm.step && groupKeys.some((k) => k === gm.step?.key || k === gm.link?.key)) copy.push(gm.step.key);
    for (const k of copy) if (row[k] !== undefined && row[k] !== null) out[k] = row[k];
  }
  out[gm.start.key] = valueOf(from, gm.start.type);
  out[gm.end.key] = valueOf(gm.end.type === "date" ? to - 1 : to, gm.end.type);
  return out;
}

/**
 * A drag of one selected bar applied to every selected bar (ADR-0071): each moves or resizes by the same days. Bars
 * the drag leaves as they are (an end that cannot pass its start, a task without dates) are left out.
 * @param {ReadonlyArray<{ id: number, bar: Bar }>} bars
 * @param {GanttModel} gm
 * @param {DragMode} mode
 * @param {number} days
 * @param {boolean} [workdays] `days` counts working days: each bar moves by as many from its own dates
 * @returns {{ id: number, dates: ScheduleDates }[]}
 */
export function groupDrag(bars, gm, mode, days, workdays = false) {
  /** @type {{ id: number, dates: ScheduleDates }[]} */
  const out = [];
  for (const { id, bar } of bars) {
    const dates = dragDates(bar, gm, mode, days, workdays);
    if (dates) out.push({ id, dates });
  }
  return out;
}

/**
 * @typedef {{ from: number, to: number, milestones: number[], dated: number, undated: number }} Summary
 *   `from`/`to`: the group's span in days (`to` excluded); `milestones`: the days of its milestones' points, sorted
 *   (the middle of the day on dates, the instant on date-times, as `barEdges` draws them); `dated`/`undated`: how many
 *   of its tasks have a bar and how many have none
 */

/**
 * A group's summary bar (ADR-0075 amendment "group summary bars"): the earliest start to the latest end of its tasks'
 * bars. A milestone counts as its point (on date-times its `from` equals its `to`); a task with no dates is counted
 * apart. Null when no task of the group has a date.
 * @param {Iterable<Bar | null>} bars one per task of the group
 * @returns {Summary | null}
 */
export function summaryOf(bars) {
  let from = Infinity;
  let to = -Infinity;
  let dated = 0;
  let undated = 0;
  /** @type {number[]} */
  const milestones = [];
  for (const bar of bars) {
    if (!bar) {
      undated++;
      continue;
    }
    dated++;
    if (bar.from < from) from = bar.from;
    if (bar.to > to) to = bar.to;
    if (bar.milestone) milestones.push((bar.from + bar.to) / 2);
  }
  if (!dated) return null;
  milestones.sort((a, b) => a - b);
  return { from, to, milestones, dated, undated };
}

/**
 * The working-day drag of a summary: the bar the days are counted from, its start, as a moved bar of the group would be.
 * @param {Summary} summary
 * @returns {Bar}
 */
export function summaryBar(summary) {
  return { from: summary.from, to: Math.max(summary.to, summary.from + 1), start: true, end: true };
}

/**
 * The tasks whose bars a marquee touches: rows `first` to `last` (both included) and the days from `from` to `to`
 * (`to` excluded), in row order.
 * @param {(index: number) => { id: number, bar: Bar | null } | null} rowAt a task row's id and bar; null for a group
 * @param {number} first
 * @param {number} last
 * @param {number} from
 * @param {number} to
 * @returns {number[]}
 */
export function marqueeHits(rowAt, first, last, from, to) {
  /** @type {number[]} */
  const out = [];
  for (let i = Math.min(first, last); i <= Math.max(first, last); i++) {
    const row = rowAt(i);
    if (row?.bar && row.bar.from < Math.max(from, to) && row.bar.to > Math.min(from, to)) out.push(row.id);
  }
  return out;
}

/**
 * @typedef {{ from: number, to: number, workdays: number }} TipSpan days, `to` excluded, with the working days in them
 * @typedef {{ name: string, start: boolean, end: boolean, milestone: boolean, workdays: number | null, segments: TipSpan[],
 *   part: ({ segment: number } & TipSpan) | ({ pause: number } & TipSpan) | null, holiday: string | null, status: string | null,
 *   assignees: string[], waitsFor: { name: string, kind: import("/shared/schedule.ts").LinkKind, lag: number, early: boolean }[], early: boolean }} GanttTip
 *   `workdays`: the task's working days (the segments' sum when split; null without both dates, or with a start after
 *   the end); `segments`: a split task's parts; `part`: the part, or pause, under the pointer of a split task;
 *   `holiday`: the name of the studio holiday under the pointer, inside the bar
 */

/**
 * The working days of a span of whole days.
 * @param {number} from
 * @param {number} to `to` excluded
 * @param {import("/shared/calendar.ts").HolidaySet} holidays
 */
function spanWorkdays(from, to, holidays) {
  return workdaysBetween(Math.floor(from), Math.ceil(to) - 1, holidays);
}

/**
 * What a bar's tooltip says (ADR-0071), from the loaded record only: nothing is fetched. The caller gives the names and
 * labels it can read (from the permission-filtered view and schema), so a field the reader may not see is not passed.
 * @param {{ name: string, bar: Bar, day?: number | null, status?: string | null, assignees?: string[],
 *   upstream?: { name: string, bar: Bar | null, kind?: import("/shared/schedule.ts").LinkKind, lag?: number }[],
 *   wholeDays?: boolean, holidays?: import("/shared/calendar.ts").HolidaySet }} o
 *   `day`: the day under the pointer (null on keyboard focus); `wholeDays`: start and end are date fields; `holidays`:
 *   the studio's, left out of the working days. Date-time tasks get no working days: their day
 *   positions are UTC days, which are not the reader's days.
 * @returns {GanttTip}
 */
export function ganttTip({ name, bar, day = null, status = null, assignees = [], upstream = [], wholeDays = true, holidays = NO_HOLIDAYS }) {
  const segments = (bar.segments ?? []).map((s) => ({ from: s.from, to: s.to, workdays: spanWorkdays(s.from, s.to, holidays) }));
  const both = wholeDays && bar.start && bar.end && !bar.inverted && !bar.milestone;
  const workdays = !both ? null : segments.length ? segments.reduce((n, s) => n + s.workdays, 0) : spanWorkdays(bar.from, bar.to, holidays);
  /** @type {GanttTip["part"]} */
  let part = null;
  const at = segments.length && day !== null ? partAt(bar, Math.floor(day)) : null;
  if (at && "segment" in at) part = { segment: at.segment, .../** @type {TipSpan} */ (segments[at.segment]) };
  else if (at && "pause" in at) {
    const before = /** @type {TipSpan} */ (segments[at.pause]);
    const after = /** @type {TipSpan} */ (segments[at.pause + 1]);
    part = { pause: at.pause, from: before.to, to: after.from, workdays: spanWorkdays(before.to, after.from, holidays) };
  }
  const waitsFor = upstream.map((u) => {
    const link = { kind: u.kind ?? "fs", lag: u.lag ?? 0 };
    return { name: u.name, ...link, early: u.bar !== null && linkLate(bar, u.bar, link, wholeDays, holidays) };
  });
  // The holiday under the pointer, inside the bar: the day the task does not count.
  const holiday = wholeDays && day !== null && Math.floor(day) >= bar.from && Math.floor(day) < bar.to ? holidayName(Math.floor(day), holidays) : null;
  return { name, start: bar.start, end: bar.end, milestone: bar.milestone === true, workdays, segments, part, holiday, status, assignees, waitsFor, early: waitsFor.some((w) => w.early) };
}

/**
 * @typedef {{ id: number, bar: Bar | null, milestone: boolean, kind: import("/shared/schedule.ts").LinkKind, lag: number }} LinkEnd
 *   the task at the other end of a link, with the link's kind and lag
 */

/**
 * The milestones a task misses (ADR-0075): links to or from a milestone that do not hold. `awaited`: the milestone
 * waits for the task, which ends (or starts) too late for it; `waits`: the task waits for the milestone and starts (or
 * ends) before it allows. A milestone misses nothing itself (its own late links are outlined as any task's).
 * @param {Bar} bar the task
 * @param {LinkEnd[]} upstream the tasks it waits for
 * @param {LinkEnd[]} downstream the tasks waiting for it, each with its link to the task
 * @param {boolean} wholeDays
 * @param {import("/shared/calendar.ts").HolidaySet} [holidays]
 * @returns {{ id: number, side: "awaited" | "waits" }[]}
 */
export function missedMilestones(bar, upstream, downstream, wholeDays, holidays = NO_HOLIDAYS) {
  if (bar.milestone) return [];
  /** @type {{ id: number, side: "awaited" | "waits" }[]} */
  const out = [];
  for (const u of upstream) if (u.milestone && u.bar && linkLate(bar, u.bar, u, wholeDays, holidays)) out.push({ id: u.id, side: "waits" });
  for (const d of downstream) if (d.milestone && d.bar && linkLate(d.bar, bar, d, wholeDays, holidays)) out.push({ id: d.id, side: "awaited" });
  return out;
}

/**
 * Where a bar is drawn, in pixels from the day positions' origin: a milestone is a diamond of `size` around its day's
 * middle (its instant on date-times); a bar runs from its start to its end.
 * @param {Bar} bar
 * @param {(day: number) => number} x
 * @param {number} size
 * @returns {{ x0: number, x1: number }}
 */
export function barEdges(bar, x, size) {
  if (!bar.milestone) return { x0: x(bar.from), x1: x(bar.to) };
  const mid = x((bar.from + bar.to) / 2);
  return { x0: mid - size / 2, x1: mid + size / 2 };
}

/** A touch or pen press on a bar held at least this long is a long press (the bar's menu), not a tap (ADR-0071). */
export const TAP_HOLD = 500;
/** A press that moved this many pixels or more, any direction, is not a tap. */
export const TAP_MOVE = 4;

/**
 * Whether a press released on a bar without moving shows the bar's tooltip as a tap tooltip (ADR-0071 amendment
 * "tooltip on touch"): only a touch or pen tap, shorter than a long press, that barely moved (a swipe on a bar, which
 * cannot scroll, is not a tap) and opened no menu. A mouse has hover.
 * @param {{ pointerType: string, held: number, moved: number, menu: boolean }} o `held`: milliseconds from press to
 *   release; `moved`: pixels from press to release; `menu`: the bar's menu opened during the press
 */
export function tapShowsTip({ pointerType, held, moved, menu }) {
  return pointerType !== "mouse" && pointerType !== "" && !menu && held < TAP_HOLD && moved < TAP_MOVE;
}

/**
 * Where a bar's tooltip goes, inside the viewport (ADR-0071): next to the mouse (flipped above it when there is no room
 * under it), or under the bar (above it when there is no room), starting at the bar's visible left on keyboard focus
 * and centred on the tapped point on touch.
 * @param {{ by: "mouse" | "focus" | "touch", size: { w: number, h: number }, point: { x: number, y: number },
 *   bar: { left: number, top: number, bottom: number }, paneLeft: number, viewport: { w: number, h: number } }} o
 * @returns {{ x: number, y: number }}
 */
export function tipPlace({ by, size, point, bar, paneLeft, viewport }) {
  let x;
  let y;
  if (by === "mouse") {
    const gap = 12;
    x = point.x + gap;
    y = point.y + gap + 8;
    if (y + size.h > viewport.h - 4) y = point.y - size.h - gap;
  } else {
    x = by === "touch" ? point.x - size.w / 2 : Math.max(bar.left, paneLeft);
    y = bar.bottom + 6;
    if (y + size.h > viewport.h - 4) y = bar.top - size.h - 6;
  }
  x = Math.max(4, Math.min(x, viewport.w - size.w - 4));
  y = Math.max(4, Math.min(y, viewport.h - size.h - 4));
  return { x: Math.round(x), y: Math.round(y) };
}
