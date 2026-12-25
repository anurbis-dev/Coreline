import { test } from "node:test";
import assert from "node:assert/strict";
import { activityReadBody, followCondition, followsRecord, gridReadBody, gridSort, hasContext, isInPlaceGrid, isRowSource, isSource, linkedReadBody, prefixFilter, resolveContext, selectedRecord, selectionCondition, typesLookup, usesContext, walkLinkPath, webPageState, widgetReadBody, type LinkWidget } from "./widgets.ts";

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

// Linked widgets and the record context (ADR-0103).

const types = typesLookup([
  {
    key: "task",
    fields: [
      { key: "id", type: "number" },
      { key: "status", type: "status" },
      { key: "entity", type: "entity", targets: ["shot", "asset"] },
      { key: "assignees", type: "multi_entity", targets: ["person"] },
      { key: "due", type: "date" },
      { key: "latest", type: "entity", targets: ["version"], computed: true },
    ],
  },
  {
    key: "shot",
    fields: [
      { key: "id", type: "number" },
      { key: "status", type: "status" },
      { key: "sequence", type: "entity", targets: ["sequence"] },
      { key: "tags", type: "tags" },
      { key: "assets", type: "multi_entity", targets: ["asset"] },
    ],
  },
  { key: "asset", fields: [{ key: "id", type: "number" }] },
  { key: "sequence", fields: [{ key: "id", type: "number" }, { key: "status", type: "status" }] },
  { key: "note", fields: [{ key: "links", type: "multi_entity", targets: ["shot", "task"] }, { key: "task", type: "entity", targets: ["task"] }] },
]);

const shotsGrid: LinkWidget = { key: "shots", display: "grid", read: "view", type: "shot", body: { view: 3 } };
const shotsByStatus: LinkWidget = { key: "by_status", display: "bar", read: "aggregate", type: "shot", body: { type: "shot", groupBy: ["status"], aggregates: [{ op: "count" }] } };
const taskChart = (follow: LinkWidget["follow"], extra: Partial<LinkWidget> = {}): LinkWidget => ({
  key: "tasks",
  display: "pie",
  read: "aggregate",
  type: "task",
  body: { type: "task", groupBy: ["status"], aggregates: [{ op: "count" }] },
  ...(follow ? { follow } : {}),
  ...extra,
});

test("link paths walk visible single links, a multi-link only last, hints for several targets", () => {
  assert.deepEqual(walkLinkPath(types, "task", ""), { ok: true, to: "task", multi: false });
  assert.deepEqual(walkLinkPath(types, "task", "entity:shot"), { ok: true, to: "shot", multi: false });
  assert.deepEqual(walkLinkPath(types, "task", "entity:shot.sequence"), { ok: true, to: "sequence", multi: false });
  assert.deepEqual(walkLinkPath(types, "note", "links:shot"), { ok: true, to: "shot", multi: true });
  assert.match((walkLinkPath(types, "task", "entity") as { error: string }).error, /several types/);
  assert.match((walkLinkPath(types, "task", "status") as { error: string }).error, /not a link/);
  assert.match((walkLinkPath(types, "task", "nope") as { error: string }).error, /unknown field/);
  assert.match((walkLinkPath(types, "task", "latest") as { error: string }).error, /computed/);
  assert.match((walkLinkPath(types, "shot", "assets.id") as { error: string }).error, /cannot continue/);
  assert.match((walkLinkPath(types, "task", "entity:sequence") as { error: string }).error, /cannot link/);
});

test("a row of a grid narrows a follower through its link, or by id on the same type", () => {
  assert.deepEqual(followCondition(taskChart({ source: "shots", path: "entity:shot" }), [shotsGrid], { shots: 42 }, types), {
    field: "entity",
    op: "in",
    value: [{ type: "shot", id: 42 }],
  });
  const notes: LinkWidget = { key: "notes", display: "grid", read: "view", type: "note", body: { view: 4 }, follow: { source: "shots", path: "links:shot" } };
  assert.deepEqual(followCondition(notes, [shotsGrid], { shots: 42 }, types), { field: "links", op: "contains_any", value: [{ type: "shot", id: 42 }] });
  const same: LinkWidget = { ...shotsByStatus, key: "same", follow: { source: "shots", path: "" } };
  assert.deepEqual(followCondition(same, [shotsGrid], { shots: 42 }, types), { field: "id", op: "in", value: [42] });
  // No selection, an unknown source, a bad value: waiting (null); no follow: nothing (undefined).
  assert.equal(followCondition(taskChart({ source: "shots", path: "entity:shot" }), [shotsGrid], {}, types), null);
  assert.equal(followCondition(taskChart({ source: "gone", path: "entity:shot" }), [shotsGrid], { gone: 1 }, types), null);
  assert.equal(followCondition(taskChart({ source: "shots", path: "entity:shot" }), [shotsGrid], { shots: "x" }, types), null);
  assert.equal(followCondition(taskChart(undefined), [shotsGrid], { shots: 1 }, types), undefined);
});

