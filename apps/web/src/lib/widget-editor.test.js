import { test } from "node:test";
import assert from "node:assert/strict";
import { doneFields, fitsEditor, fieldsOfKind, fitState, isEditable, newState, optionKeys, problemOf, stateOf, widgetOf, withLinks } from "./widget-editor.js";
import { typesLookup } from "/shared/widgets.ts";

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

test("grid and note widgets (PR 4): their own settings, built in the server's shapes", () => {
  const fields = [{ key: "status", type: "status", label: "Status" }];
  const start = newState([{ key: "shot", fields }]);
  // Switching to a grid keeps the chart's choices for a switch back.
  const grid = fitState({ ...start, display: "grid", source: "view" }, fields);
  assert.deepEqual(grid.groups, start.groups);
  assert.equal(problemOf(grid, fields), "viewWidget.noView");
  const chosen = { ...grid, view: 12, rows: 80, title: " Shots " };
  assert.equal(problemOf(chosen, fields), null);
  const w = widgetOf(chosen, "g", { key: "g", display: "grid", read: "view", body: { view: 3 }, grid: { x: 0, y: 0, w: 6, h: 4 } });
  assert.deepEqual(w, { key: "g", display: "grid", read: "view", type: "shot", title: "Shots", body: { view: 12, limit: 50 }, grid: { x: 0, y: 0, w: 6, h: 4 } });
  assert.deepEqual(stateOf(w).view, 12);
  assert.equal(stateOf(w).rows, 50);
  assert.equal(stateOf({ ...w, body: { view: 12 } }).rows, 25);
  assert.equal(isEditable(w), true);
  assert.equal(fitsEditor(w, []), true);
  assert.equal(isEditable({ display: "grid", read: "query" }), true);
  assert.equal(isEditable({ display: "grid", read: "count" }), false);
  // A note: text only, never empty.
  const note = { ...start, display: "note", text: "  " };
  assert.equal(problemOf(note, fields), "noteWidget.noText");
  const n = widgetOf({ ...note, text: "# Hi", title: "" }, "n");
  assert.deepEqual(n, { key: "n", display: "note", read: "none", body: {}, options: { text: "# Hi" } });
  assert.equal(stateOf(n).text, "# Hi");
  assert.equal(widgetOf({ ...note, text: "x".repeat(5000) }, "n").options?.text?.length, 4000);
  assert.equal(isEditable(n), true);
  assert.equal(isEditable({ display: "note", read: "count" }), false);
});

test("a grid set up here (ADR-0103 slice 2): columns needed, its query body, read back as choices", () => {
  const fields = [{ key: "status", type: "status", label: "Status" }];
  const start = { ...newState([{ key: "task", fields }]), display: "grid" };
  assert.equal(start.source, "here");
  assert.equal(problemOf(start, fields), "gridWidget.noColumns");
  const own = { field: "status", op: "is", value: "ip" };
  const s = { ...start, filter: own, grid: { columns: ["name", "status"], sort: [{ field: "due", dir: /** @type {const} */ ("asc") }], group: { field: "status", dir: /** @type {const} */ ("desc") }, rows: 10 } };
  assert.equal(problemOf(s, fields), null);
  const w = widgetOf(s, "g", { key: "g", display: "grid", read: "view", body: { view: 3 }, grid: { x: 0, y: 0, w: 6, h: 4 } });
  assert.deepEqual(w, {
    key: "g",
    display: "grid",
    read: "query",
    type: "task",
    filter: own,
    body: { type: "task", columns: ["name", "status"], filter: own, sort: [{ field: "due", dir: "asc" }], groupBy: [{ field: "status", dir: "desc" }], limit: 10 },
    grid: { x: 0, y: 0, w: 6, h: 4 },
  });
  const back = stateOf(w);
  assert.equal(back.source, "here");
  assert.deepEqual(back.filter, own);
  assert.deepEqual(back.grid, s.grid);
  assert.equal(fitsEditor(w, fields), true);
  // The record's link goes into both filters, as for charts.
  const lookup = typesLookup([{ key: "task", fields: [{ key: "entity", type: "entity", targets: ["shot"] }] }]);
  const linked = withLinks(w, { follow: null, context: "entity" }, lookup);
  assert.deepEqual(linked.body.filter, { and: [own, { field: "entity", op: "is", value: { context: "record" } }] });
  assert.deepEqual(linked.filter, linked.body.filter);
});

test("a workload heatmap (PR 4): weeks, a start from this week, a group", () => {
  const start = { ...newState([{ key: "shot", fields: [] }]), display: "workload" };
  assert.equal(problemOf(start, []), null);
  assert.deepEqual(widgetOf(start, "h"), { key: "h", display: "workload", read: "workload", body: { weeks: 8 } });
  const w = widgetOf({ ...start, weeks: 40, start: -2, group: 5, title: "Load" }, "h");
  assert.deepEqual(w, { key: "h", display: "workload", read: "workload", title: "Load", body: { weeks: 26, start: -2, group: 5 } });
  const back = stateOf(w);
  assert.deepEqual([back.weeks, back.start, back.group], [26, -2, 5]);
  assert.equal(isEditable(w), true);
  assert.equal(fitsEditor(w, []), true);
});

