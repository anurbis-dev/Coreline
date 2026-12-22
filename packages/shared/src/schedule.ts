// Split tasks (ADR-0071): a task's dates plus its pauses, the day ranges inside it with no work. Pure functions on
// "YYYY-MM-DD" dates, used by the server's schedule route, the web Gantt and the CLI, so all three split, join and move
// segments the same way. Both days of a range are included; every segment is at least one day long.

import { addWorkdays, isWorkday, NO_HOLIDAYS, workdayDiff, workdaysBetween, type HolidaySet } from "./calendar.ts";

export interface DayRange {
  from: string;
  to: string;
}

/** A task's start, end and pauses (null for none). */
export interface SplitDates {
  start: string;
  end: string;
  pauses: DayRange[] | null;
}

const DAY = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Days since 1970-01-01 of a date; null when it is not one. */
export function dayNumber(s: unknown): number | null {
  if (typeof s !== "string" || !DATE_RE.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  const n = Math.round(t / DAY);
  // A day that does not exist (2027-02-30) would roll into the next month.
  return dateOfDay(n) === s ? n : null;
}

export function dateOfDay(n: number): string {
  return new Date(n * DAY).toISOString().slice(0, 10);
}

/** A date moved by whole days. */
export function addDays(s: string, days: number): string {
  return dateOfDay((dayNumber(s) as number) + days);
}

/** Day ranges as day numbers, sorted, ranges that overlap or touch merged; unreadable ones left out. */
function rangesOf(pauses: unknown): [number, number][] {
  if (!Array.isArray(pauses)) return [];
  const out: [number, number][] = [];
  for (const p of pauses) {
    const a = dayNumber((p as DayRange | null)?.from);
    const b = dayNumber((p as DayRange | null)?.to);
    if (a !== null && b !== null && a <= b) out.push([a, b]);
  }
  out.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

const toRanges = (list: [number, number][]): DayRange[] | null => (list.length ? list.map(([a, b]) => ({ from: dateOfDay(a), to: dateOfDay(b) })) : null);

/**
 * The pauses that fit the dates: clipped to the days strictly between the start and the end (a segment is at least a
 * day, so the first and last days are work), merged; null when none is left, or when the dates are missing or inverted.
 */
export function fitPauses(start: unknown, end: unknown, pauses: unknown): DayRange[] | null {
  const s = dayNumber(start);
  const e = dayNumber(end);
  if (s === null || e === null || e - s < 2) return null;
  const out: [number, number][] = [];
  for (const [a, b] of rangesOf(pauses)) {
    const from = Math.max(a, s + 1);
    const to = Math.min(b, e - 1);
    if (from <= to) out.push([from, to]);
  }
  return toRanges(out);
}

/** The work segments of a task: its dates without its pauses (one segment when it has none). */
export function segmentsOf(start: string, end: string, pauses: unknown): DayRange[] {
  const s = dayNumber(start) as number;
  const e = dayNumber(end) as number;
  const out: DayRange[] = [];
  let from = s;
  for (const [a, b] of rangesOf(fitPauses(start, end, pauses))) {
    out.push({ from: dateOfDay(from), to: dateOfDay(a - 1) });
    from = b + 1;
  }
  out.push({ from: dateOfDay(from), to: dateOfDay(e) });
  return out;
}

/** A task's dates from its segments (sorted, not overlapping): the gaps between them are its pauses. */
function fromSegments(segs: [number, number][]): SplitDates {
  const pauses: [number, number][] = [];
  for (let i = 1; i < segs.length; i++) {
    const a = segs[i - 1]![1] + 1;
    const b = segs[i]![0] - 1;
    if (a <= b) pauses.push([a, b]);
  }
  return { start: dateOfDay(segs[0]![0]), end: dateOfDay(segs[segs.length - 1]![1]), pauses: toRanges(pauses) };
}

function segmentDays(t: SplitDates): [number, number][] {
  return segmentsOf(t.start, t.end, t.pauses).map((r) => [dayNumber(r.from) as number, dayNumber(r.to) as number]);
}

/**
 * Splits a task at a day: a pause of `days` days starts there and the work from that day on moves later by as much, so
 * the work keeps its length and the end moves out. The day and the one before it must both be work; null otherwise.
 */
export function splitAt(t: SplitDates, at: string, days = 1): SplitDates | null {
  const d = dayNumber(at);
  if (d === null || !Number.isInteger(days) || days < 1) return null;
  const segs = segmentDays(t);
  const i = segs.findIndex(([a, b]) => d > a && d <= b);
  if (i < 0) return null;
  const [a, b] = segs[i]!;
  const next: [number, number][] = [...segs.slice(0, i), [a, d - 1], [d + days, b + days], ...segs.slice(i + 1).map(([x, y]): [number, number] => [x + days, y + days])];
  return fromSegments(next);
}

/** The index of the pause that holds a day, or -1. */
export function pauseAt(t: SplitDates, at: string): number {
  const d = dayNumber(at);
  return rangesOf(fitPauses(t.start, t.end, t.pauses)).findIndex(([a, b]) => d !== null && d >= a && d <= b);
}

/** Joins the two segments around a pause: the pause goes, and the work after it moves back by its length. */
export function joinPause(t: SplitDates, index: number): SplitDates | null {
  const segs = segmentDays(t);
  if (index < 0 || index >= segs.length - 1) return null;
  const gap = segs[index + 1]![0] - segs[index]![1] - 1;
  return fromSegments([...segs.slice(0, index + 1), ...segs.slice(index + 1).map(([x, y]): [number, number] => [x - gap, y - gap])]);
}

/** Joins every segment: the task's work in one piece from its start, as long as its segments together. */
export function joinAll(t: SplitDates): SplitDates {
  const segs = segmentDays(t);
  const work = segs.reduce((n, [a, b]) => n + b - a + 1, 0);
  return { start: t.start, end: dateOfDay(segs[0]![0] + work - 1), pauses: null };
}

/**
 * Moves one segment by whole days. The pauses beside it shrink or grow; the first segment moves the start and the last
 * the end. It stops where it touches a neighbour, and a pause closed to nothing joins the two segments. Null when
 * nothing changes.
 */
export function moveSegment(t: SplitDates, index: number, days: number): SplitDates | null {
  const segs = segmentDays(t);
  const seg = segs[index];
  if (!seg || !Number.isInteger(days)) return null;
  let by = days;
  const prev = segs[index - 1];
  const next = segs[index + 1];
  if (next) by = Math.min(by, next[0] - 1 - seg[1]);
  if (prev) by = Math.max(by, prev[1] + 1 - seg[0]);
  if (by === 0) return null;
  const moved = segs.map((s, i): [number, number] => (i === index ? [s[0] + by, s[1] + by] : s));
  return fromSegments(moved);
}

/** A task moved by whole days, its pauses with it. */
export function shiftSplit(t: SplitDates, days: number): SplitDates {
  return { start: addDays(t.start, days), end: addDays(t.end, days), pauses: toRanges(rangesOf(t.pauses).map(([a, b]): [number, number] => [a + days, b + days])) };
}

/**
 * A task moved by `n` working days (ADR-0071, `days: "working"`): each segment's first day moves by `n` working days
 * and the segment keeps its length in working days, so every date lands on a working day and the task keeps its work.
 * A pause made only of days off can close (the segments join); a segment never runs into the one before it.
 * A segment with no weekday (weekend work) keeps its days of the week: it moves by the whole weeks nearest to how far
 * the working day before it moves, so it stays weekend work of the same length. A segment whose weekdays are all
 * holidays moves as one of that many working days, so it can leave the holiday.
 */
export function shiftWorkdays(t: SplitDates, n: number, h: HolidaySet = NO_HOLIDAYS): SplitDates {
  if (n === 0) return t;
  const out: [number, number][] = [];
  for (const [a, b] of segmentDays(t)) {
    // A segment only on holidays (and weekends) was planned on weekdays: it keeps that many days, on working days. Only
    // a segment with no weekday at all is weekend work.
    const len = workdaysBetween(a, b, h) || workdaysBetween(a, b);
    let from: number;
    let to: number;
    if (len > 0) {
      from = addWorkdays(a, n, h);
      to = addWorkdays(from, len - 1, h);
    } else {
      let anchor = a;
      while (!isWorkday(anchor, h)) anchor--;
      const by = Math.round((addWorkdays(anchor, n, h) - anchor) / 7) * 7;
      from = a + by;
      to = b + by;
    }
    const prev = out[out.length - 1];
    if (prev && from <= prev[1]) {
      to += prev[1] + 1 - from;
      from = prev[1] + 1;
    }
    out.push([from, to]);
  }
  return fromSegments(out);
}

/** A single date ("YYYY-MM-DD") moved by `n` working days. */
export function addWorkdaysTo(s: string, n: number, h: HolidaySet = NO_HOLIDAYS): string {
  return dateOfDay(addWorkdays(dayNumber(s) as number, n, h));
}

/** Working days passed from one date to another (positive later); null unless both are dates. */
export function workdayDiffOf(a: unknown, b: unknown, h: HolidaySet = NO_HOLIDAYS): number | null {
  const x = dayNumber(a);
  const y = dayNumber(b);
  return x !== null && y !== null ? workdayDiff(x, y, h) : null;
}
