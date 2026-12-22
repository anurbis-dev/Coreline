import { test } from "node:test";
import assert from "node:assert/strict";
import { doneFields, fitsEditor, fieldsOfKind, fitState, isEditable, newState, optionKeys, problemOf, stateOf, widgetOf } from "./widget-editor.js";

const fields = [
  { key: "status", type: "status", label: "Status" },
  { key: "assignee", type: "entity", label: "Assignee" },
  { key: "due", type: "date", label: "Due" },
  { key: "done_on", type: "date", label: "Done on" },
  { key: "cost", type: "currency", label: "Cost" },
  { key: "ok", type: "checkbox", label: "Approved" },
  { key: "notes", type: "longtext", label: "Notes" },
];
const types = [{ key: "shot", fields }];

test("fields by kind, done fields, editable widgets", () => {
  const withBuiltin = [{ key: "created_at", type: "datetime", label: "created_at", builtin: true }, ...fields];
  assert.deepEqual(fieldsOfKind(withBuiltin, "any").map((f) => f.key), ["status", "assignee", "due", "done_on", "ok", "created_at"]);
  assert.deepEqual(fitState({ ...newState([{ key: "shot", fields: withBuiltin }]), display: "pivot", groups: [] }, withBuiltin).groups.map((g) => g.field), ["status", "assignee"]);
  assert.equal(newState([{ key: "a", fields: [] }, ...types], "shot").type, "shot");
  assert.deepEqual(fieldsOfKind(fields, "date").map((f) => f.key), ["due", "done_on"]);
  assert.deepEqual(fieldsOfKind(fields, "category").map((f) => f.key), ["status", "assignee", "ok"]);
  assert.deepEqual(fieldsOfKind(fields, "any").map((f) => f.key), ["status", "assignee", "due", "done_on", "ok"]);
  assert.deepEqual(doneFields(fields).map((f) => f.key), ["status", "ok"]);
  assert.equal(isEditable({ display: "pivot", read: "aggregate" }), true);
  assert.equal(isEditable({ display: "progress", read: "aggregate" }), false);
  assert.equal(isEditable({ display: "list", read: "query" }), false);
});

test("a new chart: bars by the first choice field, counted; it makes a widget isChart accepts", () => {
  const s = newState(types);
  assert.deepEqual(s.groups, [{ field: "status", bucket: null }]);
  assert.equal(problemOf(s, fields), null);
  const w = widgetOf(s, "chart");
  assert.deepEqual(w, { key: "chart", display: "bar", read: "aggregate", type: "shot", body: { type: "shot", groupBy: ["status"], aggregates: [{ key: "m", op: "count" }], order: "count", limit: 1000 } });
});

test("changing the display fits the groupings, buckets and measure to it", () => {
  const bar = { ...newState(types), groups: [{ field: "status", bucket: null }, { field: "assignee", bucket: null }], op: "avg", measure: "cost" };
  const line = fitState({ ...bar, display: "line" }, fields);
  // A line needs a date first; its series must be a plain grouping (kept: assignee).
  assert.deepEqual(line.groups, [{ field: "due", bucket: "week" }, { field: "assignee", bucket: null }]);
  const pie = fitState({ ...bar, display: "pie" }, fields);
  assert.deepEqual(pie.groups, [{ field: "status", bucket: null }]);
  assert.equal(pie.op, "count");
  assert.equal(pie.measure, null);
  const pivot = fitState({ ...bar, display: "pivot", groups: [{ field: "status", bucket: null }] }, fields);
  assert.deepEqual(pivot.groups, [{ field: "status", bucket: null }, { field: "assignee", bucket: null }]);
  const kpi = fitState({ ...bar, display: "kpi" }, fields);
  assert.deepEqual(kpi.groups, [], "a KPI's date bucket is optional, and status is not a date");
  assert.equal(kpi.op, "avg");
  // The same field is never chosen twice.
  const twice = fitState({ ...bar, display: "pivot", groups: [{ field: "status", bucket: null }, { field: "status", bucket: null }] }, fields);
  assert.deepEqual(twice.groups[1], { field: "assignee", bucket: null });
  // A bucket that was chosen for the same date field stays.
  const month = fitState({ ...line, groups: [{ field: "due", bucket: "month" }] }, fields);
  assert.deepEqual(month.groups[0], { field: "due", bucket: "month" });
});

test("what is missing", () => {
  const noDates = [{ key: "status", type: "status", label: "Status" }];
  const s = fitState({ ...newState([{ key: "x", fields: noDates }]), display: "line" }, noDates);
  assert.equal(problemOf(s, noDates), "widgetEditor.noDates");
  const pivot = fitState({ ...newState([{ key: "x", fields: noDates }]), display: "pivot" }, noDates);
  assert.equal(problemOf(pivot, noDates), "widgetEditor.noSecond");
  assert.equal(problemOf({ ...newState(types), op: "sum", measure: null }, fields), "widgetEditor.noMeasure");
  assert.equal(problemOf({ ...newState([{ key: "x", fields: noDates }]), op: "sum", measure: null }, noDates), "widgetEditor.noNumbers");
  assert.equal(problemOf({ ...newState(types), type: "" }, fields), "widgetEditor.noType");
});

