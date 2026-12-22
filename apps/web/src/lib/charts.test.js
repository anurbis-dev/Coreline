import { test } from "node:test";
import assert from "node:assert/strict";
import { chartPoints, chartSpec, chartWidget, groupFields, linePath, linePoints, measureFields, newKey, nextBucket, pieSlices, pointFilter } from "./charts.js";

const fields = [
  { key: "status", type: "status", label: "Status" },
  { key: "tags", type: "tags", label: "Tags" },
  { key: "due", type: "date", label: "Due" },
  { key: "made", type: "datetime", label: "Made" },
  { key: "cost", type: "currency", label: "Cost" },
  { key: "notes", type: "longtext", label: "Notes" },
  { key: "hidden", type: "enum", label: "Off", enabled: false },
];

test("fields a chart groups by and measures", () => {
  assert.deepEqual(groupFields(fields, "bar").map((f) => f.key), ["status", "tags"]);
  assert.deepEqual(groupFields(fields, "line").map((f) => f.key), ["due", "made"]);
  assert.deepEqual(measureFields(fields).map((f) => f.key), ["cost"]);
});

test("a chart widget, and its choices read back", () => {
  const bar = chartWidget({ display: "bar", type: "shot", field: "status", op: "count", title: " By status " }, "chart");
  assert.deepEqual(bar, { key: "chart", display: "bar", read: "aggregate", type: "shot", title: "By status", body: { type: "shot", groupBy: ["status"], aggregates: [{ key: "m", op: "count" }], order: "count", limit: 30 } });
  const line = chartWidget({ display: "line", type: "shot", field: "due", bucket: "month", op: "sum", measure: "cost" }, "c2");
  assert.deepEqual(line.body, { type: "shot", groupBy: [{ field: "due", bucket: "month" }], aggregates: [{ key: "m", op: "sum", field: "cost" }] });
  assert.deepEqual(chartWidget({ display: "bar", type: "shot", field: "status", op: "sum", measure: "cost" }, "c3").body, { type: "shot", groupBy: ["status"], aggregates: [{ key: "m", op: "sum", field: "cost" }], limit: 1000 });
  assert.equal(line.title, undefined);
  assert.deepEqual(chartSpec(line), { field: "due", bucket: "month", op: "sum", measure: "cost" });
  assert.deepEqual(chartSpec(bar), { field: "status", bucket: null, op: "count", measure: null });
});

test("unused keys", () => {
  assert.equal(newKey([{ key: "chart" }, { key: "chart_2" }]), "chart_3");
  assert.equal(newKey([], "Shots by Status!"), "shots_by_status_");
  assert.equal(newKey([], "123"), "chart");
});

test("points from an aggregate answer", () => {
  const w = chartWidget({ display: "bar", type: "shot", field: "status", op: "avg", measure: "cost" }, "c");
  const body = { groups: [{ by: ["ip"], count: 2, values: { m: 5 } }, { by: [null], count: 1, values: { m: null } }, { by: ["a", "b"], count: 1, values: {} }] };
  assert.deepEqual(chartPoints(body, w), [{ value: "ip", n: 5 }, { value: null, n: null }]);
  assert.deepEqual(chartPoints(null, w), []);
});

test("pie slices fold the rest into one", () => {
  const points = Array.from({ length: 10 }, (_, i) => ({ value: `v${i}`, n: 10 - i }));
  const slices = pieSlices([...points, { value: "zero", n: 0 }], 4);
  assert.deepEqual(slices, [{ value: "v0", n: 10 }, { value: "v1", n: 9 }, { value: "v2", n: 8 }, { value: undefined, n: 7 + 6 + 5 + 4 + 3 + 2 + 1 }]);
});

test("line points in date order, empty buckets filled for counts", () => {
  assert.equal(nextBucket("2026-12-28", "week"), "2027-01-04");
  assert.equal(nextBucket("2026-12-01", "month"), "2027-01-01");
  const pts = [{ value: "2026-01-15", n: 2 }, { value: null, n: 4 }, { value: "2026-01-13", n: 1 }];
  assert.deepEqual(linePoints(pts, "day", "count"), [{ value: "2026-01-13", n: 1 }, { value: "2026-01-14", n: 0 }, { value: "2026-01-15", n: 2 }]);
  assert.deepEqual(linePoints(pts, "day", "avg"), [{ value: "2026-01-13", n: 1 }, { value: "2026-01-15", n: 2 }]);
  assert.equal(linePoints([{ value: "2000-01-01", n: 1 }, { value: "2026-01-01", n: 1 }], "day", "count").length, 2, "too long to fill");
});

