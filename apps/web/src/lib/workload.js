// The workload page (ADR-0064), the pure part: weeks as dates, and how full a cell is.

const DAY = 86_400_000;

/**
 * The Monday of a date's week, as YYYY-MM-DD (weeks start on Monday, as on the server).
 * @param {string} date YYYY-MM-DD
 */
export function mondayOf(date) {
  const d = new Date(`${date}T00:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - back * DAY).toISOString().slice(0, 10);
}

/**
 * A date some weeks later (or earlier, with a negative count).
 * @param {string} date YYYY-MM-DD
 * @param {number} weeks
 */
export function addWeeks(date, weeks) {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + weeks * 7 * DAY).toISOString().slice(0, 10);
}

/** Today in the viewer's time zone, as YYYY-MM-DD. @param {Date} [now] */
export function today(now = new Date()) {
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * How full a cell is, for its color: empty, light (under half), normal, full (90% and more), over.
 * @param {{ load: number | null, over: boolean, taskDays: number, booked: number }} cell
 * @returns {"empty" | "light" | "normal" | "full" | "over"}
 */
export function cellLevel(cell) {
  if (cell.over) return "over";
  if (cell.load === null || (cell.taskDays === 0 && cell.booked === 0)) return "empty";
  if (cell.load >= 0.9) return "full";
  return cell.load < 0.5 ? "light" : "normal";
}

/**
 * The people of the grid in groups, by the group's name (people without one last).
 * @template {{ group: { type: string, id: number } | null }} P
 * @param {P[]} people
 * @param {(id: number) => string} groupName
 * @returns {{ id: number | null, name: string, people: P[] }[]}
 */
export function groupPeople(people, groupName) {
  /** @type {Map<number | null, P[]>} */
  const by = new Map();
  for (const p of people) {
    const key = p.group?.id ?? null;
    by.set(key, [...(by.get(key) ?? []), p]);
  }
  return [...by]
    .map(([id, list]) => ({ id, name: id === null ? "" : groupName(id), people: list }))
    .sort((a, b) => (a.id === null ? 1 : b.id === null ? -1 : a.name.localeCompare(b.name)));
}