test("a chart segment narrows by its value through the path, and a chain carries the source's own condition", () => {
  assert.deepEqual(followCondition(taskChart({ source: "by_status", path: "entity:shot" }), [shotsByStatus], { by_status: "ip" }, types), {
    field: "entity:shot.status",
    op: "is",
    value: "ip",
  });
  assert.deepEqual(followCondition(taskChart({ source: "by_status", path: "entity:shot" }), [shotsByStatus], { by_status: null }, types), { field: "entity:shot.status", op: "is_null" });
  const byTag: LinkWidget = { ...shotsByStatus, key: "by_tag", body: { ...shotsByStatus.body, groupBy: ["tags"] } };
  assert.deepEqual(followCondition(taskChart({ source: "by_tag", path: "entity:shot" }), [byTag], { by_tag: "hero" }, types), { field: "entity:shot.tags", op: "contains", value: "hero" });
  // A shots grid drives a tasks-by-status chart, which drives a notes list: the notes keep the shot.
  const tasks = taskChart({ source: "shots", path: "entity:shot" });
  const notes: LinkWidget = { key: "notes", display: "grid", read: "view", type: "note", body: { view: 4 }, follow: { source: "tasks", path: "task" } };
  assert.deepEqual(followCondition(notes, [shotsGrid, tasks, notes], { shots: 42, tasks: "ip" }, types), {
    and: [
      { field: "task.status", op: "is", value: "ip" },
      { field: "task.entity", op: "in", value: [{ type: "shot", id: 42 }] },
    ],
  });
  // The upstream selection missing: the chain waits.
  assert.equal(followCondition(notes, [shotsGrid, tasks, notes], { tasks: "ip" }, types), null);
  // A date bucket is a range; a two-grouping bar is not a source.
  const byDue: LinkWidget = { key: "by_due", display: "bar", read: "aggregate", type: "task", body: { type: "task", groupBy: [{ field: "due", bucket: "month" }], aggregates: [{ op: "count" }] } };
  assert.deepEqual(selectionCondition(byDue, "2026-12-01", types), { and: [{ field: "due", op: "gte", value: "2026-12-01" }, { field: "due", op: "lt", value: "2027-01-01" }] });
  const twice: LinkWidget = { ...byDue, key: "twice", body: { ...byDue.body, groupBy: ["status", "entity:shot"] } };
  assert.equal(followCondition(taskChart({ source: "twice", path: "" }, { key: "t2" }), [twice], { twice: "ip" }, types), null);
});

test("the record placeholder resolves to the record: a ref on links, the id on id", () => {
  const f = { and: [{ field: "entity", op: "is", value: { context: "record" } }, { field: "id", op: "in", value: [{ context: "record" }] }, { not: { field: "status", op: "is", value: "fin" } }] };
  assert.equal(hasContext(f), true);
  assert.equal(hasContext({ field: "status", op: "is", value: "x" }), false);
  assert.deepEqual(resolveContext(f, { type: "shot", id: 9 }), {
    and: [{ field: "entity", op: "is", value: { type: "shot", id: 9 } }, { field: "id", op: "in", value: [9] }, { not: { field: "status", op: "is", value: "fin" } }],
  });
  assert.deepEqual(prefixFilter({ or: [{ field: "a", op: "is_null" }] }, "p"), { or: [{ field: "p.a", op: "is_null" }] });
});

