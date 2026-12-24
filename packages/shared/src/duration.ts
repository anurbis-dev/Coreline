// Durations (field type "duration", stored as seconds): one formatter and one parser for the web client, the CLI and
// the server's import, so "1h 30m" means the same everywhere.
//
// Display follows Jira's time tracking: units largest first, zero units left out, "1h 30m", "45m", "1m 30s", "0m".
// Hours are the largest unit, unlike Jira's days and weeks: a working day is a studio setting (the workload model's
// hours per day), not part of the value, and a 24-hour day would misread a bid.

/** The unit suffixes a duration is written with. */
export interface DurationUnits {
  h: string;
  m: string;
  s: string;
}

export const DURATION_UNITS: DurationUnits = { h: "h", m: "m", s: "s" };

/**
 * Seconds as people read them: "1h 30m", "2h", "45m", "1m 30s", "0m"; negative with a minus sign ("−1h"). Fractions of
 * a second are rounded. "" for a value that is not a finite number.
 * @param units the suffixes, for a translated client (English by default)
 */
export function formatDuration(seconds: number, units: DurationUnits = DURATION_UNITS): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "";
  const total = Math.round(Math.abs(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = [h ? `${h}${units.h}` : "", m ? `${m}${units.m}` : "", s ? `${s}${units.s}` : ""].filter(Boolean);
  if (!parts.length) return `0${units.m}`;
  return `${seconds < 0 ? "\u2212" : ""}${parts.join(" ")}`;
}

export interface ParseDurationOptions {
  /**
   * What a plain number means: "seconds" for machine paths (the API, CSV import, the CLI: what the export writes) or
   * "minutes" for people typing into an input (Jira's default unit). Seconds by default.
   */
  bare?: "seconds" | "minutes";
  /** More suffixes to accept, for a translated client: those its formatter writes. */
  units?: DurationUnits;
  /**
   * Whole seconds (true, the default: what people type) or the exact value (false: the import, so a stored 1234.6
   * written back through it stays 1234.6; kept to the millisecond against float noise such as 1.1h).
   */
  whole?: boolean;
}

const WORDS: Record<string, "h" | "m" | "s"> = {
  h: "h",
  hr: "h",
  hrs: "h",
  hour: "h",
  hours: "h",
  m: "m",
  min: "m",
  mins: "m",
  minute: "m",
  minutes: "m",
  s: "s",
  sec: "s",
  secs: "s",
  second: "s",
  seconds: "s",
};
const SECONDS = { h: 3600, m: 60, s: 1 } as const;
const ORDER = { h: 0, m: 1, s: 2 } as const;
const SMALLER = { h: "m", m: "s", s: null } as const;
const NUMBER = "(\\d+(?:\\.\\d+)?|\\.\\d+)";

/**
 * Whole seconds from what people type or a file holds, null when the text is not a duration (an empty text included):
 * - units, largest first, each once, spaces optional: "1h 30m", "1h30m", "90m", "1.5h", "45s", "2 hours 5 mins";
 * - a number after hours is minutes, after minutes seconds: "1h30", "1m30";
 * - a clock: "1:30" (hours and minutes), "1:30:00", "0:00:45";
 * - a plain number in the `bare` unit;
 * - a decimal comma with one or two digits ("1,5h", "1,25"), and a leading minus ("-1h", "−1h"); "1,500" could be
 *   a thousand or a fraction, so it is refused, as the import's numbers are.
 * Days and weeks are not accepted: their length is a studio setting, not part of the value.
 */
export function parseDuration(text: string, options: ParseDurationOptions = {}): number | null {
  let s = String(text)
    .trim()
    .toLowerCase()
    .replace(/(\d),(\d{1,2})(?!\d)/g, "$1.$2");
  if (s.includes(",")) return null;
  let sign = 1;
  if (s.startsWith("-") || s.startsWith("\u2212")) {
    sign = -1;
    s = s.slice(1).trim();
  }
  if (!s) return null;
  const seconds = unsigned(s, options);
  if (seconds === null || !Number.isFinite(seconds) || seconds > Number.MAX_SAFE_INTEGER) return null;
  const value = options.whole === false ? Math.round(seconds * 1000) / 1000 : Math.round(seconds);
  return value === 0 ? 0 : sign * value;
}

function unsigned(s: string, options: ParseDurationOptions): number | null {
  if (new RegExp(`^${NUMBER}$`).test(s)) return Number(s) * (options.bare === "minutes" ? 60 : 1);
  const clock = /^(\d+):([0-5]\d)(?::([0-5]\d(?:\.\d+)?))?$/.exec(s);
  if (clock) return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3] ?? 0);
  const words: Record<string, "h" | "m" | "s"> = { ...WORDS };
  if (options.units) for (const k of ["h", "m", "s"] as const) words[options.units[k].trim().toLowerCase()] = k;
  const token = new RegExp(`${NUMBER}\\s*([^\\d\\s.:]+)?\\s*`, "y");
  let at = 0;
  let total = 0;
  let last: "h" | "m" | "s" | null = null;
  while (at < s.length) {
    token.lastIndex = at;
    const m = token.exec(s);
    if (!m) return null;
    at = token.lastIndex;
    let unit: "h" | "m" | "s" | null;
    if (m[2] === undefined) {
      // A number without a unit: only last, and only after a unit with a smaller one ("1h30", "1m30").
      unit = last ? SMALLER[last] : null;
      if (!unit || at < s.length) return null;
    } else {
      unit = words[m[2]] ?? null;
      if (!unit) return null;
    }
    if (last && ORDER[unit] <= ORDER[last]) return null;
    total += Number(m[1]) * SECONDS[unit];
    last = unit;
  }
  return last ? total : null;
}
