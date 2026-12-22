// The studio calendar (ADR-0064, ADR-0071): Monday to Friday are working days, except the studio's holidays. One
// implementation for the server (workload, scheduling), the web Gantt and the CLI, so all of them count working days
// the same way. Holidays are data (the `calendar.holidays` setting): `holidaySet` turns the list into a precomputed
// set once, and every function takes that set, so a lookup is a Set probe and a count a binary search.
//
// Days are day numbers: days since 1970-01-01 (a Thursday), UTC.

const DAY = 86_400_000;

/** A studio holiday as stored: a date, a name, and whether it comes back every year on the same month and day. */
export interface Holiday {
  date: string;
  name: string;
  yearly?: boolean;
}

/** The holidays ready to use: the days off that fall on weekdays, sorted, with their names. Build it with `holidaySet`. */
export interface HolidaySet {
  /** Holiday day numbers on Monday to Friday, ascending, no repeats. */
  readonly days: Int32Array;
  readonly names: ReadonlyMap<number, string>;
}

/** Years a yearly holiday is laid out over; a date outside them counts as an ordinary day. */
export const YEARLY_FROM = 1970;
export const YEARLY_TO = 2199;
export const MAX_HOLIDAYS = 300;
export const MAX_HOLIDAY_NAME = 100;

export const NO_HOLIDAYS: HolidaySet = { days: new Int32Array(0), names: new Map() };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date "YYYY-MM-DD" as a day number, or null. */
function dayOfIso(s: string): number | null {
  const m = DATE.exec(s);
  if (!m) return null;
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
  return new Date(t).toISOString().slice(0, 10) === s ? t / DAY : null;
}

/** Whether a value is one stored holiday. */
export function isHoliday(v: unknown): v is Holiday {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "date" && k !== "name" && k !== "yearly")) return false;
  if (typeof o.date !== "string" || dayOfIso(o.date) === null) return false;
  if (typeof o.name !== "string" || !o.name.trim() || o.name.length > MAX_HOLIDAY_NAME) return false;
  return o.yearly === undefined || typeof o.yearly === "boolean";
}

/** Whether a value is the holiday list: holidays with distinct dates, at most `MAX_HOLIDAYS`. */
export function isHolidayList(v: unknown): v is Holiday[] {
  return Array.isArray(v) && v.length <= MAX_HOLIDAYS && v.every(isHoliday) && new Set(v.map((h) => (h as Holiday).date)).size === v.length;
}

/** The day of the week: 0 Sunday … 6 Saturday. */
export const weekday = (day: number): number => (((day + 4) % 7) + 7) % 7;

const isWeekday = (day: number): boolean => {
  const w = weekday(day);
  return w >= 1 && w <= 5;
};

/**
 * The holidays of a stored list, precomputed. A yearly holiday is laid out on its month and day in every year from
 * `YEARLY_FROM` to `YEARLY_TO` (from its own year on; 29 February only in leap years). Holidays on a weekend change
 * nothing and are left out. Anything that is not a holiday is skipped, so a bad setting never breaks a count.
 */
export function holidaySet(list: unknown): HolidaySet {
  if (!Array.isArray(list) || !list.length) return NO_HOLIDAYS;
  const names = new Map<number, string>();
  const put = (d: number, name: string) => {
    if (isWeekday(d) && !names.has(d)) names.set(d, name);
  };
  // Fixed dates first, so a one-off name wins over a yearly one on the same day.
  for (const h of list) if (isHoliday(h) && !h.yearly) put(dayOfIso(h.date)!, h.name);
  for (const h of list) {
    if (!isHoliday(h) || !h.yearly) continue;
    const [y, m, d] = h.date.split("-").map(Number) as [number, number, number];
    for (let year = Math.max(y, YEARLY_FROM); year <= YEARLY_TO; year++) {
      const t = Date.UTC(year, m - 1, d);
      if (new Date(t).getUTCDate() === d) put(t / DAY, h.name);
    }
  }
  if (!names.size) return NO_HOLIDAYS;
  return { days: Int32Array.from(names.keys()).sort(), names };
}

/** The holiday's name on a day, or null. */
export const holidayName = (day: number, h: HolidaySet = NO_HOLIDAYS): string | null => h.names.get(day) ?? null;

export const isWorkday = (day: number, h: HolidaySet = NO_HOLIDAYS): boolean => isWeekday(day) && (h.days.length === 0 || !h.names.has(day));

/** How many of the set's days are before `day`. */
function holidaysBefore(h: HolidaySet, day: number): number {
  let lo = 0;
  let hi = h.days.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (h.days[mid]! < day) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Monday to Friday from `from` to `to`, both included, counted without walking the days. */
function weekdaysBetween(from: number, to: number): number {
  if (to < from) return 0;
  const days = to - from + 1;
  let count = Math.floor(days / 7) * 5;
  for (let d = from + Math.floor(days / 7) * 7; d <= to; d++) if (isWeekday(d)) count++;
  return count;
}

/** Working days from `from` to `to`, both included, counted without walking the days; 0 when `to` is before `from`. */
export function workdaysBetween(from: number, to: number, h: HolidaySet = NO_HOLIDAYS): number {
  if (to < from) return 0;
  const weekdays = weekdaysBetween(from, to);
  return h.days.length ? weekdays - (holidaysBefore(h, to + 1) - holidaysBefore(h, from)) : weekdays;
}

/**
 * Working days passed going from one day to another: positive later, negative earlier. Days that are not working days
 * are not counted, so from a Friday to the next Saturday is 0 and to the next Monday is 1.
 */
export function workdayDiff(from: number, to: number, h: HolidaySet = NO_HOLIDAYS): number {
  return to >= from ? workdaysBetween(from + 1, to, h) : 0 - workdaysBetween(to, from - 1, h);
}

/** `addWorkdays` on Monday to Friday only. */
function addWeekdays(day: number, n: number): number {
  const step = n > 0 ? 1 : -1;
  let left = Math.abs(n);
  let d = day;
  // Whole weeks at once: five weekdays are seven days from any day.
  if (left > 5) {
    const weeks = Math.floor((left - 1) / 5);
    // Step to a weekday first, so a week from it is five weekdays on.
    while (!isWeekday(d)) d += step;
    if (d !== day) left--;
    d += step * weeks * 7;
    left -= weeks * 5;
  }
  while (left > 0) {
    d += step;
    if (isWeekday(d)) left--;
  }
  return d;
}

/**
 * A day moved by `n` working days; it lands on a working day. 0 leaves the day as it is. From a day off, 1 is the
 * next working day and -1 the one before.
 */
export function addWorkdays(day: number, n: number, h: HolidaySet = NO_HOLIDAYS): number {
  if (!Number.isInteger(n) || n === 0) return day;
  if (!h.days.length) return addWeekdays(day, n);
  // Move by weekdays, then by as many more as the holidays passed took, until the count holds. The count of working
  // days passed grows by at most one per weekday, so adding the shortfall never overshoots; the first weekday count
  // that holds ends on a working day.
  const need = Math.abs(n);
  const sign = n > 0 ? 1 : -1;
  let k = need;
  for (;;) {
    const d = addWeekdays(day, sign * k);
    const passed = Math.abs(workdayDiff(day, d, h));
    if (passed >= need) return d;
    k += need - passed;
  }
}
