// Charts on the project overview (ADR-0063), the pure part: which fields a chart can group by and measure, the
// widget an administrator's choices make, the points an aggregate answer gives, and the condition one bar, slice or
// point adds to the grid it opens.

/**
 * @typedef {import("./overview.js").Widget} Widget
 * @typedef {{ key: string, type: string, label: string, filterable?: boolean, enabled?: boolean, computed?: boolean }} ChartField
 * @typedef {"bar" | "pie" | "line"} ChartDisplay
 * @typedef {"count" | "sum" | "avg"} ChartOp
 * @typedef {"day" | "week" | "month"} ChartBucket
 * @typedef {{ display: ChartDisplay, type: string, field: string, bucket?: ChartBucket, op: ChartOp, measure?: string, title?: string }} ChartChoice
 * @typedef {{ value: unknown, n: number | null }} ChartPoint
 */

export const CHART_DISPLAYS = /** @type {const} */ (["bar", "pie", "line"]);
export const CHART_OPS = /** @type {const} */ (["count", "sum", "avg"]);
export const CHART_BUCKETS = /** @type {const} */ (["day", "week", "month"]);
/** A pie shows this many slices; the rest are one "other" slice. */
export const PIE_SLICES = 8;
/** A bar chart shows at most this many bars, the largest. */
export const BAR_LIMIT = 30;
/** A line chart fills empty buckets up to this many points; a longer range is drawn from the buckets that exist. */
export const LINE_POINTS = 400;

const CATEGORY = new Set(["enum", "status", "checkbox", "entity", "multi_enum", "tags", "multi_entity"]);
const LISTS = new Set(["multi_enum", "tags", "multi_entity"]);
const DATES = new Set(["date", "datetime"]);
const MEASURES = new Set(["number", "percent", "currency", "duration"]);

/** The key a chart's measure is returned under. */
const KEY = "m";

/**
 * Fields a chart can group by: choices, checkboxes, links and lists for bars and pies, dates for a line.
 * @param {ChartField[]} fields
 * @param {ChartDisplay} display
 */
export function groupFields(fields, display) {
  // A query field is not stored, so not a fast filter, but it groups by the reader's own values (ADR-0070).
  return fields.filter((f) => (f.filterable !== false || f.computed) && f.enabled !== false && (display === "line" ? DATES.has(f.type) : CATEGORY.has(f.type)));
}

/**
 * Number fields a chart can sum or average.
 * @param {ChartField[]} fields
 */
export function measureFields(fields) {
  return fields.filter((f) => f.enabled !== false && MEASURES.has(f.type));
}

/**
 * A key not yet used by `widgets`, from `base`.
 * @param {{ key: string }[]} widgets
 * @param {string} [base]
 */
export function newKey(widgets, base = "chart") {
  const used = new Set(widgets.map((w) => w.key));
  const clean = base.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^[^a-z]+/, "").slice(0, 30) || "chart";
  if (!used.has(clean)) return clean;
  for (let i = 2; ; i++) if (!used.has(`${clean}_${i}`)) return `${clean}_${i}`;
}

/**
 * The overview widget for a chart: an aggregate grouped by one field and measured once; clicks open the type's grid.
 * @param {ChartChoice} c
 * @param {string} key
 * @returns {Widget}
 */
export function chartWidget(c, key) {
  const group = c.display === "line" ? { field: c.field, bucket: c.bucket ?? "week" } : c.field;
  const measure = c.op === "count" ? { key: KEY, op: "count" } : { key: KEY, op: c.op, field: c.measure };
  const title = c.title?.trim();
  return {
    key,
    display: c.display,
    read: "aggregate",
    type: c.type,
    ...(title ? { title: title.slice(0, 80) } : {}),
    // Counted values come largest first from the server; sums and averages are sorted here, from every group.
    body: { type: c.type, groupBy: [group], aggregates: [measure], ...(c.display === "line" ? {} : c.op === "count" ? { order: "count", limit: c.display === "bar" ? BAR_LIMIT : 100 } : { limit: 1000 }) },
  };
}

/**
 * What a chart widget groups by and measures, read back from its body.
 * @param {Widget} w
 * @returns {{ field: string | null, bucket: string | null, op: string, measure: string | null }}
 */
export function chartSpec(w) {
  const g = Array.isArray(w.body.groupBy) ? w.body.groupBy[0] : null;
  const a = Array.isArray(w.body.aggregates) ? w.body.aggregates[0] : null;
  return {
    field: typeof g === "string" ? g : typeof g?.field === "string" ? g.field : null,
    bucket: typeof g === "object" && g && typeof g.bucket === "string" ? g.bucket : null,
    op: typeof a?.op === "string" ? a.op : "count",
    measure: typeof a?.field === "string" ? a.field : null,
  };
}

