// Charts on the project overview (ADR-0063), the pure part: which fields a chart can group by and measure, the
// widget an administrator's choices make, the points an aggregate answer gives, and the condition one bar, slice or
// point adds to the grid it opens.

import { widgetReadBody } from "/shared/widgets.ts";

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

// ---------------------------------------------------------------------------------------------------------------------
// Dashboard displays (ADR-0074): KPI, bars by two groupings, donut, lines with series, burn-up / burn-down, pivot.
// Top N, "Others", sort, percent and cumulative values are worked out here from the aggregate's groups.

/**
 * @typedef {{ value: unknown, n: number | null, count: number }} Cell
 * @typedef {{ value: unknown, n: number | null, count: number, cells: Map<string, Cell> }} MatrixRow
 * @typedef {{ rows: MatrixRow[], series: Cell[], truncated: boolean }} Matrix
 * @typedef {{ sort?: string | undefined, top?: number, others?: boolean, order?: (value: unknown) => number, label?: (value: unknown) => string }} ArrangeOptions
 */

/** Every display this module draws from an aggregate. */
export const DASHBOARD_CHARTS = /** @type {const} */ (["bar", "pie", "line", "kpi", "pivot", "burnup", "burndown"]);
/** Series a line or a grouped bar draws before folding the rest into "Others". */
export const SERIES_LIMIT = 8;
/** Rows and columns a pivot table shows. */
export const PIVOT_ROWS = 50;
export const PIVOT_COLUMNS = 20;

/**
 * The key an aggregate's value comes back under, as the server names it.
 * @param {any} a
 */
export function aggregateKey(a) {
  return typeof a?.key === "string" ? a.key : a?.field ? `${a.field}:${a.op}` : String(a?.op ?? "count");
}

/**
 * A stable text key for a grouped value (choices, numbers, dates, link references, empty).
 * @param {unknown} v
 */
export function valueKey(v) {
  if (v === undefined) return "\u0000others";
  if (v && typeof v === "object" && "type" in v && "id" in v) return `${/** @type {any} */ (v).type}:${/** @type {any} */ (v).id}`;
  return v === null ? "\u0000null" : typeof v === "string" ? v : JSON.stringify(v);
}

/**
 * The groupings and measure of a chart widget.
 * @param {Widget} w
 * @returns {{ groups: { field: string, bucket: string | null }[], op: string, measure: string | null, key: string }}
 */
export function chartShape(w) {
  const list = Array.isArray(w.body.groupBy) ? w.body.groupBy : [];
  const groups = list.map((/** @type {any} */ g) => ({ field: typeof g === "string" ? g : String(g?.field ?? ""), bucket: typeof g?.bucket === "string" ? g.bucket : null }));
  const a = Array.isArray(w.body.aggregates) ? w.body.aggregates[0] : null;
  return { groups, op: typeof a?.op === "string" ? a.op : "count", measure: typeof a?.field === "string" ? a.field : null, key: aggregateKey(a) };
}

/**
 * The measure of one aggregate group (or of the whole answer): its value, the count for a count.
 * @param {any} g
 * @param {string} key
 * @param {string} op
 * @returns {number | null}
 */
function measureOf(g, key, op) {
  const v = g?.values && typeof g.values === "object" ? g.values[key] : undefined;
  if (typeof v === "number") return v;
  return op === "count" && typeof g?.count === "number" ? g.count : null;
}

/**
 * Measures folded together: counts and sums add up, a minimum or maximum is the smallest or largest, an average is
 * weighted by the records each covers.
 * @param {string} op
 * @param {{ n: number | null, count: number }[]} parts
 * @returns {number | null}
 */
export function combine(op, parts) {
  const known = parts.filter((p) => typeof p.n === "number");
  if (!known.length) return op === "count" || op === "sum" ? (parts.length ? 0 : null) : null;
  const ns = known.map((p) => /** @type {number} */ (p.n));
  if (op === "min") return Math.min(...ns);
  if (op === "max") return Math.max(...ns);
  if (op === "avg") {
    const weight = known.reduce((s, p) => s + p.count, 0);
    return weight > 0 ? known.reduce((s, p) => s + /** @type {number} */ (p.n) * p.count, 0) / weight : null;
  }
  return ns.reduce((s, n) => s + n, 0);
}

