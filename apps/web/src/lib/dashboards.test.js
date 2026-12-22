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
