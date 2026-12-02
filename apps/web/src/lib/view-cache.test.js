import { test } from "node:test";
import assert from "node:assert/strict";
import { ViewCache, viewKey } from "./view-cache.js";

/** A fake connection: records subscriptions and lets a test send messages to them. */
function fakeRealtime() {
  /** @type {Map<number, { spec: any, handler: (msg: any) => void }>} */
  const subs = new Map();
  let next = 1;
  let stopped = 0;
  let resent = 0;
  return {
    subs,
    get stopped() {
      return stopped;
    },
    get resent() {
      return resent;
    },
    /** @param {any} spec @param {(msg: any) => void} handler */
    subscribe(spec, handler) {
      const id = next++;
      subs.set(id, { spec, handler });
      return {
        stop: () => {
          subs.delete(id);
          stopped++;
        },
        resend: () => {
          resent++;
        },
      };
    },
    /** @param {any} msg */
    sendAll(msg) {
      for (const s of subs.values()) s.handler(msg);
    },
  };
}

const source = { fetchRecords: async (/** @type {number[]} */ ids) => ids.map((id) => ({ type: "task", id, version: 1, projectId: 1, fields: {} })) };

test("view keys ignore the order of object keys but not of arrays", () => {
  assert.equal(viewKey({ type: "task", filter: { op: "is", field: "a" } }), viewKey({ filter: { field: "a", op: "is" }, type: "task" }));
  assert.notEqual(viewKey({ sort: [1, 2] }), viewKey({ sort: [2, 1] }));
  assert.equal(viewKey({ type: "task", sort: undefined }), viewKey({ type: "task" }));
});

test("a view opened again after its page closed is the same warm view, still subscribed", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const first = cache.open({ type: "task" }, source);
  rt.sendAll({ t: "view", seq: 1, ids: [1, 2] });
  first.release();
  assert.equal(rt.subs.size, 1, "the closed page's view stays subscribed");
  assert.equal(first.view.active, false);
  // A change while nobody shows the view still reaches it.
  rt.sendAll({ t: "delta", seq: 2, changes: [{ sub: "v1", op: "remove", id: 1 }] });
  const again = cache.open({ type: "task" }, source);
  assert.equal(again.view, first.view);
  assert.equal(again.view.active, true);
  assert.equal(again.view.ready, true);
  assert.deepEqual(again.view.ids, [2]);
  assert.equal(rt.subs.size, 1, "no second subscription");
  again.release();
  cache.forgetAll();
});

test("only a limited number of idle views stay subscribed, the oldest go first", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt), { maxIdle: { page: 2 } });
  for (const type of ["a", "b", "c"]) cache.open({ type }, source).release();
  assert.equal(rt.subs.size, 2);
  assert.deepEqual(
    [...rt.subs.values()].map((s) => s.spec.type),
    ["b", "c"],
  );
  cache.forgetAll();
});

test("a view in use is never dropped, and idle views end after the idle time", () => {
  const rt = fakeRealtime();
  let now = 0;
  const cache = new ViewCache(rt.subscribe.bind(rt), { maxIdle: { page: 0 }, idleMs: 1000, now: () => now });
  const shown = cache.open({ type: "a" }, source);
  cache.trim();
  assert.equal(rt.subs.size, 1);
  shown.release();
  assert.equal(rt.subs.size, 0, "beyond the idle limit of 0");

  const cache2 = new ViewCache(rt.subscribe.bind(rt), { maxIdle: { page: 5 }, idleMs: 1000, now: () => now });
  cache2.open({ type: "b" }, source).release();
  now = 500;
  cache2.trim();
  assert.equal(rt.subs.size, 1);
  now = 1000;
  cache2.trim();
  assert.equal(rt.subs.size, 0);
  assert.equal(cache2.sweeper, undefined, "no timer left when nothing is idle");
});

test("two pages share one view; it goes idle only when both released it, and twice releasing counts once", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt), { maxIdle: { page: 0 } });
  const a = cache.open({ type: "a" }, source);
  const b = cache.open({ type: "a" }, source);
  assert.equal(a.view, b.view);
  a.release();
  a.release();
  assert.equal(rt.subs.size, 1);
  assert.equal(b.view.active, true);
  b.release();
  assert.equal(rt.subs.size, 0);
});

test("a refused view is dropped when released, and schema changes drop idle views only", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const refused = cache.open({ type: "x" }, source);
  rt.sendAll({ t: "error", message: "no access" });
  refused.release();
  assert.equal(rt.subs.size, 0);

  const shown = cache.open({ type: "a" }, source);
  cache.open({ type: "b" }, source).release();
  assert.equal(rt.subs.size, 2);
  cache.schemaChanged();
  assert.deepEqual(
    [...rt.subs.values()].map((s) => s.spec.type),
    ["a"],
  );
  shown.release();
  cache.forgetAll();
});