/**
 * The groups of a two-level aggregate as rows (first grouping) of cells (second grouping); a one-level answer gives
 * rows without cells. Rows carry the server's own measure of the row; each series' measure is folded from its cells.
 * @param {any} body
 * @param {Widget} w
 * @returns {Matrix}
 */
export function chartMatrix(body, w) {
  const { key, op } = chartShape(w);
  const groups = Array.isArray(body?.groups) ? body.groups : [];
  /** @type {Map<string, MatrixRow>} */
  const rows = new Map();
  /** @type {Map<string, Cell[]>} */
  const bySeries = new Map();
  /** @type {Map<string, unknown>} */
  const seriesValue = new Map();
  for (const g of groups) {
    if (!Array.isArray(g?.by) || g.by.length < 1) continue;
    const count = typeof g.count === "number" ? g.count : 0;
    const rk = valueKey(g.by[0]);
    if (g.by.length === 1) {
      const row = rows.get(rk);
      if (row) Object.assign(row, { n: measureOf(g, key, op), count });
      else rows.set(rk, { value: g.by[0], n: measureOf(g, key, op), count, cells: new Map() });
      continue;
    }
    if (g.by.length !== 2) continue;
    let row = rows.get(rk);
    if (!row) rows.set(rk, (row = { value: g.by[0], n: null, count: 0, cells: new Map() }));
    const sk = valueKey(g.by[1]);
    const cell = { value: g.by[1], n: measureOf(g, key, op), count };
    row.cells.set(sk, cell);
    if (!bySeries.has(sk)) bySeries.set(sk, []);
    /** @type {Cell[]} */ (bySeries.get(sk)).push(cell);
    seriesValue.set(sk, g.by[1]);
  }
  const series = [...bySeries.entries()].map(([sk, cells]) => ({ value: seriesValue.get(sk), n: combine(op, cells), count: cells.reduce((s, c) => s + c.count, 0) }));
  return { rows: [...rows.values()], series, truncated: Boolean(body?.truncated) };
}

/**
 * Points sorted and cut to the top N (ADR-0074 options): the N largest are kept, then sorted as asked; with `others`
 * the rest fold into one point whose value is `undefined`. Without a sort, points keep the order they came in
 * (`order`: a choice field's own list order when given).
 * @template {{ value: unknown, n: number | null, count: number }} P
 * @param {P[]} points
 * @param {string} op
 * @param {ArrangeOptions} [opts]
 * @returns {Array<P | Cell>}
 */
export function arrange(points, op, opts = {}) {
  const big = (/** @type {{ n: number | null }} */ a, /** @type {{ n: number | null }} */ b) => (b.n ?? -Infinity) - (a.n ?? -Infinity);
  /** @type {Array<P | Cell>} */
  let kept = points;
  /** @type {Cell | null} */
  let rest = null;
  if (opts.top && points.length > opts.top) {
    const ranked = [...points].sort(big);
    const top = new Set(ranked.slice(0, opts.top));
    kept = points.filter((p) => top.has(p));
    if (opts.others !== false) {
      const left = ranked.slice(opts.top);
      rest = { value: undefined, n: combine(op, left), count: left.reduce((s, p) => s + p.count, 0) };
    }
  }
  const sort = opts.sort ?? (opts.order ? "order" : null);
  if (sort === "value_desc") kept = [...kept].sort(big);
  else if (sort === "value_asc") kept = [...kept].sort((a, b) => (a.n ?? Infinity) - (b.n ?? Infinity));
  else if (sort === "label") {
    // By the text a reader sees (a choice's label, a record's name); date buckets and plain values by themselves.
    const text = opts.label ?? ((/** @type {unknown} */ v) => valueKey(v));
    kept = [...kept].sort((a, b) => text(a.value).localeCompare(text(b.value), undefined, { numeric: true }));
  }
  else if (sort === "order" && opts.order) {
    const at = opts.order;
    kept = [...kept].sort((a, b) => at(a.value) - at(b.value));
  }
  return rest ? [...kept, rest] : kept;
}

