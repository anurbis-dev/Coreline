import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveView } from "./live-view.js";
import { rereadFields } from "./schema.js";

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
  // A view read whole (the board) asks for more rows at a time.
  view.apply({ t: "view", seq: 2, ids: Array.from({ length: 2500 }, (_, i) => i + 1) });
  await view.ensure(0, 2500, 1000);
  assert.deepEqual(calls.slice(3).map((c) => c.length), [1000, 1000, 50]);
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

test("query field values survive deltas and the shown rows are read again when stale (ADR-0070)", async () => {
  /** @type {number[][]} */
  const asked = [];
  const view = new LiveView(
    async (ids) => {
      asked.push(ids);
      return ids.map((id) => ({ ...rec(id, 2, "renamed"), fields: { name: "renamed", n_tasks: 10 + id } }));
    },
    null,
    ["n_tasks"],
  );
  view.active = true;
  view.apply({ t: "view", seq: 1, ids: [1, 2, 3] });
  view.put({ ...rec(1, 1), fields: { name: "r1", n_tasks: 4 } });
  view.put({ ...rec(2, 1), fields: { name: "r2", n_tasks: 0 } });
  view.shown = [0, 1];
  view.apply({ t: "delta", seq: 2, changes: [{ sub: "v1", op: "upsert", id: 1, record: rec(1, 2, "renamed") }] });
  assert.deepEqual(view.records.get(1)?.fields, { name: "renamed", n_tasks: 4 }, "a delta carries no value and keeps the old one");
  // The counted records changed: rows shown are read again now, the rest when shown.
  view.apply({ t: "columns_stale", types: ["task"] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked, [[1]]);
  assert.equal(view.records.get(1)?.fields.n_tasks, 11);
  assert.equal(view.unverified.has(2), true);
  await view.ensure(0, 2);
  assert.deepEqual(asked[1], [2]);
  // An edit of a row: the notice names it.
  view.apply({ t: "columns_stale", ids: [2] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked[2], [2]);
});

test("row-local formula values are taken from deltas, read formulas are kept and read again (ADR-0093)", async () => {
  const fields = /** @type {import("./schema.js").Field[]} */ ([
    { key: "name", type: "text" },
    { key: "double", type: "number", computed: true, formula: "local" },
    { key: "shot_code", type: "text", computed: true, formula: "read" },
    { key: "n_notes", type: "number", computed: true },
  ]);
  const computed = rereadFields(fields);
  assert.deepEqual(computed, ["shot_code", "n_notes"]);
  /** @type {number[][]} */
  const asked = [];
  const view = new LiveView(
    async (ids) => {
      asked.push(ids);
      return ids.map((id) => ({ ...rec(id, 3), fields: { name: "r", double: null, shot_code: "sh020", n_notes: 1 } }));
    },
    null,
    computed,
  );
  view.active = true;
  view.apply({ t: "view", seq: 1, ids: [1] });
  view.put({ ...rec(1, 1), fields: { name: "r", double: 10, shot_code: "sh010", n_notes: 1 } });
  view.shown = [0, 1];
  // A delta with the stamped value (an explicit null when empty) replaces it; the read formula keeps its old value.
  view.apply({ t: "delta", seq: 2, changes: [{ sub: "v1", op: "upsert", id: 1, record: { ...rec(1, 2), fields: { name: "r", double: null } } }] });
  assert.deepEqual(view.records.get(1)?.fields, { name: "r", double: null, shot_code: "sh010", n_notes: 1 });
  assert.equal(view.unverified.has(1), true);
  // The server names the edited row for the read formula: only then is it read again.
  view.apply({ t: "columns_stale", ids: [1] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked, [[1]]);
  assert.equal(view.records.get(1)?.fields.shot_code, "sh020");
});

test("query field values are read again after a reconnect and after a stale notice during a read (ADR-0070)", async () => {
  /** @type {number[][]} */
  const asked = [];
  let n = 0;
  /** @type {(() => void) | null} */
  let hold = null;
  const view = new LiveView(
    async (ids) => {
      asked.push(ids);
      const value = ++n;
      if (hold === null && n === 2) await new Promise((r) => (hold = () => r(undefined)));
      return ids.map((id) => ({ ...rec(id, 10 + value), fields: { name: `r${id}`, n_tasks: value } }));
    },
    null,
    ["n_tasks"],
  );
  view.active = true;
  view.apply({ t: "view", seq: 1, ids: [1] });
  await view.ensure(0, 1);
  assert.equal(view.records.get(1)?.fields.n_tasks, 1);
  // A reconnect: the id list again, then a catch-up delta without values. The row is still read again.
  view.apply({ t: "view", seq: 5, ids: [1] });
  view.apply({ t: "delta", seq: 6, changes: [{ sub: "v1", op: "upsert", id: 1, record: rec(1, 2, "renamed") }] });
  assert.equal(view.unverified.has(1), true);
  const reading = view.ensure(0, 1);
  // A change arrives while that read is on its way: the row is read once more when it ends.
  view.apply({ t: "columns_stale", types: ["task"] });
  hold?.();
  await reading;
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(asked.length, 3);
  assert.equal(view.records.get(1)?.fields.n_tasks, 3);
  assert.equal(view.unverified.has(1), false);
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

test("a stored snapshot draws before the server answers, and the id list that follows keeps its records", () => {
  const view = new LiveView(async () => []);
  let changes = 0;
  view.addEventListener("change", () => changes++);
  view.hydrate({ ids: [3, 1, 2], records: [rec(3, 1), rec(1, 1), rec(7, 1)], columns: [[3, { t: "u3" }], [9, { t: "u9" }]] });
  assert.equal(view.ready, true);
  assert.equal(view.hydrated, true);
  assert.equal(changes, 1);
  assert.deepEqual([...view.records.keys()].sort(), [1, 3], "records outside the ids are not taken");
  assert.deepEqual([...view.columns.keys()], [3]);
  view.hydrate({ ids: [5], records: [], columns: [] });
  assert.deepEqual(view.ids, [3, 1, 2], "a view that is ready is not filled again");
  view.apply({ t: "view", seq: 9, ids: [1, 3, 4], since: 5 });
  assert.equal(view.hydrated, false);
  assert.deepEqual([...view.records.keys()].sort(), [1, 3]);
});

test("after a catch-up reload rows stay on screen and are fetched again by key", async () => {
  /** @type {number[][]} */
  const asked = [];
  const view = new LiveView(async (ids) => {
    asked.push(ids);
    return ids.filter((id) => id !== 2).map((id) => rec(id, 2, "fresh"));
  });
  view.apply({ t: "view", seq: 1, ids: [1, 2, 3] });
  for (const id of [1, 2, 3]) view.put(rec(id, 1));
  view.shown = [0, 2];
  view.apply({ t: "reload", code: "catch_up" });
  assert.equal(view.recheck, true);
  assert.equal(view.stale, false);
  view.apply({ t: "view", seq: 50, ids: [1, 2, 3] });
  assert.equal(view.records.size, 3, "nothing thrown away: no placeholder frame");
  assert.deepEqual([...view.unverified].sort(), [1, 2, 3]);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked, [[1, 2]], "the rows shown are fetched again at once");
  assert.equal(view.records.get(1)?.fields.name, "fresh");
  assert.equal(view.unverified.has(1), false);
  assert.equal(view.unverified.has(2), false, "a row not sent back is not asked again on every draw");
  assert.equal(view.unverified.has(3), true, "rows off screen wait until they are shown");
  await view.ensure(2, 3);
  assert.equal(view.records.get(3)?.fields.name, "fresh");
});

test("a reload for access or schema still throws records away, even during a catch-up", () => {
  const view = new LiveView(async () => []);
  view.apply({ t: "view", seq: 1, ids: [1] });
  view.put(rec(1, 1));
  view.apply({ t: "reload", code: "catch_up" });
  view.apply({ t: "reload", code: "access" });
  view.apply({ t: "view", seq: 2, ids: [1] });
  assert.equal(view.records.size, 0);
  view.put(rec(1, 1));
  view.apply({ t: "reload" });
  view.apply({ t: "view", seq: 3, ids: [1] });
  assert.equal(view.records.size, 0, "a reload without a code counts as access");
});