test("two groupings never order by count; buckets and measures go into the body", () => {
  const s = fitState({ ...newState(types), groups: [{ field: "due", bucket: "month" }, { field: "status", bucket: null }], op: "sum", measure: "cost" }, fields);
  const w = widgetOf(s, "c");
  assert.deepEqual(w.body, { type: "shot", groupBy: [{ field: "due", bucket: "month" }, "status"], aggregates: [{ key: "m", op: "sum", field: "cost" }], limit: 1000 });
  assert.equal("order" in w.body, false);
  const pivot = widgetOf(fitState({ ...s, display: "pivot", op: "count" }, fields), "p");
  assert.equal("order" in pivot.body, false);
  const kpi = widgetOf(fitState({ ...s, display: "kpi", groups: [] }, fields), "k");
  assert.deepEqual(kpi.body, { type: "shot", aggregates: [{ key: "m", op: "sum", field: "cost" }] });
  assert.equal(kpi.options, undefined);
  const kpiWeek = widgetOf(fitState({ ...s, display: "kpi", groups: [{ field: "due", bucket: "week" }] }, fields), "k");
  assert.deepEqual(kpiWeek.options, { compare: "previous" });
});

test("a burn chart's done values become its percent aggregate", () => {
  const s = fitState({ ...newState(types), display: "burnup", op: "sum", measure: "cost", done: { field: "status", values: ["fin", "apr"] } }, fields);
  assert.deepEqual(s.groups, [{ field: "due", bucket: "week" }]);
  assert.equal(s.op, "count");
  const w = widgetOf({ ...s, groups: [{ field: "done_on", bucket: "week" }] }, "b");
  assert.deepEqual(w.body.aggregates, [{ key: "m", op: "count" }, { key: "done", op: "percent", field: "status", values: ["fin", "apr"] }]);
  assert.deepEqual(widgetOf({ ...s, done: { field: "status", values: [] } }, "b").body.aggregates, [{ key: "m", op: "count" }]);
  // Done values go away with a display that has none.
  assert.deepEqual(fitState({ ...s, display: "bar" }, fields).done, { field: null, values: [] });
  // Read back from the widget.
  assert.deepEqual(stateOf(w).done, { field: "status", values: ["fin", "apr"] });
});

test("options: only those the display draws; filter, title, place and zone are kept", () => {
  assert.deepEqual(optionKeys("bar", 1, "count"), ["top", "others", "sort", "percent", "labels", "colors"]);
  assert.deepEqual(optionKeys("bar", 2, "count"), ["top", "sort", "percent", "labels", "colors", "stacked", "legend"]);
  assert.deepEqual(optionKeys("bar", 2, "avg"), ["top", "sort", "labels", "colors", "legend"]);
  assert.deepEqual(optionKeys("line", 1, "count"), ["cumulative", "area", "legend", "colors"]);
  assert.deepEqual(optionKeys("line", 2, "avg"), ["top", "cumulative", "area", "legend", "colors"]);
  assert.deepEqual(optionKeys("kpi", 1, "count"), []);
  const base = {
    key: "old",
    display: "pie",
    read: "aggregate",
    type: "shot",
    titleKey: "overview.byStatus",
    filter: { field: "status", op: "is_not", value: "omt" },
    body: { type: "shot", filter: { field: "status", op: "is_not", value: "omt" }, timeZone: "Europe/Paris", groupBy: ["status"], aggregates: [{ op: "count" }], order: "count", limit: 100 },
    grid: { x: 4, y: 0, w: 4, h: 3 },
    options: { donut: true, colors: { ip: "#3b82f6" }, text: "stray" },
  };
  const s = stateOf(base);
  assert.deepEqual(s.groups, [{ field: "status", bucket: null }]);
  const w = widgetOf({ ...s, options: { ...s.options, top: "12", sort: "label", stacked: true } }, base.key, base);
  assert.deepEqual(w, {
    key: "old",
    display: "pie",
    read: "aggregate",
    type: "shot",
    titleKey: "overview.byStatus",
    filter: base.filter,
    body: { type: "shot", filter: base.filter, timeZone: "Europe/Paris", groupBy: ["status"], aggregates: [{ key: "m", op: "count" }], order: "count", limit: 1000 },
    grid: base.grid,
    options: { top: 12, donut: true, colors: { ip: "#3b82f6" } },
  });
  const titled = widgetOf({ ...s, title: "  Mine  ", filter: { and: [] } }, "old", base);
  assert.equal(titled.title, "Mine");
  assert.equal(titled.titleKey, undefined);
  assert.equal(titled.filter, undefined);
  assert.equal(titled.body.filter, undefined);
});

test("a measure without number fields falls back to a count", () => {
  const plain = [{ key: "status", type: "status", label: "Status" }];
  assert.equal(fitState({ ...newState(types), op: "sum", measure: "cost" }, plain).op, "count");
});

test("widgets the editor shows as they are", () => {
  const w = { key: "c", display: "bar", read: "aggregate", body: { type: "shot", groupBy: ["status"], aggregates: [{ key: "m", op: "sum", field: "cost" }] } };
  assert.equal(fitsEditor(w, fields), true);
  assert.equal(fitsEditor({ ...w, body: { ...w.body, groupBy: ["sequence.status"] } }, fields), false, "a path through a link");
  assert.equal(fitsEditor({ ...w, body: { ...w.body, aggregates: [{ op: "sum", field: "sequence.cost" }] } }, fields), false);
  assert.equal(fitsEditor({ ...w, body: { ...w.body, aggregates: [{ op: "count" }, { op: "sum", field: "cost" }] } }, fields), false, "more measures than it edits");
  assert.equal(fitsEditor({ ...w, display: "progress" }, fields), false);
});
