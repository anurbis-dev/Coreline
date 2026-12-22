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
export function widgetReadBody(w: WidgetRead): Record<string, unknown> {
  if (w.display !== "kpi" || !Array.isArray(w.body.groupBy) || w.body.groupBy.length !== 1) return w.body;
  const g = w.body.groupBy[0] as unknown;
  if (g === null || typeof g !== "object") return w.body;
  const { field, bucket } = g as { field?: unknown; bucket?: unknown };
  if (typeof field !== "string" || typeof bucket !== "string") return w.body;
  const periods = { or: [0, -1].map((offset) => ({ field, op: "in_calendar", value: { unit: bucket, ...(offset ? { offset } : {}) } })) };
  return { ...w.body, filter: w.body.filter ? { and: [w.body.filter, periods] } : periods };
}