test("linked settings (ADR-0103): a follow and the record's link are written into the widget", () => {
  const lookup = typesLookup([
    { key: "task", fields: [{ key: "entity", type: "entity", targets: ["shot", "asset"] }] },
    { key: "note", fields: [{ key: "links", type: "multi_entity", targets: ["shot"] }] },
  ]);
  const own = { field: "status", op: "is", value: "ip" };
  /** @type {import("./overview.js").Widget} */
  const chart = { key: "c", display: "bar", read: "aggregate", type: "task", filter: own, body: { type: "task", filter: own, groupBy: ["status"], aggregates: [{ op: "count" }] } };
  const linked = withLinks(chart, { follow: { source: "shots", path: "entity:shot" }, context: "entity:shot" }, lookup);
  const cond = { field: "entity", op: "is", value: { context: "record" } };
  assert.deepEqual(linked.follow, { source: "shots", path: "entity:shot" });
  assert.deepEqual(linked.filter, { and: [own, cond] });
  assert.deepEqual(linked.body.filter, { and: [own, cond] });
  // Saved again with the same settings: the condition is not doubled.
  assert.deepEqual(withLinks(linked, { follow: null, context: "entity:shot" }, lookup).body.filter, { and: [own, cond] });
  assert.equal(withLinks(linked, { follow: null, context: null }, lookup).follow, undefined);
  // A grid's narrowing is the widget's own filter; a multi-link compares with contains.
  /** @type {import("./overview.js").Widget} */
  const grid = { key: "g", display: "grid", read: "view", type: "note", body: { view: 3 } };
  assert.deepEqual(withLinks(grid, { follow: null, context: "links" }, lookup).filter, { field: "links", op: "contains", value: { context: "record" } });
  // A note takes neither.
  const note = withLinks({ key: "n", display: "note", read: "none", body: {} }, { follow: { source: "x", path: "" }, context: "" }, lookup);
  assert.equal(note.follow, undefined);
  assert.equal(note.filter, undefined);
});

test("slice 4 widgets: a web page, an activity feed, a record's fields and a strip as the server checks them (ADR-0103)", () => {
  const types = [{ key: "shot", fields: [] }];
  const base = { ...newState(types), title: "" };
  // A web page: its address, checked by the shared template rules.
  assert.equal(problemOf({ ...base, display: "web" }, []), "webWidget.noUrl");
  assert.equal(problemOf({ ...base, display: "web", url: "http://a.com" }, []), "webWidget.badUrl");
  const web = widgetOf({ ...base, display: "web", url: " https://wiki.example.com/{record.id} " }, "wiki");
  assert.deepEqual(web, { key: "wiki", display: "web", read: "none", body: {}, options: { url: "https://wiki.example.com/{record.id}" } });
  assert.equal(stateOf(web).url, "https://wiki.example.com/{record.id}");
  assert.ok(isEditable(web) && fitsEditor(web, []));
  // An activity feed: kinds and types; every kind is no `show`.
  const feed = widgetOf({ ...base, display: "activity", activity: { types: ["task"], kinds: ["notes"], related: false, limit: 500 } }, "feed");
  assert.deepEqual(feed, { key: "feed", display: "activity", read: "activity", body: { types: ["task"], show: "notes", related: false, limit: 100 } });
  assert.deepEqual(stateOf(feed).activity, { types: ["task"], kinds: ["notes"], related: false, limit: 100 });
  assert.equal(problemOf({ ...base, display: "activity", activity: { ...base.activity, kinds: [] } }, []), "activityWidget.noKinds");
  // Its record: the selected row's, or the page's (`of: "record"`).
  const lookup = typesLookup([]);
  assert.deepEqual(withLinks(feed, { follow: { source: "shots", path: "x" }, context: null }, lookup).follow, { source: "shots", path: "" });
  assert.equal(withLinks(feed, { follow: null, context: "" }, lookup).body.of, "record");
  assert.equal(withLinks({ ...feed, body: { ...feed.body, of: "record" } }, { follow: null, context: null }, lookup).body.of, undefined);
  // A record's fields: one row, its fields; the page's record as `id is { context: record }`.
  assert.equal(problemOf({ ...base, display: "fields", type: "shot" }, []), "fieldsWidget.noFields");
  const fields = widgetOf({ ...base, display: "fields", type: "shot", fields: ["code", "status"] }, "info");
  assert.deepEqual(fields, { key: "info", display: "fields", read: "query", type: "shot", body: { type: "shot", limit: 1 }, options: { fields: ["code", "status"] } });
  const onPage = withLinks(fields, { follow: null, context: "" }, lookup);
  assert.deepEqual(onPage.body.filter, { field: "id", op: "is", value: { context: "record" } });
  assert.deepEqual(stateOf(onPage).fields, ["code", "status"]);
  assert.equal(withLinks(fields, { follow: { source: "shots", path: "" }, context: "" }, lookup).body.filter, undefined);
  // A strip: the newest records with their thumbnails.
  const strip = widgetOf({ ...base, display: "strip", type: "shot", rows: 8, filter: { field: "status", op: "is", value: "ip" } }, "media");
  assert.deepEqual(strip.body, { type: "shot", filter: { field: "status", op: "is", value: "ip" }, sort: [{ field: "id", dir: "desc" }], limit: 8, columns: [{ key: "thumb", thumbnail: true }] });
  assert.equal(stateOf(strip).rows, 8);
  assert.deepEqual(stateOf(strip).filter, { field: "status", op: "is", value: "ip" });
});
