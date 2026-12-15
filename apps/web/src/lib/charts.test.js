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