test("what a click adds to the grid's filter", () => {
  const [status, tags, due, made] = fields;
  assert.deepEqual(pointFilter(status ?? null, "ip"), { field: "status", op: "is", value: "ip" });
  assert.deepEqual(pointFilter(status ?? null, null), { field: "status", op: "is_null" });
  assert.equal(pointFilter(status ?? null, undefined), null, "the other slice");
  assert.deepEqual(pointFilter(tags ?? null, "hero"), { field: "tags", op: "contains", value: "hero" });
  assert.deepEqual(pointFilter(due ?? null, "2026-02-01", { bucket: "month" }), { and: [{ field: "due", op: "gte", value: "2026-02-01" }, { field: "due", op: "lt", value: "2026-03-01" }] });
  assert.equal(pointFilter(made ?? null, "2026-02-01", { bucket: "month" }), null);
});

test("a line path breaks at points without a value", () => {
  assert.equal(linePath([{ value: "a", n: 0 }, { value: "b", n: 10 }, { value: "c", n: null }, { value: "d", n: 5 }], 300, 100, 10), "M0 100L100 0M300 50");
  assert.equal(linePath([{ value: "a", n: 3 }], 300, 100, 3), "M150 0");
});

// Dashboard displays (ADR-0074).
import { areaPath, arrange, barLayout, bucketStart, burnSeries, chartMatrix, colorOf, combine, cumulative, dateAxis, kpiValue, lineSeries, pivotTable, previousBucket, readBodyOf, valueKey } from "./charts.js";

/** @param {string} display @param {unknown[]} groupBy @param {unknown[]} [aggregates] */
const widget = (display, groupBy, aggregates = [{ key: "m", op: "count" }]) => ({ key: "w", display, read: "aggregate", type: "shot", body: { type: "shot", groupBy, aggregates } });

test("measures fold by their kind", () => {
  const parts = [
    { n: 2, count: 1 },
    { n: 6, count: 3 },
    { n: null, count: 2 },
  ];
  assert.equal(combine("count", parts), 8);
  assert.equal(combine("sum", parts), 8);
  assert.equal(combine("min", parts), 2);
  assert.equal(combine("max", parts), 6);
  assert.equal(combine("avg", parts), 5, "weighted by records: (2·1 + 6·3) / 4");
  assert.equal(combine("avg", [{ n: null, count: 1 }]), null);
  assert.equal(combine("sum", [{ n: null, count: 1 }]), 0);
  assert.equal(combine("sum", []), null);
});

const twoLevels = {
  count: 10,
  values: { m: 10 },
  truncated: false,
  groups: [
    { by: ["ip"], count: 6, values: { m: 6 } },
    { by: ["fin"], count: 4, values: { m: 4 } },
    { by: ["ip", "seq1"], count: 4, values: { m: 4 } },
    { by: ["ip", "seq2"], count: 2, values: { m: 2 } },
    { by: ["fin", "seq1"], count: 1, values: { m: 1 } },
    { by: ["fin", null], count: 3, values: { m: 3 } },
  ],
};

test("two groupings make rows of cells, with series folded from the cells", () => {
  const m = chartMatrix(twoLevels, widget("bar", ["status", "sequence"]));
  assert.deepEqual(m.rows.map((r) => [r.value, r.n, [...r.cells.keys()]]), [
    ["ip", 6, ["seq1", "seq2"]],
    ["fin", 4, ["seq1", valueKey(null)]],
  ]);
  assert.deepEqual(m.series.map((s) => [s.value, s.n]), [["seq1", 5], ["seq2", 2], [null, 3]]);
  assert.equal(valueKey({ type: "sequence", id: 3 }), "sequence:3");
  assert.notEqual(valueKey(null), valueKey("null"));
});

test("top N with Others, then the asked sort", () => {
  const pts = ["a", "b", "c", "d"].map((value, i) => ({ value, n: [5, 1, 7, 3][i] ?? 0, count: 1 }));
  assert.deepEqual(arrange(pts, "count", { top: 2 }).map((p) => [p.value, p.n]), [["a", 5], ["c", 7], [undefined, 4]], "kept in their own order");
  assert.deepEqual(arrange(pts, "count", { top: 2, others: false, sort: "value_asc" }).map((p) => p.value), ["a", "c"]);
  assert.deepEqual(arrange(pts, "count", { sort: "value_desc" }).map((p) => p.value), ["c", "a", "d", "b"]);
  assert.deepEqual(arrange(pts, "count", { sort: "label" }).map((p) => p.value), ["a", "b", "c", "d"]);
  const order = (/** @type {unknown} */ v) => ["d", "c", "b", "a"].indexOf(String(v));
  assert.deepEqual(arrange(pts, "count", { order }).map((p) => p.value), ["d", "c", "b", "a"], "a choice field's own order by default");
  assert.equal(arrange(pts, "max", { top: 1 }).at(-1)?.n, 5, "Others of a maximum is the largest left");
});

