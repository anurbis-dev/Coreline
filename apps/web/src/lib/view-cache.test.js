import { test } from "node:test";
import assert from "node:assert/strict";
import { watchLocalDay } from "./local-day.js";
import { volatileFields } from "./schema.js";
import { ViewCache, movesWithDate, viewKey } from "./view-cache.js";

/** A fake connection: records subscriptions and lets a test send messages to them. */
function fakeRealtime() {
  /** @type {Map<number, { spec: any, handler: (msg: any) => void, since: number | null, seq: number | null }>} */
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
    /** @param {any} spec @param {(msg: any) => void} handler @param {number | null} [since] */
    subscribe(spec, handler, since = null) {
      const id = next++;
      subs.set(id, { spec, handler, since, seq: since });
      return {
        seq: () => subs.get(id)?.seq ?? null,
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
      for (const s of subs.values()) {
        if (typeof msg.seq === "number") s.seq = msg.seq;
        s.handler(msg);
      }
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

/** A store in memory with the methods the cache uses. */
function fakePersist() {
  /** @type {Map<string, any>} */
  const stored = new Map();
  /** @type {Map<string, () => any>} */
  const dirty = new Map();
  let invalidated = 0;
  /** @type {string[]} */
  const discarded = [];
  return {
    stored,
    dirty,
    discarded,
    get invalidated() {
      return invalidated;
    },
    /** @type {Map<string, any>} preloaded with the page */
    preloaded: new Map(),
    /** @param {string} key */
    has(key) {
      return stored.has(key);
    },
    /** @param {string} key */
    take(key) {
      const v = this.preloaded.get(key);
      this.preloaded.delete(key);
      return v;
    },
    /** @param {string} key */
    async read(key) {
      return stored.get(key);
    },
    /** @param {string} key @param {() => any} snapshot */
    save(key, snapshot) {
      dirty.set(key, snapshot);
    },
    /** @param {string} key */
    discard(key) {
      discarded.push(key);
    },
    opened() {},
    invalidate() {
      invalidated++;
    },
    /** What a write now would store. */
    flush() {
      for (const [key, snapshot] of dirty) {
        const s = snapshot();
        if (s) stored.set(key, structuredClone(s));
      }
      dirty.clear();
    },
  };
}

const rec = (/** @type {number} */ id, version = 1) => ({ type: "task", id, version, projectId: 1, fields: { name: `t${id}` } });

test("a view the store holds is drawn before subscribing, and subscribes from its seq (ADR-0057)", () => {
  const rt = fakeRealtime();
  const persist = fakePersist();
  persist.preloaded.set(viewKey({ type: "task" }), { ids: [2, 1], seq: 30, records: [rec(2), rec(1)], columns: [] });
  const cache = new ViewCache(rt.subscribe.bind(rt), { persist });
  const { view } = cache.open({ type: "task" }, source);
  assert.equal(view.ready, true, "drawn in the first frame");
  assert.deepEqual(view.ids, [2, 1]);
  assert.equal(view.records.size, 2);
  assert.equal([...rt.subs.values()][0]?.since, 30);
  cache.forgetAll();
});

test("while a since subscription catches up the view is stored with the old seq, then with the live one", () => {
  const rt = fakeRealtime();
  const persist = fakePersist();
  const key = viewKey({ type: "task" });
  persist.preloaded.set(key, { ids: [1], seq: 30, records: [rec(1)], columns: [] });
  const cache = new ViewCache(rt.subscribe.bind(rt), { persist });
  cache.open({ type: "task" }, source);
  rt.sendAll({ t: "view", seq: 50, ids: [1, 2], since: 30 });
  persist.flush();
  assert.equal(persist.stored.get(key).seq, 30, "records are those of seq 30 until the catch-up ends");
  assert.deepEqual(persist.stored.get(key).ids, [1, 2]);
  rt.sendAll({ t: "delta", seq: 50, changes: [{ sub: "v1", op: "upsert", id: 1, record: rec(1, 2) }] });
  persist.flush();
  assert.equal(persist.stored.get(key).seq, 30);
  rt.sendAll({ t: "caught_up" });
  rt.sendAll({ t: "delta", seq: 52, changes: [{ sub: "v1", op: "upsert", id: 2, record: rec(2, 1) }] });
  persist.flush();
  assert.equal(persist.stored.get(key).seq, 52);
  assert.deepEqual(persist.stored.get(key).records.map((/** @type {any} */ r) => [r.id, r.version]), [[1, 2], [2, 1]]);
  cache.forgetAll();
});

test("a view is not stored before its id list, after a reload, or with records fetched again after a catch-up", () => {
  const rt = fakeRealtime();
  const persist = fakePersist();
  const key = viewKey({ type: "task" });
  const cache = new ViewCache(rt.subscribe.bind(rt), { persist });
  const { view } = cache.open({ type: "task" }, source);
  view.dispatchEvent(new Event("change"));
  persist.flush();
  assert.equal(persist.stored.has(key), false, "no id list yet");
  rt.sendAll({ t: "view", seq: 5, ids: [1, 2] });
  view.put(rec(1));
  view.put(rec(2));
  persist.flush();
  assert.equal(persist.stored.get(key).seq, 5);
  rt.sendAll({ t: "reload", code: "catch_up" });
  assert.equal(persist.invalidated, 0, "a catch-up reload clears nothing");
  view.dispatchEvent(new Event("change"));
  persist.flush();
  assert.equal(persist.stored.get(key).seq, 5, "not written while it waits for the new id list");
  rt.sendAll({ t: "view", seq: 90, ids: [1, 2] });
  persist.flush();
  assert.deepEqual(persist.stored.get(key).records, [], "records from before the catch-up are not stored as current");
  rt.sendAll({ t: "reload", code: "access" });
  assert.equal(persist.invalidated, 1, "access changed: everything stored is cleared");
  cache.forgetAll();
});

test("an idle view dropped by an access reload clears the store too, and half-typed searches are discarded", () => {
  const rt = fakeRealtime();
  const persist = fakePersist();
  const cache = new ViewCache(rt.subscribe.bind(rt), { persist });
  cache.open({ type: "task" }, source).release();
  rt.sendAll({ t: "view", seq: 1, ids: [] });
  rt.sendAll({ t: "reload", code: "access" });
  assert.equal(persist.invalidated, 1);
  assert.equal(rt.subs.size, 0);
  cache.open({ type: "task", filter: "sea" }, source).release(false);
  assert.deepEqual(persist.discarded, [viewKey({ type: "task", filter: "sea" })]);
  cache.forgetAll();
});

test("a stored view not read with the page is read before subscribing", async () => {
  const rt = fakeRealtime();
  const persist = fakePersist();
  persist.stored.set(viewKey({ type: "task" }), { ids: [4], seq: 12, records: [rec(4)], columns: [] });
  const cache = new ViewCache(rt.subscribe.bind(rt), { persist });
  const { view, release } = cache.open({ type: "task" }, source);
  assert.equal(rt.subs.size, 0, "waits for the read");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(view.ready, true);
  assert.deepEqual(view.ids, [4]);
  assert.equal([...rt.subs.values()][0]?.since, 12);
  release(false);
  // A view ended before its read finished never subscribes.
  persist.stored.set(viewKey({ type: "shot" }), { ids: [1], seq: 3, records: [], columns: [] });
  cache.open({ type: "shot" }, source).release(false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal([...rt.subs.values()].some((s) => s.spec.type === "shot"), false);
  cache.forgetAll();
});

test("a schema change ends only the idle views that read a touched type (ADR-0060)", () => {
  const rt = fakeRealtime();
  const persist = fakePersist();
  const cache = new ViewCache(rt.subscribe.bind(rt), { persist });
  cache.open({ type: "task" }, source).release();
  cache.open({ type: "note" }, source).release();
  cache.open({ type: "shot" }, source).release();
  const typesOf = /** @type {Record<string, string[] | undefined>} */ ({ task: ["task", "shot"], note: ["note"] });
  for (const s of rt.subs.values()) s.handler({ t: "view", seq: 1, ids: [], ...(typesOf[s.spec.type] ? { types: typesOf[s.spec.type] } : {}) });
  cache.schemaChanged(["shot"]);
  assert.deepEqual([...rt.subs.values()].map((s) => s.spec.type), ["note"], "task reads shot; the shot view's types are unknown");
  // A schema reload does not clear the store: the schema notice already dropped what it made old.
  const open = cache.open({ type: "note" }, source);
  rt.sendAll({ t: "reload", code: "schema" });
  assert.equal(persist.invalidated, 0);
  open.release();
  cache.forgetAll();
});

// --- The local date changes (ADR-0093) ---------------------------------------------------------------------------

const VOLATILE = new Set(["days_left"]);

test("a view moves with the date when its filter or sort names a today() formula or a relative date", () => {
  assert.equal(movesWithDate({ type: "task" }, VOLATILE), false);
  assert.equal(movesWithDate({ type: "task", filter: { field: "status", op: "is", value: "ip" } }, VOLATILE), false);
  assert.equal(movesWithDate({ type: "task", filter: { field: "days_left", op: "lt", value: 3 } }, VOLATILE), true);
  assert.equal(movesWithDate({ type: "task", filter: { and: [{ field: "status", op: "is", value: "ip" }, { not: { field: "shot.days_left", op: "gt", value: 0 } }] } }, VOLATILE), true);
  assert.equal(movesWithDate({ type: "task", sort: [{ field: "days_left", dir: "asc" }] }, VOLATILE), true);
  assert.equal(movesWithDate({ type: "task", filter: { field: "due", op: "in_last", value: { n: 7, unit: "day" } } }, VOLATILE), true);
  assert.equal(movesWithDate({ type: "task", filter: { field: "due", op: "lt", value: { unit: "day" } } }, VOLATILE), true);
  assert.equal(movesWithDate({ type: "task", filter: { field: "due", op: "lt", value: "2026-12-24" } }, VOLATILE), false);
  assert.equal(movesWithDate({ type: "task", filter: { field: "due", op: "between", value: [{ unit: "week" }, { unit: "week", offset: 1 }] } }, VOLATILE), true);
  assert.equal(movesWithDate({ type: "task", filter: { field: "due", op: "between", value: ["2026-12-01", "2026-12-24"] } }, VOLATILE), false);
  assert.equal(movesWithDate({ type: "task", filter: { field: "days_left_note", op: "is_null" } }, VOLATILE), false, "a key is matched whole");
});

test("the schema's volatile flag lists the formulas with today()", () => {
  const fields = /** @type {any[]} */ ([
    { key: "days_left", computed: true, formula: "read", volatile: true },
    { key: "remaining", computed: true, formula: "local" },
    { key: "bid", type: "duration" },
  ]);
  assert.deepEqual(volatileFields(fields), ["days_left"]);
});

/** A task with a today() formula whose value the server works out from `day`. */
function daySource(/** @type {{ day: string, reads: number[][] }} */ state) {
  return {
    fetchRecords: async (/** @type {number[]} */ ids) => {
      state.reads.push(ids);
      return ids.map((id) => ({ type: "task", id, version: 1, projectId: 1, fields: { name: `t${id}`, days_left: state.day === "2026-12-24" ? 2 : 1 } }));
    },
    computed: ["days_left"],
    volatile: ["days_left"],
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("after local midnight the shown rows' today() values are read again by key; the id list stays, nothing else moves", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date(2026, 11, 24, 23, 59).getTime() });
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const state = { day: "2026-12-24", reads: /** @type {number[][]} */ ([]) };
  const { view } = cache.open({ type: "task", filter: { field: "status", op: "is", value: "ip" } }, daySource(state));
  const plain = cache.open({ type: "shot" }, source).view;
  rt.sendAll({ t: "view", seq: 1, ids: [1, 2, 3] });
  await view.ensure(0, 2);
  assert.deepEqual(state.reads, [[1, 2]]);
  assert.equal(view.records.get(1)?.fields.days_left, 2);
  let changes = 0;
  view.addEventListener("change", () => changes++);
  const stop = watchLocalDay(() => cache.dayChanged(VOLATILE), { doc: null, win: null });
  t.mock.timers.tick(30_000);
  assert.equal(state.reads.length, 1, "not before midnight");
  state.day = "2026-12-25";
  t.mock.timers.tick(31_000);
  await flush();
  // Only the rows shown were read, by id; the third row waits until it is shown. No resend: the filter does not move.
  assert.deepEqual(state.reads, [[1, 2]].concat([[1, 2]]));
  assert.equal(view.records.get(1)?.fields.days_left, 1);
  assert.equal(view.records.get(1)?.fields.name, "t1");
  assert.deepEqual(view.ids, [1, 2, 3]);
  assert.equal(rt.resent, 0);
  assert.ok(changes > 0);
  assert.equal(plain.unverified.size, 0, "a view without today() formulas is left alone");
  stop();
});

test("a view filtered or sorted by a today() formula is asked for again when the date changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date(2026, 11, 24, 23, 59).getTime() });
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const state = { day: "2026-12-24", reads: /** @type {number[][]} */ ([]) };
  cache.open({ type: "task", filter: { field: "days_left", op: "lt", value: 2 } }, daySource(state));
  cache.open({ type: "task", sort: [{ field: "due", dir: "asc" }], filter: { field: "due", op: "in_next", value: { n: 7, unit: "day" } } }, source);
  cache.open({ type: "shot" }, source);
  rt.sendAll({ t: "view", seq: 1, ids: [1] });
  const stop = watchLocalDay(() => cache.dayChanged(VOLATILE), { doc: null, win: null });
  t.mock.timers.tick(61_000);
  assert.equal(rt.resent, 2, "the two views that move with the date, not the third");
  stop();
});

test("a read on its way at midnight does not count: the row is read once more", async () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  /** @type {((records: any[]) => void)[]} */
  const pending = [];
  const reads = /** @type {number[][]} */ ([]);
  const { view } = cache.open(
    { type: "task" },
    {
      fetchRecords: (ids) => {
        reads.push(ids);
        return new Promise((resolve) => pending.push(resolve));
      },
      computed: ["days_left"],
      volatile: ["days_left"],
    },
  );
  rt.sendAll({ t: "view", seq: 1, ids: [1] });
  const first = view.ensure(0, 1);
  view.records.set(1, { type: "task", id: 1, version: 1, projectId: 1, fields: { days_left: 2 } });
  cache.dayChanged(VOLATILE);
  pending.shift()?.([{ type: "task", id: 1, version: 1, projectId: 1, fields: { days_left: 2 } }]);
  await first;
  await flush();
  assert.equal(reads.length, 2, "read again after the stale answer");
  pending.shift()?.([{ type: "task", id: 1, version: 1, projectId: 1, fields: { days_left: 1 } }]);
  await flush();
  assert.equal(view.records.get(1)?.fields.days_left, 1);
});

test("columns through links that show a today() formula are fetched again when the date changes", async () => {
  const rt = fakeRealtime();
  const cache = new ViewCache(rt.subscribe.bind(rt));
  const fetched = /** @type {number[][]} */ ([]);
  const columnsSource = {
    ...source,
    fetchColumns: async (/** @type {number[]} */ ids) => {
      fetched.push(ids);
      return Object.fromEntries(ids.map((id) => [id, { "entity:shot.days_left": 1 }]));
    },
  };
  const { view } = cache.open({ type: "task", columns: [{ key: "entity:shot.days_left", path: "entity:shot.days_left" }] }, columnsSource);
  const other = cache.open({ type: "task", filter: { field: "status", op: "is", value: "ip" }, columns: [{ key: "entity:shot.code", path: "entity:shot.code" }] }, columnsSource);
  rt.sendAll({ t: "view", seq: 1, ids: [1, 2] });
  await view.ensure(0, 2);
  await other.view.ensure(0, 2);
  await flush();
  const before = fetched.length;
  cache.dayChanged(VOLATILE);
  await flush();
  assert.equal(fetched.length, before + 1, "only the view whose column shows the formula");
  assert.equal(rt.resent, 0);
});
