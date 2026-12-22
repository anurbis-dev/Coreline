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