test("stacked, grouped and percent bars share one scale", () => {
  const m = chartMatrix(twoLevels, widget("bar", ["status", "sequence"]));
  const keys = ["seq1", "seq2", valueKey(null)];
  const stacked = barLayout(m.rows, keys, "count", { stacked: true });
  assert.deepEqual(stacked.map((b) => b.total), [6, 4]);
  assert.deepEqual(stacked[0]?.parts.map((p) => [p.start, p.size]), [[0, 4 / 6], [4 / 6, 2 / 6], [1, 0]]);
  assert.deepEqual(stacked[1]?.parts.map((p) => p.size), [1 / 6, 0, 3 / 6]);
  const grouped = barLayout(m.rows, keys, "count", { stacked: false });
  assert.deepEqual(grouped[0]?.parts.map((p) => [p.start, p.size]), [[0, 1], [0, 0.5], [0, 0]], "scaled to the largest bar");
  const pct = barLayout(m.rows, keys, "count", { stacked: true, percent: true });
  assert.deepEqual(pct[1]?.parts.map((p) => p.size), [0.25, 0, 0.75]);
  // Others folds the series not listed.
  const folded = barLayout(m.rows, ["seq1", valueKey(undefined)], "count", { stacked: true });
  assert.deepEqual(folded[1]?.parts.map((p) => p.n), [1, 3]);
});

test("cumulative values and date axes", () => {
  assert.deepEqual(cumulative([null, 1, null, 2]), [null, 1, 1, 3]);
  assert.deepEqual(dateAxis(["2026-01-15", "2026-01-01", "bad"], "week"), ["2026-01-01", "2026-01-08", "2026-01-15"]);
  assert.equal(bucketStart("2026-12-24", "week"), "2026-12-21", "Monday");
  assert.equal(bucketStart("2026-12-21", "week"), "2026-12-21");
  assert.equal(bucketStart("2026-12-24", "month"), "2026-12-01");
  assert.equal(bucketStart("2026-12-24", "year"), "2026-01-01");
  assert.equal(previousBucket("2026-03-01", "month"), "2026-02-01");
  assert.equal(previousBucket("2026-12-21", "week"), "2026-12-14");
  assert.equal(previousBucket("2026-01-01", "day"), "2025-12-31");
});

test("lines with series: the largest series, Others, filled buckets, cumulative", () => {
  const w = widget("line", [{ field: "created_at", bucket: "week" }, "status"]);
  const body = {
    count: 9,
    groups: [
      { by: ["2026-01-05"], count: 3 },
      { by: ["2026-01-19"], count: 6 },
      { by: [null], count: 1 },
      { by: ["2026-01-05", "ip"], count: 2 },
      { by: ["2026-01-05", "fin"], count: 1 },
      { by: ["2026-01-19", "ip"], count: 1 },
      { by: ["2026-01-19", "rev"], count: 5 },
    ],
  };
  const s = lineSeries(body, w, { top: 2 });
  assert.deepEqual(s.dates, ["2026-01-05", "2026-01-12", "2026-01-19"]);
  assert.deepEqual(s.lines.map((l) => [l.value, l.ns]), [
    ["rev", [0, 0, 5]],
    ["ip", [2, 0, 1]],
    [undefined, [1, 0, 0]],
  ]);
  const one = lineSeries(body, widget("line", [{ field: "created_at", bucket: "week" }]), { cumulative: true });
  assert.deepEqual(one.lines[0]?.ns, [3, 3, 9]);
  const avg = lineSeries(body, widget("line", [{ field: "created_at", bucket: "week" }, "status"], [{ key: "m", op: "avg", field: "cut" }]), { top: 1 });
  assert.equal(avg.lines.length, 1, "no Others for an average");
});

test("a KPI reads two periods and compares them", () => {
  const w = widget("kpi", [{ field: "due", bucket: "week" }]);
  assert.deepEqual(readBodyOf(w).filter, {
    or: [
      { field: "due", op: "in_calendar", value: { unit: "week" } },
      { field: "due", op: "in_calendar", value: { unit: "week", offset: -1 } },
    ],
  });
  const filtered = { ...w, body: { ...w.body, filter: { field: "status", op: "is", value: "ip" } } };
  assert.deepEqual(/** @type {any} */ (readBodyOf(filtered).filter).and[0], { field: "status", op: "is", value: "ip" });
  const plain = widget("kpi", []);
  assert.equal(readBodyOf(plain), plain.body);
  const body = { count: 7, groups: [{ by: ["2026-12-14"], count: 4 }, { by: ["2026-12-21"], count: 3 }] };
  assert.deepEqual(kpiValue(body, w, "2026-12-24"), { value: 3, previous: 4, change: -1, ratio: -0.25, period: "2026-12-21" });
  assert.deepEqual(kpiValue({ count: 0, groups: [] }, w, "2026-12-24"), { value: 0, previous: 0, change: 0, ratio: null, period: "2026-12-21" });
  assert.equal(kpiValue({ count: 12, values: { m: 12 } }, plain, "2026-12-24").value, 12);
  const sum = widget("kpi", [], [{ key: "m", op: "sum", field: "cost" }]);
  assert.equal(kpiValue({ count: 3, values: { m: 250.5 } }, sum, "2026-12-24").value, 250.5);
});