/**
 * Bars of a two-grouping chart laid out on one scale (0–1): stacked segments side by side in a bar, or grouped bars
 * one per series; with `percent` every bar is its own whole (stacked: each segment its share of the bar; grouped: each
 * series' share of the category).
 * @param {MatrixRow[]} rows
 * @param {string[]} seriesKeys the series in drawing order (an "Others" key folds every series not listed)
 * @param {string} op
 * @param {{ stacked?: boolean, percent?: boolean }} opts
 * @returns {{ row: MatrixRow, total: number | null, parts: { key: string, n: number | null, start: number, size: number, share: number }[] }[]}
 */
export function barLayout(rows, seriesKeys, op, opts) {
  const othersKey = valueKey(undefined);
  const listed = new Set(seriesKeys);
  const partsOf = (/** @type {MatrixRow} */ row) =>
    seriesKeys.map((k) => {
      if (k !== othersKey) return { key: k, n: row.cells.get(k)?.n ?? null, count: row.cells.get(k)?.count ?? 0 };
      const left = [...row.cells.entries()].filter(([sk]) => !listed.has(sk)).map(([, c]) => c);
      return { key: k, n: left.length ? combine(op, left) : null, count: left.reduce((s, c) => s + c.count, 0) };
    });
  const all = rows.map((row) => ({ row, parts: partsOf(row) }));
  const sumOf = (/** @type {{ n: number | null }[]} */ ps) => ps.reduce((s, p) => s + Math.max(0, p.n ?? 0), 0);
  const scale = opts.percent ? 1 : Math.max(0, ...all.map(({ parts }) => (opts.stacked ? sumOf(parts) : Math.max(0, ...parts.map((p) => p.n ?? 0)))));
  return all.map(({ row, parts }) => {
    const whole = sumOf(parts);
    let at = 0;
    return {
      row,
      total: opts.stacked ? whole : null,
      parts: parts.map((p) => {
        const v = Math.max(0, p.n ?? 0);
        const share = whole > 0 ? v / whole : 0;
        const size = opts.percent ? share : scale > 0 ? v / scale : 0;
        const part = { key: p.key, n: p.n, start: opts.stacked ? at : 0, size, share };
        at += size;
        return part;
      }),
    };
  });
}

/**
 * Running totals of a series; a point without a value keeps the total so far.
 * @param {(number | null)[]} ns
 * @returns {(number | null)[]}
 */
export function cumulative(ns) {
  let sum = 0;
  let started = false;
  return ns.map((n) => {
    if (typeof n === "number") {
      sum += n;
      started = true;
    }
    return started ? sum : null;
  });
}

/**
 * The dates of a line from the first bucket to the last, empty buckets filled in (up to `LINE_POINTS`; a longer range
 * keeps only the buckets that exist).
 * @param {string[]} dates bucket starts, `YYYY-MM-DD`
 * @param {string} bucket
 * @returns {string[]}
 */
export function dateAxis(dates, bucket) {
  const sorted = [...new Set(dates.filter((d) => DAY.test(d)))].sort();
  if (sorted.length < 2) return sorted;
  /** @type {string[]} */
  const out = [];
  const last = /** @type {string} */ (sorted[sorted.length - 1]);
  for (let d = /** @type {string} */ (sorted[0]); d <= last; d = nextBucket(d, bucket)) {
    if (out.length >= LINE_POINTS) return sorted;
    out.push(d);
  }
  return out;
}

/**
 * The lines of a chart over date buckets: one line, or one per series (the largest `top`, the rest as "Others" for
 * counts and sums). Counts and sums fill the empty buckets between the first and the last with 0; an average,
 * minimum or maximum has no value there, so its axis is the buckets that exist (the line stays joined). A series
 * missing from a bucket has no value. `cumulative` turns each line into its running total.
 * @param {any} body
 * @param {Widget} w
 * @param {{ top?: number, others?: boolean, cumulative?: boolean }} [opts]
 * @returns {{ dates: string[], lines: { value: unknown, key: string, ns: (number | null)[] }[] }}
 */
