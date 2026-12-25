import { test } from "node:test";
import assert from "node:assert/strict";
import { breakdownParts, donePercent, editableWidgets, gridHref, progressRows, readManyBody, recordHref, staleWidgets, watchedTypes, widgetsOf } from "./overview.js";

/** @type {import("./overview.js").Widget[]} */
const W = [
  { key: "steps", display: "progress", read: "aggregate", type: "task", body: { type: "task", groupBy: [{ field: "step" }], aggregates: [{ field: "status", op: "breakdown" }] } },
  { key: "shots", display: "breakdown", read: "group-counts", type: "shot", filter: { field: "status", op: "is_not", value: "omt" }, body: { type: "shot", field: "status" } },
  { key: "activity", display: "activity", read: "activity", body: { limit: 30 } },
  { key: "chart", display: "chart3d", read: "count", body: { type: "task" } },
];

test("a project's widgets: its own list, else the studio's; unknown displays skipped", () => {
  assert.deepEqual(widgetsOf({}, 1), []);
  assert.deepEqual(widgetsOf({ "ui.overview": { widgets: W, projects: {} } }, 1).map((w) => w.key), ["steps", "shots", "activity"]);
  assert.deepEqual(widgetsOf({ "ui.overview": { widgets: W, projects: { 7: { widgets: [W[1]] } } } }, 7).map((w) => w.key), ["shots"]);
  assert.deepEqual(widgetsOf({ "ui.overview": { widgets: "nope" } }, 1), []);
});

test("one read-many with the project and the zone", () => {
  assert.deepEqual(readManyBody([W[1]], 7, "Europe/Berlin"), { project: 7, timeZone: "Europe/Berlin", requests: [{ key: "shots", read: "group-counts", body: { type: "shot", field: "status" } }] });
});

test("a click opens the grid with the widget's filter, and one part's value", () => {
  assert.equal(gridHref(W[2], 7), null);
  assert.equal(gridHref(W[0], 7), "/projects/7/task");
  const href = gridHref(W[1], 7, { extra: { field: "status", op: "is", value: "ip" } });
  assert.ok(href?.startsWith("/projects/7/shot?f="));
  assert.deepEqual(JSON.parse(decodeURIComponent(href.split("?f=")[1])), { and: [W[1].filter, { field: "status", op: "is", value: "ip" }] });
});

test("answers read into rows and parts", () => {
  const rows = progressRows({ groups: [{ by: [{ type: "step", id: 3 }], count: 4, values: { "status:breakdown": [{ value: "fin", count: 3 }, { value: "ip", count: 1 }] } }] });
  assert.deepEqual(rows, [{ by: { type: "step", id: 3 }, parts: [{ value: "fin", count: 3 }, { value: "ip", count: 1 }], total: 4 }]);
  assert.deepEqual(progressRows(null), []);
  assert.deepEqual(breakdownParts({ groups: [{ value: "wtg", count: 2 }, { bad: 1 }] }), [{ value: "wtg", count: 2 }]);
  assert.equal(donePercent([{ value: "fin", count: 3 }, { value: "ip", count: 1 }], ["fin"]), 75);
  assert.equal(donePercent([], ["fin"]), null);
});

test("which widgets a change makes stale, and what to watch", () => {
  assert.deepEqual(staleWidgets(W, "shot"), ["shots", "activity"]);
  assert.deepEqual(watchedTypes(W), ["shot", "task"]);
  // The feed: every project type the reader sees.
  const types = [{ key: "playlist", projectScoped: true }, { key: "person", projectScoped: false }, { key: "episode", projectScoped: true, enabled: false }];
  assert.deepEqual(watchedTypes(W, types), ["playlist", "shot", "task"]);
  assert.deepEqual(watchedTypes([W[0]], types), ["task"]);
  // A saved view's grid is about its view's type (kept as the widget's type); a note about nothing (ADR-0074).
  const grid = { key: "g", display: "grid", read: "view", type: "version", body: { view: 3 } };
  const note = { key: "n", display: "note", read: "none", type: "shot", body: {} };
  assert.deepEqual(watchedTypes([grid, note]), ["version"]);
  assert.deepEqual(staleWidgets([grid, note], "version"), ["g"]);
  assert.deepEqual(staleWidgets([grid, note], "shot"), []);
  assert.deepEqual(readManyBody([grid, note], 7).requests, [{ key: "g", read: "view", body: { view: 3 } }]);
  // A workload heatmap: tasks and bookings, from the workload model.
  const heat = { key: "h", display: "workload", read: "workload", body: { weeks: 4 } };
  assert.deepEqual(watchedTypes([heat], [], ["task", "booking"]), ["booking", "task"]);
  assert.deepEqual(watchedTypes([grid], [], ["task", "booking"]), ["version"]);
  assert.deepEqual(staleWidgets([heat, grid], "booking", ["task", "booking"]), ["h"]);
  assert.match(readManyBody([heat], null).requests[0]?.body.from, /^\d{4}-\d{2}-\d{2}$/);
});

test("record pages: notes on their page, the project on its overview, studio types under /data", () => {
  assert.equal(recordHref({ type: "note", id: 4 }, 7, { projectScoped: true }, "note"), "/projects/7/notes/4");
  assert.equal(recordHref({ type: "project", id: 7 }, 7, { projectScoped: false }), "/projects/7");
  assert.equal(recordHref({ type: "shot", id: 9 }, 7, { projectScoped: true }), "/projects/7/shot/9");
  assert.equal(recordHref({ type: "person", id: 2 }, 7, { projectScoped: false }), "/data/person/2");
  assert.equal(gridHref({ key: "n", display: "list", read: "query", type: "note", body: {} }, 7, { notesType: "note" }), "/projects/7/notes");
});

test("the list an administrator edits: the project's own, or a copy of the studio's with every display", () => {
  const odd = { key: "odd", display: "future", read: "count", body: { type: "shot" } };
  const settings = { "ui.overview": { widgets: [...W, odd], projects: { 7: { widgets: [odd] } } } };
  assert.deepEqual(editableWidgets(settings, 7), { widgets: [odd], own: true });
  assert.deepEqual(editableWidgets(settings, 8), { widgets: [...W, odd], own: false });
  assert.deepEqual(editableWidgets({}, 8), { widgets: [], own: false });
});

test("an activity widget narrowed to types watches and refreshes on those only (ADR-0103 slice 4)", () => {
  const feed = { key: "feed", display: "activity", read: "activity", body: { types: ["task"] } };
  const types = [
    { key: "shot", projectScoped: true },
    { key: "task", projectScoped: true },
  ];
  assert.deepEqual(watchedTypes([feed], types), ["task"]);
  assert.deepEqual(staleWidgets([feed], "shot"), []);
  assert.deepEqual(staleWidgets([feed], "task"), ["feed"]);
});
