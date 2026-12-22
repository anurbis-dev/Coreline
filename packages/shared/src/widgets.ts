// Dashboard widgets (ADR-0074), the part every client shares: the body a widget's read sends.

/** The few widget keys the read depends on. */
export interface WidgetRead {
  display: string;
  body: Record<string, unknown>;
}

/**
 * The body a widget's read sends. A KPI over a date bucket reads only this period and the previous one (relative
 * dates, resolved on the server in the read's zone), so its two groups are never cut off by the group limit. The web
 * client and the CLI both send this, so they show the same numbers.
 */
export function widgetReadBody(w: WidgetRead, today: string = localDate()): Record<string, unknown> {
  if (w.display === "workload") return workloadReadBody(w.body, today);
  if (w.display !== "kpi" || !Array.isArray(w.body.groupBy) || w.body.groupBy.length !== 1) return w.body;
  const g = w.body.groupBy[0] as unknown;
  if (g === null || typeof g !== "object") return w.body;
  const { field, bucket } = g as { field?: unknown; bucket?: unknown };
  if (typeof field !== "string" || typeof bucket !== "string") return w.body;
  const periods = { or: [0, -1].map((offset) => ({ field, op: "in_calendar", value: { unit: bucket, ...(offset ? { offset } : {}) } })) };
  return { ...w.body, filter: w.body.filter ? { and: [w.body.filter, periods] } : periods };
}

/** Today on this machine, as YYYY-MM-DD (the viewer's zone in a browser). */
function localDate(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(now.getFullYear()).padStart(4, "0")}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * A workload heatmap's read (ADR-0074): the stored `{ weeks, start?, group? }` as the grid's body. `from` is the day
 * `start` weeks from today; the server takes that day's Monday as the first week.
 */
export function workloadReadBody(body: Record<string, unknown>, today: string): Record<string, unknown> {
  const start = typeof body.start === "number" && Number.isInteger(body.start) ? body.start : 0;
  const day = new Date(`${today}T00:00:00Z`);
  const from = new Date(day.getTime() + start * 7 * 86_400_000).toISOString().slice(0, 10);
  return { from, weeks: body.weeks, ...(body.group !== undefined ? { group: body.group } : {}) };
}