export function lineSeries(body, w, opts = {}) {
  const { groups, op } = chartShape(w);
  const bucket = groups[0]?.bucket ?? "week";
  const m = chartMatrix(body, w);
  const dated = m.rows.filter((r) => typeof r.value === "string" && DAY.test(r.value));
  const additive = op === "count" || op === "sum";
  const starts = dated.map((r) => /** @type {string} */ (r.value));
  const dates = additive ? dateAxis(starts, bucket) : [...new Set(starts)].sort();
  const at = new Map(dated.map((r) => [r.value, r]));
  const empty = additive ? 0 : null;
  const finish = (/** @type {(number | null)[]} */ ns) => (opts.cumulative ? cumulative(ns) : ns);
  if (groups.length < 2) return { dates, lines: [{ value: null, key: "", ns: finish(dates.map((d) => at.get(d)?.n ?? empty)) }] };
  const ranked = arrange(m.series, op, { top: opts.top ?? SERIES_LIMIT, others: additive && opts.others !== false, sort: "value_desc" });
  const listed = new Set(ranked.filter((s) => s.value !== undefined).map((s) => valueKey(s.value)));
  const lines = ranked.map((s) => {
    const key = valueKey(s.value);
    const ns = dates.map((d) => {
      const row = at.get(d);
      if (!row) return empty;
      if (s.value !== undefined) return row.cells.get(key)?.n ?? empty;
      const left = [...row.cells.entries()].filter(([k]) => !listed.has(k)).map(([, c]) => c);
      return left.length ? combine(op, left) : empty;
    });
    return { value: s.value, key, ns: finish(ns) };
  });
  return { dates, lines };
}

/**
 * The first day of the bucket holding `day` (weeks start on Monday, as the server's buckets do).
 * @param {string} day `YYYY-MM-DD`
 * @param {string} bucket
 */
export function bucketStart(day, bucket) {
  const d = new Date(`${day}T00:00:00Z`);
  if (bucket === "week") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  else if (bucket === "month") d.setUTCDate(1);
  else if (bucket === "year") d.setUTCMonth(0, 1);
  return d.toISOString().slice(0, 10);
}

/**
 * The start of the bucket before the one starting at `start`.
 * @param {string} start
 * @param {string} bucket
 */
export function previousBucket(start, bucket) {
  const d = new Date(`${start}T00:00:00Z`);
  if (bucket === "month") d.setUTCMonth(d.getUTCMonth() - 1);
  else if (bucket === "year") d.setUTCFullYear(d.getUTCFullYear() - 1);
  else d.setUTCDate(d.getUTCDate() - (bucket === "week" ? 7 : 1));
  return d.toISOString().slice(0, 10);
}

/**
 * The body a widget's read sends (shared with the CLI): a KPI over a date bucket reads only its two periods.
 * @param {Widget} w
 * @returns {Record<string, unknown>}
 */
export function readBodyOf(w) {
  return widgetReadBody(w);
}

/**
 * A KPI's number: the whole measure, or, over a date bucket, this period's against the previous one's.
 * @param {any} body
 * @param {Widget} w
 * @param {string} today `YYYY-MM-DD` in the viewer's zone
 * @returns {{ value: number | null, previous: number | null, change: number | null, ratio: number | null, period: string | null }}
 */
export function kpiValue(body, w, today) {
  const { groups, key, op } = chartShape(w);
  const bucket = groups[0]?.bucket;
  if (!bucket) return { value: measureOf(body, key, op), previous: null, change: null, ratio: null, period: null };
  const now = bucketStart(today, bucket);
  const before = previousBucket(now, bucket);
  const rows = chartMatrix(body, w).rows;
  const at = (/** @type {string} */ d) => {
    const r = rows.find((x) => x.value === d);
    return r ? r.n : op === "count" || op === "sum" ? 0 : null;
  };
  const value = at(now);
  const previous = at(before);
  const change = value !== null && previous !== null ? value - previous : null;
  const ratio = change !== null && previous ? change / Math.abs(/** @type {number} */ (previous)) : null;
  return { value, previous, change, ratio, period: now };
}

/**
 * A burn-up or burn-down chart from records as they are now (ADR-0074): the scope is every record the widget counts;
 * a record is done in the bucket of its "done on" date, and, when the widget has a percent of done values, only that
 * share of the bucket's records is done. Burn-up gives the scope and the cumulative done; burn-down what remains.
 * @param {any} body
 * @param {Widget} w
 * @returns {{ dates: string[], scope: number, done: number[], remaining: number[], truncated: boolean }}
 */
