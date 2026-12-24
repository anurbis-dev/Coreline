// Durations in the web client (field type "duration", stored as seconds): the shared formatter and parser
// (packages/shared/src/duration.ts) with the catalog's unit suffixes. People type a plain number as minutes (Jira's
// default unit); machine paths (CSV import, grid paste through the import, the API) read it as seconds.

import { tOptional } from "../i18n/index.js";
import { DURATION_UNITS, formatDuration, parseDuration } from "/shared/duration.ts";

/** @returns {import("/shared/duration.ts").DurationUnits} */
function units() {
  return {
    h: tOptional("duration.unit.h") ?? DURATION_UNITS.h,
    m: tOptional("duration.unit.m") ?? DURATION_UNITS.m,
    s: tOptional("duration.unit.s") ?? DURATION_UNITS.s,
  };
}

/**
 * Seconds as people read them: "1h 30m", "45m", "1m 30s".
 * @param {unknown} seconds
 */
export function durationText(seconds) {
  return formatDuration(Number(seconds), units());
}

/**
 * Seconds from what someone typed into an input: "1h 30m", "90m", "1:30:00", "1.5h"; a plain number is minutes.
 * Null when the text is not a duration (an empty text included).
 * @param {string} text
 * @returns {number | null}
 */
export function readDuration(text) {
  return parseDuration(text, { bare: "minutes", units: units() });
}
