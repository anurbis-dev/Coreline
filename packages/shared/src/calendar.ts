// The studio calendar (ADR-0064, ADR-0071): Monday to Friday are working days, no holidays yet. One implementation for
// the server (workload, scheduling), the web Gantt and the CLI, so all of them count working days the same way.
// Holidays can be added here later as a setting, and every user picks them up.
//
// Days are day numbers: days since 1970-01-01 (a Thursday), UTC.

/** The day of the week: 0 Sunday … 6 Saturday. */
export const weekday = (day: number): number => (((day + 4) % 7) + 7) % 7;

export const isWorkday = (day: number): boolean => {
  const w = weekday(day);
  return w >= 1 && w <= 5;
};

/** Working days from `from` to `to`, both included, counted without walking the days; 0 when `to` is before `from`. */
export function workdaysBetween(from: number, to: number): number {
  if (to < from) return 0;
  const days = to - from + 1;
  let count = Math.floor(days / 7) * 5;
  for (let d = from + Math.floor(days / 7) * 7; d <= to; d++) if (isWorkday(d)) count++;
  return count;
}

/**
 * Working days passed going from one day to another: positive later, negative earlier. Days that are not working days
 * are not counted, so from a Friday to the next Saturday is 0 and to the next Monday is 1.
 */
export function workdayDiff(from: number, to: number): number {
  return to >= from ? workdaysBetween(from + 1, to) : 0 - workdaysBetween(to, from - 1);
}

/**
 * A day moved by `n` working days; it lands on a working day. 0 leaves the day as it is. From a weekend, 1 is the
 * next Monday and -1 the Friday before.
 */
export function addWorkdays(day: number, n: number): number {
  if (!Number.isInteger(n) || n === 0) return day;
  const step = n > 0 ? 1 : -1;
  let left = Math.abs(n);
  let d = day;
  // Whole weeks at once: five working days are seven days from any day.
  if (left > 5) {
    const weeks = Math.floor((left - 1) / 5);
    // Step to a working day first, so a week from it is five working days on.
    while (!isWorkday(d)) d += step;
    if (d !== day) left--;
    d += step * weeks * 7;
    left -= weeks * 5;
  }
  while (left > 0) {
    d += step;
    if (isWorkday(d)) left--;
  }
  return d;
}
