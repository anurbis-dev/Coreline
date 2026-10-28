// Relative date conditions (ADR-0006 amendment): "in the last 7 days", "next week", "this month".
// They are resolved to fixed ranges once, when a filter is validated, from a given time and time zone, so the
// SQL compiler and the JavaScript evaluator compare against the same bounds.

export type DateUnit = "day" | "week" | "month" | "year";
export const DATE_UNITS: readonly DateUnit[] = ["day", "week", "month", "year"];

export interface RelativeValue {
  /** in_last / in_next: how many units; in_calendar: how many periods from the current one (-1 last, 0 this, 1 next). */
  n?: number;
  offset?: number;
  unit: DateUnit;
}

interface LocalDate {
  y: number;
  m: number; // 1..12
  d: number;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
export const formatLocalDate = (x: LocalDate) => `${pad(x.y, 4)}-${pad(x.m)}-${pad(x.d)}`;

/** The calendar date of an instant in a time zone. */
export function localDateOf(instant: number, timeZone: string): LocalDate {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(instant));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return { y: get("year"), m: get("month"), d: get("day") };
}

/** Days are counted on a UTC calendar, which has no daylight saving gaps. */
function addDays(x: LocalDate, days: number): LocalDate {
  const t = new Date(Date.UTC(x.y, x.m - 1, x.d + days));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Adds months, keeping the day when it exists and using the month's last day otherwise (Jan 31 + 1 month = Feb 28). */
function addMonths(x: LocalDate, months: number): LocalDate {
  const total = x.y * 12 + (x.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { y, m, d: Math.min(x.d, last) };
}

function add(x: LocalDate, unit: DateUnit, n: number): LocalDate {
  if (unit === "day") return addDays(x, n);
  if (unit === "week") return addDays(x, 7 * n);
  if (unit === "month") return addMonths(x, n);
  return addMonths(x, 12 * n);
}

/** First and last day of the calendar period (weeks start on Monday) containing a date. */
function period(x: LocalDate, unit: DateUnit): [LocalDate, LocalDate] {
  if (unit === "day") return [x, x];
  if (unit === "week") {
    const dow = (new Date(Date.UTC(x.y, x.m - 1, x.d)).getUTCDay() + 6) % 7; // Monday = 0
    const start = addDays(x, -dow);
    return [start, addDays(start, 6)];
  }
  if (unit === "month") return [{ y: x.y, m: x.m, d: 1 }, { y: x.y, m: x.m, d: new Date(Date.UTC(x.y, x.m, 0)).getUTCDate() }];
  return [{ y: x.y, m: 1, d: 1 }, { y: x.y, m: 12, d: 31 }];
}

/** The instant a local date starts at in a time zone. */
export function startOfLocalDay(x: LocalDate, timeZone: string): number {
  // Guess UTC midnight, then correct by the zone's offset at that moment (twice, for days that change offset).
  let t = Date.UTC(x.y, x.m - 1, x.d);
  for (let i = 0; i < 2; i++) {
    const l = localDateOf(t, timeZone);
    const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date(t));
    const [h, mi, s] = time.split(":").map(Number) as [number, number, number];
    const shownAsUtc = Date.UTC(l.y, l.m - 1, l.d, h, mi, s);
    t -= shownAsUtc - Date.UTC(x.y, x.m - 1, x.d);
  }
  return t;
}

export function isRelativeValue(v: unknown, op: string): v is RelativeValue {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (!DATE_UNITS.includes(r.unit as DateUnit)) return false;
  const allowed = op.endsWith("calendar") ? ["unit", "offset"] : ["unit", "n"];
  if (Object.keys(r).some((k) => !allowed.includes(k))) return false;
  if (op.endsWith("calendar")) return r.offset === undefined || (Number.isInteger(r.offset) && Math.abs(r.offset as number) <= 1000);
  return Number.isInteger(r.n) && (r.n as number) >= 0 && (r.n as number) <= 10_000;
}

/**
 * The fixed range a relative condition means at `now` in `timeZone`, inclusive on both ends:
 * dates as "YYYY-MM-DD", date-times as ISO instants (the end is the last millisecond of the range).
 * - in_last n unit: from now (today) minus n units up to now (today);
 * - in_next n unit: from now (today) up to n units ahead;
 * - in_calendar offset unit: the whole calendar period offset periods from the current one.
 */
export function resolveRelative(op: string, v: RelativeValue, kind: "date" | "datetime", now: number, timeZone: string): [string, string] {
  const today = localDateOf(now, timeZone);
  const base = op.replace(/^not_/, "");
  if (base === "in_calendar") {
    const [from, to] = period(add(today, v.unit, v.offset ?? 0), v.unit);
    if (kind === "date") return [formatLocalDate(from), formatLocalDate(to)];
    return [new Date(startOfLocalDay(from, timeZone)).toISOString(), new Date(startOfLocalDay(addDays(to, 1), timeZone) - 1).toISOString()];
  }
  const n = v.n ?? 0;
  if (kind === "date") {
    const other = add(today, v.unit, base === "in_last" ? -n : n);
    return base === "in_last" ? [formatLocalDate(other), formatLocalDate(today)] : [formatLocalDate(today), formatLocalDate(other)];
  }
  // Date-times move by the same calendar amount from the current moment.
  const offsetFromMidnight = now - startOfLocalDay(today, timeZone);
  const other = startOfLocalDay(add(today, v.unit, base === "in_last" ? -n : n), timeZone) + offsetFromMidnight;
  const [a, b] = base === "in_last" ? [other, now] : [now, other];
  return [new Date(a).toISOString(), new Date(b).toISOString()];
}
