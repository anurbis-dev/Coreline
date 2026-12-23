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

/** Tasks moved together by one schedule call (ADR-0071: a selection on the Gantt; ADR-0075: a group's summary). */
export const MAX_MOVES = 500;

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

// Dependency types and lag (ADR-0075). A task waits for its predecessors through the dependency field; the terms field
// says, per predecessor, which sides are tied and by how many days. A predecessor with no term is finish-to-start with
// no lag.

export const LINK_KINDS = ["fs", "ss", "ff", "sf"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
export const MAX_LAG = 365;

/** One link's terms: the predecessor's id, the sides tied, and the lag in days (negative: a lead). */
export interface LinkTerm {
  id: number;
  kind: LinkKind;
  lag: number;
}

export const PLAIN_TERM: Readonly<Omit<LinkTerm, "id">> = { kind: "fs", lag: 0 };

/** The predecessor's side a link starts from: its end for finish-to-*, its start for start-to-*. */
export const linkFrom = (kind: LinkKind): "start" | "end" => (kind === "fs" || kind === "ff" ? "end" : "start");
/** The waiting task's side a link binds: its start for *-to-start, its end for *-to-finish. */
export const linkTo = (kind: LinkKind): "start" | "end" => (kind === "fs" || kind === "ss" ? "start" : "end");

/** The terms of a stored value by predecessor id; entries that cannot be read are skipped. */
export function termsById(value: unknown): Map<number, Omit<LinkTerm, "id">> {
  const out = new Map<number, Omit<LinkTerm, "id">>();
  if (!Array.isArray(value)) return out;
  for (const t of value as Array<Partial<LinkTerm> | null>) {
    if (!t || !Number.isInteger(t.id) || !(LINK_KINDS as readonly unknown[]).includes(t.kind) || !Number.isInteger(t.lag)) continue;
    out.set(t.id as number, { kind: t.kind as LinkKind, lag: t.lag as number });
  }
  return out;
}

/**
 * A terms value with one predecessor's terms set (or removed with `term` null, or when plain), and the entries of
 * predecessors not in `keep` dropped; null when nothing is left. Sorted by id, as the field stores it.
 */
export function withTerm(value: unknown, id: number, term: Omit<LinkTerm, "id"> | null, keep: Iterable<number>): LinkTerm[] | null {
  const ids = new Set(keep);
  const map = termsById(value);
  if (term && (term.kind !== "fs" || term.lag !== 0)) map.set(id, { kind: term.kind, lag: term.lag });
  else map.delete(id);
  const out = [...map].filter(([k]) => ids.has(k)).sort((a, b) => a[0] - b[0]).map(([k, t]) => ({ id: k, kind: t.kind, lag: t.lag }));
  return out.length ? out : null;
}

/** A task's dates as positions: whole days (a date end is the last day) or instants in days. Null for no date. */
export interface Span {
  start: number | null;
  end: number | null;
}

/**
 * What a link asks of the waiting task (ADR-0075): the side it binds and the earliest that side may be. On whole days
 * the lag counts working days of the calendar, and a finish-to-start successor starts after the bound day; on instants
 * the lag is calendar days. A predecessor with one date stands for both sides. Null when it has none.
 */
export function linkBound(kind: LinkKind, lag: number, pred: Span, wholeDays: boolean, h: HolidaySet = NO_HOLIDAYS): { side: "start" | "end"; min: number } | null {
  const side = linkTo(kind);
  const from = linkFrom(kind) === "end" ? (pred.end ?? pred.start) : (pred.start ?? pred.end);
  if (from === null) return null;
  if (!wholeDays) return { side, min: from + lag };
  const day = addWorkdays(from, lag, h);
  return { side, min: kind === "fs" ? day + 1 : kind === "sf" ? day - 1 : day };
}

/** Whether a link holds: the waiting task's bound side (its other date when it has one) is not before the bound. */
export function linkHolds(kind: LinkKind, lag: number, pred: Span, task: Span, wholeDays: boolean, h: HolidaySet = NO_HOLIDAYS): boolean {
  const b = linkBound(kind, lag, pred, wholeDays, h);
  if (!b) return true;
  const v = b.side === "start" ? (task.start ?? task.end) : (task.end ?? task.start);
  return v === null || v >= b.min - 1e-9;
}

// Critical path (ADR-0075 amendment "critical path"). Tasks keep the dates they are planned on; a task's slack is how
// far it can move later, whole, before it pushes the plan's finish (the latest end of the tasks taken) through its links
// or by itself. Critical tasks have no slack (or less than none, when a link already does not hold).

/** One task for the critical path: its dates as positions and the links to the tasks it waits for. */
export interface PathTask {
  id: number;
  span: Span;
  upstream: ReadonlyArray<{ id: number; kind: LinkKind; lag: number }>;
}

export interface CriticalPath {
  /** The plan's finish: the latest end (or single date) of the tasks taken; null when none has a date. */
  finish: number | null;
  /** Each dated task's slack: working days on whole days, days on instants. */
  slack: Map<number, number>;
  /** Critical tasks (slack at most 0), in dependency order. */
  tasks: number[];
  /** Critical links: both tasks critical and the link is the one that leaves the predecessor no slack. */
  links: Array<{ from: number; to: number }>;
  /** Tasks left out because they are on a dependency loop (refused on write, ADR-0058, so only in old data). */
  looped: number;
}

/**
 * The critical path of a set of tasks, with the same `linkBound` as the cascade. A link's slack is how far its waiting
 * task's bound side is past the bound (working days of the calendar on whole days, counted without the days off
 * between; negative when the link does not hold); a task's slack is the least of its own gap to the finish and, for
 * each task waiting for it, the link's slack plus that task's slack. Links to tasks not in the set, or with no dates,
 * are ignored. Linear in tasks and links.
 */
export function criticalPath(tasks: readonly PathTask[], wholeDays: boolean, h: HolidaySet = NO_HOLIDAYS): CriticalPath {
  // Tasks by position (dense arrays, no per-task maps or sets: the 100k bench, ADR-0075 amendment "critical path").
  const dated = tasks.filter((t) => t.span.start !== null || t.span.end !== null);
  const n = dated.length;
  const index = new Map<number, number>();
  for (let i = 0; i < n; i++) index.set(dated[i]!.id, i);
  const endOf = (s: Span) => (s.end ?? s.start) as number;
  let finish: number | null = null;
  // Successor links as a compact adjacency list (CSR): for predecessor i, entries head[i] .. head[i + 1].
  const indegree = new Int32Array(n);
  const count = new Int32Array(n + 1);
  const edges: Array<{ from: number; to: number; kind: LinkKind; lag: number }> = [];
  for (let i = 0; i < n; i++) {
    const t = dated[i]!;
    const ups = t.upstream;
    for (let k = 0; k < ups.length; k++) {
      const u = ups[k]!;
      const from = index.get(u.id);
      if (from === undefined || from === i) continue;
      // A repeated predecessor counts once (the dependency field stores each link once; this guards old data).
      let repeated = false;
      for (let j = 0; j < k; j++) if (ups[j]!.id === u.id) repeated = true;
      if (repeated) continue;
      edges.push({ from, to: i, kind: u.kind, lag: u.lag });
      indegree[i]!++;
      count[from + 1]!++;
    }
  }
  for (let i = 0; i < n; i++) count[i + 1]! += count[i]!;
  const head = count.slice();
  const succ = new Int32Array(edges.length);
  const fill = count.slice(0, n);
  for (let e = 0; e < edges.length; e++) succ[fill[edges[e]!.from]!++] = e;
  // Tasks on a dependency loop (a strongly connected component of more than one task; Tarjan, without recursion) are
  // left out with their links, so the rest is acyclic and every other task, before or after a loop, is still taken.
  const looped = onLoops(n, head, succ, edges);
  // Dependency order (Kahn) of the rest.
  const order = new Int32Array(n);
  let len = 0;
  for (let e = 0; e < edges.length; e++) if (looped[edges[e]!.from] || looped[edges[e]!.to]) indegree[edges[e]!.to]!--;
  for (let i = 0; i < n; i++) if (!looped[i] && indegree[i] === 0) order[len++] = i;
  for (let q = 0; q < len; q++) {
    const i = order[q]!;
    for (let k = head[i]!; k < head[i + 1]!; k++) {
      const to = edges[succ[k]!]!.to;
      if (looped[to]) continue;
      if (--indegree[to]! === 0) order[len++] = to;
    }
  }
  // The finish of the tasks taken.
  finish = null;
  for (let q = 0; q < len; q++) {
    const at = endOf(dated[order[q]!]!.span);
    if (finish === null || at > finish) finish = at;
  }
  /** Working days (or days) from `a` up to `b`: positive when `b` is later, the days off between not counted. */
  const gap = (a: number, b: number): number => (!wholeDays ? b - a : b >= a ? workdaysBetween(a, b - 1, h) : -workdaysBetween(b, a - 1, h));
  // A whole-day end is the task's last day: its gap to the finish counts the working days after it.
  const toFinish = (t: PathTask) => (wholeDays ? gap(endOf(t.span) + 1, (finish as number) + 1) : (finish as number) - endOf(t.span));
  const slackAt = new Float64Array(n).fill(Infinity);
  /** Each link's slack plus its waiting task's slack, by edge. */
  const through = new Float64Array(edges.length).fill(Infinity);
  for (let q = len - 1; q >= 0; q--) {
    const i = order[q]!;
    const t = dated[i]!;
    let best = toFinish(t);
    for (let k = head[i]!; k < head[i + 1]!; k++) {
      const e = succ[k]!;
      const l = edges[e]!;
      if (looped[l.to]) continue;
      const b = linkBound(l.kind, l.lag, t.span, wholeDays, h);
      if (!b) continue;
      const s = dated[l.to]!.span;
      const v = (b.side === "start" ? (s.start ?? s.end) : (s.end ?? s.start)) as number;
      const total = gap(b.min, v) + slackAt[l.to]!;
      through[e] = total;
      if (total < best) best = total;
    }
    slackAt[i] = best;
  }
  const slack = new Map<number, number>();
  const out: number[] = [];
  const links: Array<{ from: number; to: number }> = [];
  const critical = (i: number) => slackAt[i]! <= 1e-9;
  for (let q = 0; q < len; q++) {
    const i = order[q]!;
    slack.set(dated[i]!.id, slackAt[i]!);
    if (!critical(i)) continue;
    out.push(dated[i]!.id);
    // The links that leave the predecessor no more slack than it has.
    for (let k = head[i]!; k < head[i + 1]!; k++) {
      const e = succ[k]!;
      const to = edges[e]!.to;
      if (!looped[to] && critical(to) && through[e]! <= slackAt[i]! + 1e-9) links.push({ from: dated[i]!.id, to: dated[to]!.id });
    }
  }
  let loopedCount = 0;
  for (let i = 0; i < n; i++) loopedCount += looped[i]!;
  return { finish, slack, tasks: out, links, looped: loopedCount };
}

/** Which tasks are on a dependency loop: in a strongly connected component of two or more (iterative Tarjan). */
function onLoops(n: number, head: Int32Array, succ: Int32Array, edges: ReadonlyArray<{ to: number }>): Uint8Array {
  const out = new Uint8Array(n);
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const next = new Int32Array(n);
  let counter = 0;
  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue;
    const call: number[] = [root];
    index[root] = low[root] = counter++;
    next[root] = head[root]!;
    stack.push(root);
    onStack[root] = 1;
    while (call.length) {
      const v = call[call.length - 1]!;
      if (next[v]! < head[v + 1]!) {
        const w = edges[succ[next[v]!]!]!.to;
        next[v]!++;
        if (index[w] === -1) {
          index[w] = low[w] = counter++;
          next[w] = head[w]!;
          stack.push(w);
          onStack[w] = 1;
          call.push(w);
        } else if (onStack[w] && index[w]! < low[v]!) low[v] = index[w]!;
        continue;
      }
      call.pop();
      const parent = call[call.length - 1];
      if (parent !== undefined && low[v]! < low[parent]!) low[parent] = low[v]!;
      if (low[v] !== index[v]) continue;
      // v is the root of a component: pop it; a component of two or more is a loop.
      const members: number[] = [];
      let w: number;
      do {
        w = stack.pop()!;
        onStack[w] = 0;
        members.push(w);
      } while (w !== v);
      if (members.length > 1) for (const m of members) out[m] = 1;
    }
  }
  return out;
}
