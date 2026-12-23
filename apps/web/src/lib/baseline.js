// Gantt baselines (ADR-0082): a saved copy of the plan's start and end dates, drawn as a thin bar under each live bar,
// with the variance between them. Pure functions; the pane reads the entries from the server.

import { workdayDiff, NO_HOLIDAYS } from "/shared/calendar.ts";
import { barOf, dayOf } from "./gantt.js";

/**
 * @typedef {{ id: number, name: string, type: string, project: number | null, start: { field: string, type: string }, end: { field: string, type: string },
 *   seq: number, createdAt: string, createdBy: { id: number, name: string } | null }} Baseline a baseline as the server lists it
 * @typedef {{ start: string | null, end: string | null }} BaselineDates a task's dates in a baseline
 * @typedef {{ start: number | null, finish: number | null }} Variance working days (date fields) or days (date-time fields),
 *   positive when the live date is later; null when either side has no date
 */

/** Ids per read: the server's limit. */
export const BASELINE_READ = 5000;

/**
 * Whether a baseline compares with the live plan: taken on the model's start and end fields, with the same types.
 * @param {Baseline} baseline
 * @param {import("./gantt.js").GanttModel} gm
 */
export function baselineMatches(baseline, gm) {
  return baseline.type === gm.type.key && baseline.start.field === gm.start.key && baseline.start.type === gm.start.type && baseline.end.field === gm.end.key && baseline.end.type === gm.end.type;
}

/**
 * A task's baseline as a bar on the live model's scale (no pauses, no milestone shape: one span from start to end).
 * @param {BaselineDates} dates
 * @param {import("./gantt.js").GanttModel} gm
 * @returns {import("./gantt.js").Bar | null}
 */
export function baselineBar(dates, gm) {
  return barOf({ [gm.start.key]: dates.start, [gm.end.key]: dates.end }, { ...gm, milestone: null, pauses: null });
}

/**
 * How far a task's live dates are from its baseline: on date fields in working days of the studio calendar (Friday to
 * Monday is one), on date-time fields in days to a tenth.
 * @param {Record<string, unknown>} fields the live task's fields
 * @param {BaselineDates} dates
 * @param {import("./gantt.js").GanttModel} gm
 * @param {import("/shared/calendar.ts").HolidaySet} [holidays]
 * @returns {Variance}
 */
export function baselineVariance(fields, dates, gm, holidays = NO_HOLIDAYS) {
  const milestone = gm.milestone !== null && gm.milestone !== undefined && fields[gm.milestone.key] === true;
  // A milestone is its end on both sides (ADR-0075), else its start.
  const liveEnd = fields[gm.end.key] ?? (milestone ? fields[gm.start.key] : null);
  const liveStart = milestone ? liveEnd : fields[gm.start.key];
  const diff = (/** @type {unknown} */ live, /** @type {string | null} */ base, /** @type {string} */ type) => {
    const a = dayOf(base, type);
    const b = dayOf(live, type);
    if (a === null || b === null) return null;
    return type === "date" ? workdayDiff(a, b, holidays) : Math.round((b - a) * 10) / 10;
  };
  return { start: diff(liveStart, dates.start, gm.start.type), finish: diff(liveEnd, dates.end, gm.end.type) };
}

/**
 * The ids of loaded tasks whose baseline dates have not been asked for yet, in reads of at most `BASELINE_READ`.
 * @param {Iterable<number>} loaded
 * @param {{ has(id: number): boolean }} asked the ids read already
 * @returns {number[][]}
 */
export function idsToRead(loaded, asked) {
  /** @type {number[][]} */
  const out = [];
  let chunk = /** @type {number[]} */ ([]);
  for (const id of loaded) {
    if (asked.has(id)) continue;
    chunk.push(id);
    if (chunk.length === BASELINE_READ) {
      out.push(chunk);
      chunk = [];
    }
  }
  if (chunk.length) out.push(chunk);
  return out;
}