test("a widget's read on a page: waits for a record or a selection, else narrows its body", () => {
  const onShot = taskChart(undefined, { body: { type: "task", groupBy: ["status"], aggregates: [{ op: "count" }], filter: { field: "entity", op: "is", value: { context: "record" } } } });
  assert.deepEqual(linkedReadBody(onShot, { widgets: [onShot] }), { ok: false, wait: "record" });
  const read = linkedReadBody(onShot, { widgets: [onShot], record: { type: "shot", id: 7 } });
  assert.deepEqual(read.ok && read.body.filter, { field: "entity", op: "is", value: { type: "shot", id: 7 } });
  const follower = taskChart({ source: "shots", path: "entity:shot" }, { body: { type: "task", groupBy: ["status"], aggregates: [{ op: "count" }], filter: { field: "status", op: "is_not_null" } } });
  assert.deepEqual(linkedReadBody(follower, { widgets: [shotsGrid, follower], fieldOf: types }), { ok: false, wait: "selection", source: "shots" });
  const narrowed = linkedReadBody(follower, { widgets: [shotsGrid, follower], selection: { shots: 5 }, fieldOf: types });
  assert.deepEqual(narrowed.ok && narrowed.body.filter, { and: [{ field: "status", op: "is_not_null" }, { field: "entity", op: "in", value: [{ type: "shot", id: 5 }] }] });
  // A saved view's grid takes the narrowing as the read's own filter.
  const grid: LinkWidget = { key: "task_rows", display: "grid", read: "view", type: "task", body: { view: 8, limit: 10 }, follow: { source: "shots", path: "entity:shot" } };
  const g = linkedReadBody(grid, { widgets: [shotsGrid, grid], selection: { shots: 5 }, fieldOf: types });
  assert.deepEqual(g.ok && g.body, { view: 8, limit: 10, filter: { field: "entity", op: "in", value: [{ type: "shot", id: 5 }] } });
  // A widget with neither reads its body unchanged.
  const plain = linkedReadBody(shotsByStatus, { widgets: [shotsByStatus] });
  assert.equal(plain.ok && plain.body, shotsByStatus.body);
});

// The grid widget set up in place (ADR-0103, slice 2).

const inPlace: LinkWidget = {
  key: "open_tasks",
  display: "grid",
  read: "query",
  type: "task",
  body: { type: "task", columns: ["status", "entity.code", "due"], filter: { field: "status", op: "is", value: "ip" }, sort: [{ field: "due" }], groupBy: [{ field: "status", dir: "desc" }], limit: 10 },
};

test("an in-place grid reads as a query: group key first, path columns as specs, its page size", () => {
  assert.ok(isInPlaceGrid(inPlace));
  assert.ok(!isInPlaceGrid(shotsGrid));
  assert.deepEqual(widgetReadBody(inPlace), {
    type: "task",
    filter: { field: "status", op: "is", value: "ip" },
    sort: [
      { field: "status", dir: "desc" },
      { field: "due", dir: "asc" },
    ],
    limit: 10,
    columns: [{ key: "entity.code", path: "entity.code" }],
  });
  // A field sorted twice keeps the group's direction; no group, no columns through links, the default page.
  assert.deepEqual(gridSort({ groupBy: [{ field: "due" }], sort: [{ field: "due", dir: "desc" }, { field: "status", dir: "desc" }] }), [
    { field: "due", dir: "asc" },
    { field: "status", dir: "desc" },
  ]);
  assert.deepEqual(gridReadBody({ type: "task", columns: ["status"] }), { type: "task", limit: 25 });
  // The next page by cursor; a refresh keeps the rows held, never more than a card holds.
  assert.equal(gridReadBody(inPlace.body, { cursor: "abc" }).cursor, "abc");
  assert.equal(gridReadBody(inPlace.body, { limit: 120 }).limit, 120);
  assert.equal(gridReadBody(inPlace.body, { limit: 9999 }).limit, 500);
  assert.equal(gridReadBody({ type: "task", columns: ["status"], limit: 999 }).limit, 50);
  // A saved view's grid body is left as it is.
  assert.deepEqual(widgetReadBody(shotsGrid), { view: 3 });
});

test("an in-place grid is a source of rows, follows into its body's filter, and resolves the record", () => {
  assert.ok(isSource(inPlace));
  const shots: LinkWidget = { key: "shots_here", display: "grid", read: "query", type: "shot", body: { type: "shot", columns: ["status"] } };
  const follower: LinkWidget = { ...inPlace, follow: { source: "shots_here", path: "entity:shot" } };
  const widgets = [shots, follower];
  assert.deepEqual(linkedReadBody(follower, { widgets, fieldOf: types }), { ok: false, wait: "selection", source: "shots_here" });
  const r = linkedReadBody(follower, { widgets, selection: { shots_here: 7 }, fieldOf: types });
  assert.ok(r.ok);
  assert.deepEqual(r.body.filter, { and: [{ field: "status", op: "is", value: "ip" }, { field: "entity", op: "in", value: [{ type: "shot", id: 7 }] }] });
  assert.equal(r.body.limit, 10);
  assert.equal(r.body.groupBy, undefined);
  const onRecord: LinkWidget = { ...inPlace, body: { ...inPlace.body, filter: { field: "entity", op: "is", value: { context: "record" } } } };
  const c = linkedReadBody(onRecord, { widgets: [onRecord], record: { type: "shot", id: 4 } });
  assert.ok(c.ok);
  assert.deepEqual(c.body.filter, { field: "entity", op: "is", value: { type: "shot", id: 4 } });
});