test("burn-up and burn-down from done dates and a done share", () => {
  const w = widget("burnup", [{ field: "delivered", bucket: "week" }], [{ key: "m", op: "count" }, { key: "done", op: "percent", field: "status", values: ["fin"] }]);
  const body = {
    count: 10,
    groups: [
      { by: ["2026-01-05"], count: 4, values: { m: 4, done: 50 } },
      { by: ["2026-01-19"], count: 3, values: { m: 3, done: 100 } },
      { by: [null], count: 3, values: { m: 3, done: 0 } },
    ],
  };
  assert.deepEqual(burnSeries(body, w), { dates: ["2026-01-05", "2026-01-12", "2026-01-19"], scope: 10, done: [2, 2, 5], remaining: [8, 8, 5], truncated: false });
  const noShare = widget("burndown", [{ field: "delivered", bucket: "week" }]);
  assert.deepEqual(burnSeries(body, noShare).done, [4, 4, 7], "every dated record is done");
});

test("a pivot table: row totals from the server, column totals folded, the grand total", () => {
  const p = pivotTable(twoLevels, widget("pivot", ["status", "sequence"]));
  assert.deepEqual(p.rows.map((r) => [r.value, r.n]), [["ip", 6], ["fin", 4]]);
  assert.deepEqual(p.columns.map((c) => [c.value, c.n]), [["seq1", 5], ["seq2", 2], [null, 3]]);
  assert.equal(p.grand, 10);
  assert.equal(p.cut, false);
});

test("colours: the widget's override, the choice's own, then the series slots", () => {
  assert.equal(colorOf("ip", 0, "#111111", { ip: "#3b82f6" }), "#3b82f6");
  assert.equal(colorOf("ip", 0, "#111111", { ip: "bad" }), "#111111");
  assert.equal(colorOf("x", 9, null, undefined), "var(--ct-series-2)");
  assert.equal(colorOf(undefined, 0, null, {}), "var(--ct-text-muted)");
  assert.equal(colorOf({ type: "user", id: 4 }, 0, null, { "user:4": "#00aa00" }), "#00aa00");
});

test("an area closes each unbroken run down to the baseline", () => {
  assert.equal(areaPath([0, 10], 100, 50, 10), "M0 50L100 0L100 50L0 50Z");
  assert.equal(areaPath([5, null, 5], 100, 50, 10), "M0 25L0 50L0 50ZM100 25L100 50L100 50Z");
});

test("review fixes: averages keep a joined line, label sort by text, pivot sorted before cut, burn says when cut", () => {
  const avg = widget("line", [{ field: "due", bucket: "day" }], [{ key: "m", op: "avg", field: "bid" }]);
  const body = { groups: [{ by: ["2026-01-01"], count: 1, values: { m: 2 } }, { by: ["2026-01-05"], count: 1, values: { m: 4 } }] };
  assert.deepEqual(lineSeries(body, avg), { dates: ["2026-01-01", "2026-01-05"], lines: [{ value: null, key: "", ns: [2, 4] }] });
  const pts = [{ value: "b_key", n: 1, count: 1 }, { value: "a_key", n: 2, count: 1 }];
  const names = /** @type {Record<string, string>} */ ({ a_key: "Zulu", b_key: "Alpha" });
  assert.deepEqual(arrange(pts, "count", { sort: "label", label: (v) => names[String(v)] ?? "" }).map((p) => p.value), ["b_key", "a_key"]);
  const many = { groups: Array.from({ length: 60 }, (_, i) => ({ by: [`r${String(i).padStart(2, "0")}`], count: i, values: { m: i } })) };
  const p = pivotTable(many, widget("pivot", ["a", "b"]), { rows: { sort: "value_desc" } });
  assert.equal(p.rows[0]?.n, 59, "the largest rows, not the first 50");
  assert.equal(p.rows.length, 50);
  assert.equal(p.cut, true);
  const w = widget("burnup", [{ field: "d", bucket: "week" }]);
  assert.equal(burnSeries({ count: 1, truncated: true, groups: [] }, w).truncated, true);
});
