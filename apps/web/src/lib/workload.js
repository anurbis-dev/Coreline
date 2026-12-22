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

/**
 * Where each row of a windowed grid starts, from the rows' heights: `offsets[i]` is row i's top, the last entry the
 * total height (ADR-0064 amendment of 2026-12-22: a whole studio has too many cells to draw at once).
 * @param {number[]} heights
 */
export function rowOffsets(heights) {
  const out = [0];
  for (const h of heights) out.push((out[out.length - 1] ?? 0) + h);
  return out;
}

/**
 * The rows to draw for a view from `top` to `top + height` (pixels from the first row), with `margin` rows more on
 * each side: `first` included, `last` excluded.
 * @param {number[]} offsets from `rowOffsets`
 * @param {number} top
 * @param {number} height
 * @param {number} margin
 */
export function windowRange(offsets, top, height, margin) {
  const rows = offsets.length - 1;
  // The last row starting at or above a position.
  const rowAt = (/** @type {number} */ y) => {
    let lo = 0;
    let hi = rows - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((offsets[mid] ?? 0) <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  if (rows <= 0) return { first: 0, last: 0 };
  return { first: Math.max(0, rowAt(top) - margin), last: Math.min(rows, rowAt(top + height) + 1 + margin) };
}

/** People a dashboard's heatmap draws at most (ADR-0074); the workload page shows them all. */
export const HEAT_PEOPLE = 100;

/**
 * Where a dashboard's heatmap leads: the workload page of the project (or the studio's), from the heatmap's first
 * week, with its number of weeks and its group, which the page keeps in its address.
 * @param {number | null} projectId
 * @param {{ from?: unknown, weeks?: unknown, group?: unknown }} read the heatmap's read body
 */
export function workloadHref(projectId, read) {
  const q = new URLSearchParams();
  if (typeof read.from === "string") q.set("from", mondayOf(read.from));
  if (typeof read.weeks === "number") q.set("weeks", String(read.weeks));
  if (typeof read.group === "number") q.set("group", String(read.group));
  const base = projectId === null ? "/workload" : `/projects/${projectId}/workload`;
  const query = q.toString();
  return query ? `${base}?${query}` : base;
}
