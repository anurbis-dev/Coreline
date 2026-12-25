import { test } from "node:test";
import assert from "node:assert/strict";
import { copyWidgets, dashboardHref } from "./dashboards.js";
import { drawable, gridHref, readManyBody, recordHref } from "./overview.js";

test("a dashboard opens under its project, or on the studio's page", () => {
  assert.equal(dashboardHref(7, 3), "/projects/7/dashboards/3");
  assert.equal(dashboardHref(null, 3), "/dashboards/3");
});

test("a copied page keeps its widgets with their places written in", () => {
  const copied = copyWidgets([
    { key: "a", display: "progress", read: "aggregate", body: { type: "task" } },
    { key: "b", display: "bar", read: "aggregate", body: { type: "task" }, grid: { x: 8, y: 0, w: 4, h: 3 } },
  ]);
  assert.deepEqual(
    copied.map((w) => [w.key, w.grid]),
    [
      ["a", { x: 0, y: 0, w: 8, h: 3 }],
      ["b", { x: 8, y: 0, w: 4, h: 3 }],
    ],
  );
});

test("outside a project, reads carry no project and links lead under /data", () => {
  const w = { key: "n", display: "bar", read: "aggregate", body: { type: "task" }, type: "task", filter: { field: "status", op: "is", value: "ip" } };
  assert.deepEqual(readManyBody([w, { key: "note", display: "note", read: "none", body: {} }], null, "UTC"), {
    timeZone: "UTC",
    requests: [{ key: "n", read: "aggregate", body: { type: "task" } }],
  });
  assert.equal(gridHref(w, null), `/data/task?f=${encodeURIComponent(JSON.stringify(w.filter))}`);
  assert.equal(gridHref({ ...w, type: "note" }, null, { notesType: "note" }), null);
  assert.equal(recordHref({ type: "task", id: 4 }, null, { projectScoped: true }), "/data/task/4");
  assert.equal(drawable([w, { key: "x", display: "future", read: "query", body: {} }, null]).length, 1);
});

test("tabs in the address: the open tab, and switching drops the old tab's selections", async () => {
  const { tabParam, tabSearch } = await import("./dashboards.js");
  assert.equal(tabParam("?tab=money&sel=a:1"), "money");
  assert.equal(tabParam(""), null);
  assert.equal(tabSearch("?sel=a:1&x=2", "money"), "?x=2&tab=money");
  assert.equal(tabSearch("?tab=money&sel=a:1", null), "");
});

test("slot candidates: shared, not about a record, of the place's kind", async () => {
  const { slotCandidates } = await import("./dashboards.js");
  /** @param {Partial<import("./dashboards.js").DashboardSummary>} o */
  const d = (o) => /** @type {import("./dashboards.js").DashboardSummary} */ ({ id: 1, scope: "project", project: 7, visibility: "shared", context: null, name: "", owner: { id: 1, name: "" }, roles: [], version: 1, updatedAt: "", editable: false, ...o });
  const list = [d({ id: 1 }), d({ id: 2, project: null }), d({ id: 3, visibility: "private" }), d({ id: 4, context: "shot" }), d({ id: 5, scope: "studio", project: null })];
  assert.deepEqual(slotCandidates(list, "project", 7).map((x) => x.id), [1, 2]);
  assert.deepEqual(slotCandidates(list, "project", null).map((x) => x.id), [2]);
  assert.deepEqual(slotCandidates(list, "studio", null).map((x) => x.id), [5]);
});

test("slot requests: unpins, then pins and moves in order, then defaults", async () => {
  const { slotRequests } = await import("./dashboards.js");
  assert.deepEqual(slotRequests({ pins: [1, 2, 3], defaults: {} }, { pins: [1, 2, 3], defaults: {} }, 7), []);
  assert.deepEqual(slotRequests({ pins: [1, 2, 3], defaults: { "": 4, lead: null } }, { pins: [3, 1, 5], defaults: { "": null, lead: 2 } }, 7), [
    { method: "DELETE", path: "/dashboards/2/pin?project=7" },
    { method: "PUT", path: "/dashboards/3/pin", body: { project: 7, position: 0 } },
    { method: "PUT", path: "/dashboards/5/pin", body: { project: 7, position: 2 } },
    { method: "PUT", path: "/dashboard-defaults", body: { project: 7, role: null, dashboard: null } },
    { method: "PUT", path: "/dashboard-defaults", body: { project: 7, role: "lead", dashboard: 2 } },
  ]);
  assert.deepEqual(slotRequests({ pins: [], defaults: {} }, { pins: [9], defaults: {} }, null), [{ method: "PUT", path: "/dashboards/9/pin", body: { project: null, position: 0 } }]);
});