/**
 * The points of an aggregate answer: one per group, its value and measure (null when nothing was measured, such as
 * an average over empty values).
 * @param {any} body
 * @param {Widget} w
 * @returns {ChartPoint[]}
 */
export function chartPoints(body, w) {
  const groups = Array.isArray(body?.groups) ? body.groups : [];
  const a = Array.isArray(w.body.aggregates) ? w.body.aggregates[0] : null;
  const key = typeof a?.key === "string" ? a.key : a?.field ? `${a.field}:${a.op}` : String(a?.op ?? "count");
  return groups
    .filter((/** @type {any} */ g) => Array.isArray(g?.by) && g.by.length === 1)
    .map((/** @type {any} */ g) => {
      const v = g.values && typeof g.values === "object" ? g.values[key] : undefined;
      const n = typeof v === "number" ? v : a?.op === "count" && typeof g.count === "number" ? g.count : null;
      return { value: g.by[0], n };
    });
}

/**
 * A pie's slices: the largest first, those past `max - 1` folded into one "other" slice (value `undefined`).
 * @param {ChartPoint[]} points
 * @param {number} [max]
 * @returns {ChartPoint[]}
 */
export function pieSlices(points, max = PIE_SLICES) {
  const sorted = points.filter((p) => typeof p.n === "number" && p.n > 0).sort((a, b) => /** @type {number} */ (b.n) - /** @type {number} */ (a.n));
  if (sorted.length <= max) return sorted;
  const rest = sorted.slice(max - 1).reduce((n, p) => n + /** @type {number} */ (p.n), 0);
  return [...sorted.slice(0, max - 1), { value: undefined, n: rest }];
}

/**
 * The start of the next bucket after `date` (`YYYY-MM-DD`).
 * @param {string} date
 * @param {string} bucket
 */
export function nextBucket(date, bucket) {
  const d = new Date(`${date}T00:00:00Z`);
  if (bucket === "month") d.setUTCMonth(d.getUTCMonth() + 1);
  else if (bucket === "year") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCDate(d.getUTCDate() + (bucket === "week" ? 7 : 1));
  return d.toISOString().slice(0, 10);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A line's points in date order, records without a date left out. Counts and sums are 0 in a bucket with no records,
 * so the empty buckets between the first and the last are filled (up to `LINE_POINTS`); an average has no value there.
 * @param {ChartPoint[]} points
 * @param {string} bucket
 * @param {string} op
 * @returns {ChartPoint[]}
 */
export function linePoints(points, bucket, op) {
  const dated = points.filter((p) => typeof p.value === "string" && DAY.test(p.value)).sort((a, b) => String(a.value).localeCompare(String(b.value)));
  if (op === "avg" || dated.length < 2) return dated;
  const at = new Map(dated.map((p) => [p.value, p.n]));
  /** @type {ChartPoint[]} */
  const out = [];
  const last = String(dated[dated.length - 1]?.value);
  for (let d = String(dated[0]?.value); d <= last; d = nextBucket(d, bucket)) {
    if (out.length >= LINE_POINTS) return dated;
    out.push({ value: d, n: at.get(d) ?? 0 });
  }
  return out;
}

/**
 * The condition one bar, slice or point adds to the grid it opens, or null when it cannot be said in a filter (the
 * "other" slice; a date-time bucket, whose edges are in the viewer's zone).
 * @param {ChartField | null} field
 * @param {unknown} value
 * @param {{ bucket?: string | null }} [opts]
 * @returns {unknown}
 */
export function pointFilter(field, value, opts = {}) {
  if (!field || value === undefined) return null;
  if (value === null) return { field: field.key, op: "is_null" };
  if (opts.bucket) {
    if (field.type !== "date" || typeof value !== "string" || !DAY.test(value)) return null;
    return {
      and: [
        { field: field.key, op: "gte", value },
        { field: field.key, op: "lt", value: nextBucket(value, opts.bucket) },
      ],
    };
  }
  if (LISTS.has(field.type)) return { field: field.key, op: "contains", value };
  return { field: field.key, op: "is", value };
}

/**
 * The points of a line as an SVG path in a `width` × `height` box, the lowest value 0 at the bottom; points without
 * a value break the line.
 * @param {ChartPoint[]} points
 * @param {number} width
 * @param {number} height
 * @param {number} max
 */
export function linePath(points, width, height, max) {
  const step = points.length > 1 ? width / (points.length - 1) : 0;
  let d = "";
  let pen = false;
  for (const [i, p] of points.entries()) {
    if (typeof p.n !== "number") {
      pen = false;
      continue;
    }
    const x = points.length > 1 ? i * step : width / 2;
    const y = max > 0 ? height - (Math.max(0, p.n) / max) * height : height;
    d += `${pen ? "L" : "M"}${round(x)} ${round(y)}`;
    pen = true;
  }
  return d;
}

/** @param {number} n */
const round = (n) => Math.round(n * 10) / 10;