// Slice 4: strips of media as row sources, record followers, the activity read, the web page's state.

test("a strip of media is a row source: its tile narrows followers by id (ADR-0103 slice 4)", () => {
  const strip: LinkWidget = { key: "media", display: "strip", read: "query", type: "shot", body: { type: "shot", limit: 12 } };
  assert.ok(isRowSource(strip));
  assert.ok(isSource(strip));
  const { type: _t, ...untyped } = strip;
  assert.ok(!isRowSource(untyped));
  const tasks = taskChart({ source: "media", path: "entity:shot" });
  assert.deepEqual(followCondition(tasks, [strip, tasks], { media: 5 }, types), { field: "entity", op: "in", value: [{ type: "shot", id: 5 }] });
  assert.equal(followCondition(tasks, [strip, tasks], {}, types), null);
});

test("record followers take the selected row's record, never a segment", () => {
  const fields: LinkWidget = { key: "info", display: "fields", read: "query", type: "shot", body: { type: "shot", limit: 1 }, follow: { source: "shots", path: "" } };
  assert.ok(followsRecord(fields) && followsRecord({ display: "web" }) && !followsRecord({ display: "grid" }));
  assert.deepEqual(selectedRecord(fields, [shotsGrid, fields], { shots: 8 }), { type: "shot", id: 8 });
  assert.equal(selectedRecord(fields, [shotsGrid, fields], {}), null);
  assert.equal(selectedRecord({ ...fields, follow: { source: "by_status", path: "" } }, [shotsByStatus, fields], { by_status: "ip" }), null);
  const { follow: _f, ...alone } = fields;
  assert.equal(selectedRecord(alone, [alone], {}), undefined);
  // A record's fields read through the query with the id condition.
  const r = linkedReadBody(fields, { widgets: [shotsGrid, fields], selection: { shots: 8 }, fieldOf: types });
  assert.deepEqual(r, { ok: true, body: { type: "shot", limit: 1, filter: { field: "id", op: "in", value: [8] } } });
});

test("an activity widget reads the selected record's, the page record's, or the project's events", () => {
  const feed: LinkWidget = { key: "feed", display: "activity", read: "activity", body: { types: ["task", "note"], show: "notes,statuses", limit: 20 } };
  assert.deepEqual(linkedReadBody(feed, { widgets: [feed] }), { ok: true, body: { types: ["task", "note"], show: "notes,statuses", limit: 20 } });
  const following = { ...feed, follow: { source: "shots", path: "" } };
  assert.deepEqual(linkedReadBody(following, { widgets: [shotsGrid, following], selection: {} }), { ok: false, wait: "selection", source: "shots" });
  assert.deepEqual(linkedReadBody(following, { widgets: [shotsGrid, following], selection: { shots: 4 } }), {
    ok: true,
    body: { types: ["task", "note"], show: "notes,statuses", limit: 20, type: "shot", id: 4, related: true },
  });
  const own = { ...feed, body: { of: "record", related: false } };
  assert.ok(usesContext(own));
  assert.deepEqual(linkedReadBody(own, { widgets: [own] }), { ok: false, wait: "record" });
  assert.deepEqual(linkedReadBody(own, { widgets: [own], record: { type: "shot", id: 2 } }), { ok: true, body: { type: "shot", id: 2, related: false } });
  assert.deepEqual(activityReadBody({ limit: 5, types: [] }, null), { limit: 5 });
});

test("a web page's state: the page record and the selected record it is filled from", () => {
  const web: LinkWidget = { key: "wiki", display: "web", read: "none", body: {}, options: { url: "https://w.example.com/{record.code}/{selection.id}" }, follow: { source: "shots", path: "" } };
  assert.ok(usesContext(web));
  assert.deepEqual(webPageState(web, { widgets: [shotsGrid, web] }), { ok: false, wait: "record" });
  assert.deepEqual(webPageState(web, { widgets: [shotsGrid, web], record: { type: "sequence", id: 1 } }), { ok: false, wait: "selection", source: "shots" });
  assert.deepEqual(webPageState(web, { widgets: [shotsGrid, web], record: { type: "sequence", id: 1 }, selection: { shots: 3 } }), {
    ok: true,
    record: { type: "sequence", id: 1 },
    selection: { type: "shot", id: 3 },
  });
  const plain: LinkWidget = { key: "w", display: "web", read: "none", body: {}, options: { url: "https://w.example.com/" } };
  assert.deepEqual(webPageState(plain, { widgets: [plain] }), { ok: true, record: null, selection: null });
});