export function burnSeries(body, w) {
  const { groups } = chartShape(w);
  const bucket = groups[0]?.bucket ?? "week";
  const doneAgg = Array.isArray(w.body.aggregates) ? w.body.aggregates[1] : undefined;
  const doneKey = doneAgg ? aggregateKey(doneAgg) : null;
  const list = Array.isArray(body?.groups) ? body.groups : [];
  /** @type {Map<string, number>} */
  const doneAt = new Map();
  for (const g of list) {
    if (!Array.isArray(g?.by) || g.by.length !== 1 || typeof g.by[0] !== "string" || !DAY.test(g.by[0])) continue;
    const count = typeof g.count === "number" ? g.count : 0;
    const pct = doneKey ? g.values?.[doneKey] : 100;
    doneAt.set(g.by[0], typeof pct === "number" ? Math.round((count * pct) / 100) : 0);
  }
  const dates = dateAxis([...doneAt.keys()], bucket);
  const scope = typeof body?.count === "number" ? body.count : 0;
  const done = /** @type {number[]} */ (cumulative(dates.map((d) => doneAt.get(d) ?? 0)));
  // Cut buckets (the group limit) are the latest ones: the chart then stops short, and says so.
  return { dates, scope, done, remaining: done.map((n) => scope - n), truncated: Boolean(body?.truncated) };
}

/**
 * A pivot table: rows by the first grouping, columns by the second, the measure in each cell; row totals are the
 * server's, column totals are folded from the cells (an average weighted by records), the grand total the server's.
 * Rows and columns are put in order first, then cut to `PIVOT_ROWS` and `PIVOT_COLUMNS`.
 * @param {any} body
 * @param {Widget} w
 * @param {{ rows?: ArrangeOptions, columns?: ArrangeOptions }} [order]
 * @returns {{ rows: MatrixRow[], columns: Cell[], grand: number | null, cut: boolean }}
 */
export function pivotTable(body, w, order = {}) {
  const { key, op } = chartShape(w);
  const m = chartMatrix(body, w);
  const rows = /** @type {MatrixRow[]} */ (arrange(m.rows, op, order.rows)).slice(0, PIVOT_ROWS);
  const columns = arrange(m.series, op, order.columns).slice(0, PIVOT_COLUMNS);
  return { rows, columns, grand: measureOf(body, key, op), cut: m.truncated || m.rows.length > rows.length || m.series.length > columns.length };
}

/**
 * A value's colour (ADR-0074): the widget's override for it, else its choice's own, else the next series slot.
 * @param {unknown} value
 * @param {number} i its place among the values drawn
 * @param {string | null} own a status or choice colour
 * @param {Record<string, unknown> | undefined} overrides `options.colors`
 */
export function colorOf(value, i, own, overrides) {
  const o = overrides?.[valueKey(value)];
  if (typeof o === "string" && /^#[0-9a-fA-F]{6}$/.test(o)) return o;
  if (value === undefined) return "var(--ct-text-muted)";
  return own ?? `var(--ct-series-${(i % 8) + 1})`;
}

/**
 * The points of a line as a closed area down to the baseline, one shape per unbroken run.
 * @param {(number | null)[]} ns
 * @param {number} width
 * @param {number} height
 * @param {number} max
 */
export function areaPath(ns, width, height, max) {
  const step = ns.length > 1 ? width / (ns.length - 1) : 0;
  const xOf = (/** @type {number} */ i) => (ns.length > 1 ? i * step : width / 2);
  const yOf = (/** @type {number} */ n) => (max > 0 ? height - (Math.max(0, n) / max) * height : height);
  let d = "";
  /** @type {number | null} */
  let from = null;
  const close = (/** @type {number} */ to) => {
    if (from !== null) d += `L${round(xOf(to))} ${round(height)}L${round(xOf(from))} ${round(height)}Z`;
    from = null;
  };
  for (const [i, n] of ns.entries()) {
    if (typeof n !== "number") {
      close(i - 1);
      continue;
    }
    d += `${from === null ? "M" : "L"}${round(xOf(i))} ${round(yOf(n))}`;
    if (from === null) from = i;
  }
  close(ns.length - 1);
  return d;
}