test("an idle view applies deltas but fetches nothing until it is shown again", async () => {
  const rt = fakeRealtime();
  /** @type {number[][]} */
  const fetched = [];
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const opened = cache.open(
    { type: "a" },
    {
      fetchRecords: async (ids) => {
        fetched.push(ids);
        return ids.map((id) => ({ type: "a", id, version: 1, projectId: null, fields: {} }));
      },
      eager: 10,
    },
  );
  rt.sendAll({ t: "view", seq: 1, ids: [1, 2] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(fetched, [[1, 2]]);
  opened.release();
  rt.sendAll({ t: "delta", seq: 2, changes: [{ sub: "v1", op: "upsert", id: 3, record: { type: "a", id: 3, version: 1, projectId: null, fields: {} } }] });
  rt.sendAll({ t: "view", seq: 3, ids: [1, 2, 3, 4] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(fetched, [[1, 2]], "nothing fetched while idle");
  cache.open({ type: "a" }, { fetchRecords: async () => [] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(fetched, [[1, 2], [4]], "the missing row is fetched once shown, by the first opener's fetcher");
  cache.forgetAll();
});

test("a view that got rows at the end while idle asks again for its order, keeping its records", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const spec = { type: "a", sort: [{ field: "name", dir: "asc" }] };
  const first = cache.open(spec, source);
  rt.sendAll({ t: "view", seq: 1, ids: [1, 2] });
  first.view.put({ type: "a", id: 1, version: 1, projectId: null, fields: {} });
  first.release();
  cache.open(spec, source).release();
  assert.equal(rt.resent, 0, "an ordered view is not asked for again");
  rt.sendAll({ t: "delta", seq: 2, changes: [{ sub: "v1", op: "upsert", id: 3, record: { type: "a", id: 3, version: 1, projectId: null, fields: {} } }] });
  assert.equal(first.view.unordered, true);
  const again = cache.open(spec, source);
  assert.equal(rt.resent, 1);
  assert.equal(rt.stopped, 0, "the same subscription, asked again from its last change");
  rt.sendAll({ t: "view", seq: 3, ids: [3, 1, 2] });
  assert.deepEqual(again.view.ids, [3, 1, 2]);
  assert.equal(again.view.unordered, false);
  assert.deepEqual([...again.view.records.keys()].sort(), [1, 3]);
  again.release();
  cache.forgetAll();
});

test("a view released as not worth keeping ends at once unless another page shows it", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  cache.open({ type: "a", q: "sh" }, source).release(false);
  assert.equal(rt.subs.size, 0);
  const a = cache.open({ type: "b" }, source);
  cache.open({ type: "b" }, source).release(false);
  assert.equal(rt.subs.size, 1, "still shown by the other page");
  a.release();
  cache.forgetAll();
});

test("record views have their own idle limit, so clicking through records keeps the pages' lists", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt), { maxIdle: { page: 2, record: 2 } });
  cache.open({ type: "shot" }, source).release();
  cache.open({ type: "task" }, source).release();
  for (const id of [1, 2, 3, 4]) cache.open({ type: "task", filter: { field: "id", op: "is", value: id } }, { ...source, pool: "record" }).release();
  const left = [...rt.subs.values()].map((s) => viewKey(s.spec));
  assert.equal(left.length, 4);
  assert.ok(left.includes(viewKey({ type: "shot" })) && left.includes(viewKey({ type: "task" })));
  cache.forgetAll();
});

test("a reload drops an idle view, whose records may hold fields no longer visible", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const first = cache.open({ type: "a" }, source);
  rt.sendAll({ t: "view", seq: 1, ids: [1] });
  first.view.put({ type: "a", id: 1, version: 1, projectId: null, fields: { secret: "x" } });
  first.release();
  rt.sendAll({ t: "reload" });
  assert.equal(rt.subs.size, 0);
  const again = cache.open({ type: "a" }, source);
  assert.notEqual(again.view, first.view);
  assert.equal(again.view.records.size, 0);
  again.release();
  cache.forgetAll();
});

test("a view refused while idle subscribes anew when opened again", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const first = cache.open({ type: "a" }, source);
  first.release();
  rt.sendAll({ t: "error", message: "at most 50 subscriptions per connection" });
  const again = cache.open({ type: "a" }, source);
  assert.notEqual(again.view, first.view);
  assert.equal(again.view.error, null);
  assert.equal(rt.subs.size, 1);
  again.release();
  cache.forgetAll();
});

test("a view shown during a schema change is not kept when its page lets it go", () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const shown = cache.open({ type: "a" }, source);
  cache.schemaChanged();
  assert.equal(rt.subs.size, 1);
  shown.release();
  assert.equal(rt.subs.size, 0);
  cache.open({ type: "a" }, source).release();
  assert.equal(rt.subs.size, 1, "a view opened after the change is kept");
  cache.forgetAll();
});

test("pictures that went stale while idle are fetched when the view is shown again", async () => {
  const rt = fakeRealtime();
  /** @type {number[][]} */
  const columnFetches = [];
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const withColumns = {
    fetchRecords: source.fetchRecords,
    fetchColumns: async (/** @type {number[]} */ ids) => {
      columnFetches.push(ids);
      return Object.fromEntries(ids.map((id) => [id, { thumbnail: { url: `u${id}` } }]));
    },
  };
  const first = cache.open({ type: "a", columns: [{ thumbnail: true }] }, withColumns);
  rt.sendAll({ t: "view", seq: 1, ids: [1, 2] });
  await first.view.ensure(0, 2);
  first.release();
  rt.sendAll({ t: "columns_stale", ids: [2] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(columnFetches, [], "nothing fetched while idle");
  cache.open({ type: "a", columns: [{ thumbnail: true }] }, withColumns);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(columnFetches, [[2]]);
  cache.forgetAll();
});
