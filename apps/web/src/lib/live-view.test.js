import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveView } from "./live-view.js";

/** @param {number} id @param {number} version @param {string} [name] */
const rec = (id, version, name = `r${id}`) => ({ type: "task", id, version, projectId: 1, fields: { name } });

test("a view message sets the ids and drops records that left", () => {
  const view = new LiveView(async () => []);
  view.apply({ t: "view", seq: 1, ids: [3, 1, 2] });
  view.put(rec(1, 1));
  view.put(rec(2, 1));
  view.apply({ t: "view", seq: 2, ids: [2, 4] });
  assert.deepEqual(view.ids, [2, 4]);
  assert.deepEqual([...view.records.keys()], [2]);
  assert.equal(view.ready, true);
});

test("deltas update records by key, append new rows, and remove rows", () => {
  const view = new LiveView(async () => []);
  let changes = 0;
  view.addEventListener("change", () => changes++);
  view.apply({ t: "view", seq: 1, ids: [1, 2, 3] });
  view.apply({
    t: "delta",
    seq: 2,
    changes: [
      { sub: "v1", op: "upsert", id: 2, record: rec(2, 2, "renamed") },
      { sub: "v1", op: "upsert", id: 9, record: rec(9, 1) },
      { sub: "v1", op: "remove", id: 1 },
    ],
  });
  assert.deepEqual(view.ids, [2, 3, 9]);
  assert.equal(view.records.get(2)?.fields.name, "renamed");
  assert.equal(view.position(9), 2);
  assert.equal(view.has(1), false);
  assert.equal(changes, 2);
});

test("a fetched record never replaces a newer version from a delta", async () => {
  /** @type {(v: any) => void} */
  let release = () => {};
  const view = new LiveView((ids) => new Promise((resolve) => (release = () => resolve(ids.map((id) => rec(id, 1, "old"))))));
  view.apply({ t: "view", seq: 1, ids: [1, 2] });
  const loading = view.ensure(0, 2);
  assert.deepEqual([...view.loading], [1, 2]);
  view.apply({ t: "delta", seq: 2, changes: [{ sub: "v1", op: "upsert", id: 1, record: rec(1, 2, "new") }] });
  release(null);
  await loading;
  assert.equal(view.records.get(1)?.fields.name, "new");
  assert.equal(view.records.get(2)?.fields.name, "old");
  assert.equal(view.loading.size, 0);
});

test("ensure fetches only missing rows, in pages of 200", async () => {
  /** @type {number[][]} */
  const calls = [];
  const view = new LiveView(async (ids) => {
    calls.push(ids);
    return ids.map((id) => rec(id, 1));
  });
  view.apply({ t: "view", seq: 1, ids: Array.from({ length: 450 }, (_, i) => i + 1) });
  view.put(rec(1, 1));
  await view.ensure(0, 450);
  assert.deepEqual(calls.map((c) => c.length), [200, 200, 49]);
  await view.ensure(0, 450);
  assert.equal(calls.length, 3);
});

test("an error message is kept for the page to show", () => {
  const view = new LiveView(async () => []);
  view.apply({ t: "error", message: "unknown field" });
  assert.equal(view.error, "unknown field");
});

test("linked columns survive deltas and are fetched again for loaded rows when stale", async () => {
  /** @type {number[][]} */
  const asked = [];
  const view = new LiveView(
    async () => [],
    async (ids) => {
      asked.push(ids);
      return Object.fromEntries(ids.map((id) => [id, { pic: `new${id}` }]));
    },
  );
  view.apply({ t: "view", seq: 1, ids: [1, 2, 3] });
  await view.ensure(0, 1);
  view.put({ ...rec(1, 1), columns: { pic: "a" } });
  view.put({ ...rec(2, 1), columns: { pic: "b" } });
  view.apply({ t: "delta", seq: 2, changes: [{ sub: "v1", op: "upsert", id: 1, record: rec(1, 2, "renamed") }] });
  assert.equal(view.columns.get(1)?.pic, "a", "a delta carries no columns and keeps the old ones");

  view.apply({ t: "columns_stale", ids: [1, 3] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked, [[1]], "only loaded rows are refreshed");
  assert.equal(view.columns.get(1)?.pic, "new1");

  // Other types changed: only the rows shown are fetched now, the rest when they are shown.
  view.apply({ t: "columns_stale", types: ["version"] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked[1], [1]);
  assert.equal(view.staleColumns.has(2), true);
  await view.ensure(0, 3);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked[2], [2]);

  // A view message after a reconnect marks kept rows stale.
  view.apply({ t: "view", seq: 5, ids: [1, 2, 3] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked[3], [1, 2]);

  view.apply({ t: "delta", seq: 3, changes: [{ sub: "v1", op: "remove", id: 2 }] });
  assert.equal(view.columns.has(2), false);
});

test("after a reload the next id list starts from no records, and a fetch from before keeps nothing", async () => {
  /** @type {() => void} */
  let release = () => {};
  const view = new LiveView((ids) => new Promise((resolve) => (release = () => resolve(ids.map((id) => rec(id, 1, "before"))))));
  view.apply({ t: "view", seq: 1, ids: [1, 2] });
  view.put(rec(1, 1, "hidden now"));
  const pending = view.ensure(0, 2);
  view.apply({ t: "reload" });
  assert.equal(view.records.size, 1, "kept until the new id list arrives");
  view.apply({ t: "view", seq: 5, ids: [1, 2] });
  assert.equal(view.records.size, 0);
  assert.equal(view.stale, false);
  release();
  await pending;
  assert.equal(view.records.size, 0, "the fetch that started before the reload is dropped");
});

test("an ordinary id list keeps the records held", () => {
  const view = new LiveView(async () => []);
  view.apply({ t: "view", seq: 1, ids: [1, 2] });
  view.put(rec(1, 1));
  view.apply({ t: "view", seq: 2, ids: [2, 1] });
  assert.deepEqual([...view.records.keys()], [1]);
});
