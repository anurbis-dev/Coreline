// My Tasks groups (plan A4): Overdue, Today, This week, Later, No date, by the task's due date in the viewer's own
// calendar. The pure part: which group a date falls in, and the list's entries with a heading before each group.

/** Groups in the order they are shown. */
export const GROUPS = /** @type {const} */ (["overdue", "today", "week", "later", "none"]);
/** @typedef {(typeof GROUPS)[number]} Group */
/** @typedef {{ id: number } | { group: Group, count: number }} Entry a task, or the heading of a group */

/** @param {Date} d */
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Today and the last day of this week (Monday to Sunday, as the server's calendar weeks, ADR-0006), as YYYY-MM-DD in
 * the viewer's own time zone.
 * @param {Date} [now]
 */
export function calendar(now = new Date()) {
  const end = new Date(now);
  end.setDate(now.getDate() + ((7 - now.getDay()) % 7));
  return { today: isoDay(now), weekEnd: isoDay(end) };
}

/**
 * The group of a due date: a date ("2026-12-08") or a date-time (its day where the viewer is).
 * @param {unknown} due
 * @param {{ today: string, weekEnd: string }} cal
 * @returns {Group}
 */
export function groupOf(due, cal) {
  if (typeof due !== "string" || !due) return "none";
  const day = /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : Number.isNaN(Date.parse(due)) ? null : isoDay(new Date(due));
  if (!day) return "none";
  if (day < cal.today) return "overdue";
  if (day === cal.today) return "today";
  if (day <= cal.weekEnd) return "week";
  return "later";
}

/**
 * The list's entries: each non-empty group's heading, then its tasks in the order given.
 * @param {number[]} ids tasks, in the view's order
 * @param {(id: number) => unknown} dueOf
 * @param {{ today: string, weekEnd: string }} cal
 * @returns {Entry[]}
 */
export function groupedEntries(ids, dueOf, cal) {
  /** @type {Map<Group, number[]>} */
  const by = new Map(GROUPS.map((g) => [g, []]));
  for (const id of ids) by.get(groupOf(dueOf(id), cal))?.push(id);
  /** @type {Entry[]} */
  const out = [];
  for (const g of GROUPS) {
    const list = /** @type {number[]} */ (by.get(g));
    if (!list.length) continue;
    out.push({ group: g, count: list.length });
    for (const id of list) out.push({ id });
  }
  return out;
}
