import { test } from "node:test";
import assert from "node:assert/strict";
import { widgetReadBody } from "./widgets.ts";

test("a KPI over a date bucket reads only this period and the previous one", () => {
  const body = { type: "task", groupBy: [{ field: "due", bucket: "week" }], aggregates: [{ op: "count" }] };
  assert.deepEqual(widgetReadBody({ display: "kpi", body }).filter, {
    or: [
      { field: "due", op: "in_calendar", value: { unit: "week" } },
      { field: "due", op: "in_calendar", value: { unit: "week", offset: -1 } },
    ],
  });
  const own = { field: "status", op: "is", value: "ip" };
  assert.deepEqual((widgetReadBody({ display: "kpi", body: { ...body, filter: own } }).filter as { and: unknown[] }).and[0], own);
  const plain = { type: "task", aggregates: [{ op: "count" }] };
  assert.equal(widgetReadBody({ display: "kpi", body: plain }), plain);
  assert.equal(widgetReadBody({ display: "line", body }), body);
});

test("a workload heatmap reads from its week relative to today (ADR-0074)", () => {
  assert.deepEqual(widgetReadBody({ display: "workload", body: { weeks: 8 } }, "2026-12-23"), { from: "2026-12-23", weeks: 8 });
  assert.deepEqual(widgetReadBody({ display: "workload", body: { weeks: 4, start: -2, group: 5 } }, "2026-12-23"), { from: "2026-12-09", weeks: 4, group: 5 });
  assert.deepEqual(widgetReadBody({ display: "workload", body: { weeks: 4, start: 1 } }, "2026-12-30"), { from: "2027-01-06", weeks: 4 });
  assert.match(String(widgetReadBody({ display: "workload", body: { weeks: 1 } }).from), /^\d{4}-\d{2}-\d{2}$/);
});
