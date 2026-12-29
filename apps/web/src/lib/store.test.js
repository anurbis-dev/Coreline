import { test } from "node:test";
import assert from "node:assert/strict";
import { COLUMNS_MAX_AGE, DB_NAME, MAX_IDS, MAX_VIEWS, RECORDS_PER_VIEW, Store, meets, sameValue, staleTypes, storedThenFresh } from "./store.js";

// --- A small in-memory IndexedDB: enough of the API for the store (open with upgrade, transactions that commit when
// their last request is handled, abort, get/put/delete/clear). Values are cloned like the real thing does.

/** @param {() => void} fn */
const later = (fn) => setTimeout(fn, 0);

function fakeIndexedDB() {
  /** @type {Map<string, { version: number, stores: Map<string, Map<any, any>>, conns: Set<any> }>} */
  const dbs = new Map();
  let opens = 0;
  const factory = {
    get opens() {
      return opens;
    },
    dbs,
    /** @param {string} name @param {number} version */
    open(name, version) {
      opens++;
      /** @type {any} */
      const req = { result: null, error: null };
      later(() => {
        let data = dbs.get(name);
        const upgrade = !data || data.version < version;
        if (!data) dbs.set(name, (data = { version: 0, stores: new Map(), conns: new Set() }));
        const db = connection(data);
        req.result = db;
        if (upgrade) {
          data.version = version;
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };
  /** @param {{ version: number, stores: Map<string, Map<any, any>>, conns: Set<any> }} data */
  function connection(data) {
    const names = () => Object.assign([...data.stores.keys()], { contains: (/** @type {string} */ n) => data.stores.has(n) });
    /** @type {any} */
    const db = {
      get objectStoreNames() {
        return names();
      },
      /** @param {string} n */
      createObjectStore: (n) => data.stores.set(n, new Map()),
      /** @param {string} n */
      deleteObjectStore: (n) => data.stores.delete(n),
      close: () => data.conns.delete(db),
      /** @param {string[]} storeNames @param {string} mode */
      transaction: (storeNames, mode) => transaction(data, storeNames, mode),
    };
    data.conns.add(db);
    return db;
  }
  /**
   * @param {{ stores: Map<string, Map<any, any>> }} data
   * @param {string[]} storeNames
   * @param {string} mode
   */
  function transaction(data, storeNames, mode) {
    /** @type {Map<string, Map<any, any>>} */
    const staged = new Map(storeNames.map((n) => [n, new Map(data.stores.get(n))]));
    /** @type {(() => void)[]} */
    const queue = [];
    let aborted = false;
    let finishedTx = false;
    /** @type {any} */
    const tx = {
      error: null,
      abort() {
        if (finishedTx) return;
        aborted = true;
        finishedTx = true;
        queue.length = 0;
        later(() => tx.onabort?.());
      },
      /** @param {string} n */
      objectStore(n) {
        const store = staged.get(n);
        if (!store) throw new Error(`no store ${n} in this transaction`);
        /** @param {(s: Map<any, any>) => any} op */
        const request = (op) => {
          /** @type {any} */
          const req = { result: undefined, error: null };
          queue.push(() => {
            req.result = op(store);
            req.onsuccess?.();
          });
          if (queue.length === 1) pump();
          return req;
        };
        const writing = () => {
          if (mode !== "readwrite") throw new Error("read-only transaction");
        };
        return {
          /** @param {any} k */
          get: (k) => request((s) => (s.has(k) ? structuredClone(s.get(k)) : undefined)),
          /** @param {any} v @param {any} k */
          put: (v, k) => (writing(), request((s) => void s.set(k, structuredClone(v)))),
          /** @param {any} k */
          delete: (k) => (writing(), request((s) => void s.delete(k))),
          clear: () => (writing(), request((s) => void s.clear())),
        };
      },
    };
    function pump() {
      later(() => {
        while (queue.length && !aborted) {
          const job = /** @type {() => void} */ (queue.shift());
          job();
        }
        if (aborted || finishedTx) return;
        finishedTx = true;
        if (mode === "readwrite") for (const [n, s] of staged) data.stores.set(n, s);
        tx.oncomplete?.();
      });
    }
    // A transaction with no request completes too.
    later(() => {
      if (!queue.length && !finishedTx && !aborted) {
        finishedTx = true;
        tx.oncomplete?.();
      }
    });
    return tx;
  }
  return factory;
}

const wait = (/** @type {number} */ ms = 5) => new Promise((r) => setTimeout(r, ms));

/** @param {number} id @param {number} [version] */
const rec = (id, version = 1) => ({ type: "task", id, version, projectId: 1, fields: { name: `t${id}` } });

/**
 * A store on a fake database, flushing at once.
 * @param {ReturnType<typeof fakeIndexedDB>} idb
 * @param {Partial<import("./store.js").StoreOptions>} [options]
 */
function makeStore(idb, options = {}) {
  return new Store({
    idb: /** @type {any} */ (idb),
    idle: (fn) => fn(),
    flushEveryMs: 0,
    fetchEpoch: async () => ({ userId: 1, epoch: "e1" }),
    ...options,
  });
}

/** @param {Store} store */
async function settle(store) {
  for (let i = 0; i < 10; i++) {
    await wait(2);
    await store.writable;
    await store.flush();
  }
}

/**
 * Stores a view for user 1 at epoch e1 on the page `/tasks`, then returns a fresh store as after a reload.
 * @param {ReturnType<typeof fakeIndexedDB>} idb
 * @param {Partial<import("./store.js").StoredView>} [view]
 */
async function seeded(idb, view = {}) {
  const store = makeStore(idb);
  store.begin("/tasks");
  await store.adopt(1, "e1");
  await settle(store);
  store.opened("views", "k1", "/tasks");
  store.save("k1", () => ({ ids: [3, 1, 2], seq: 40, records: [rec(3), rec(1)], columns: [[3, { thumb: "u3" }]], ...view }));
  store.putDoc("schema:en:", { version: 7 }, store.generation);
  await settle(store);
  return store;
}

test("without IndexedDB the store does nothing and says so", async () => {
  const store = new Store({ idb: null });
  assert.equal(store.disabled, true);
  store.begin("/x");
  await store.adopt(1, "e1");
  assert.equal(store.take("k"), undefined);
  assert.equal(await store.read("k"), undefined);
  store.save("k", () => null);
  await store.flush();
});

test("a stored view is drawn after a reload for the same person and epoch, in the page-open read", async () => {
  const idb = fakeIndexedDB();
  await seeded(idb);
  const store = makeStore(idb);
  store.begin("/tasks");
  await store.adopt(1, "e1");
  assert.equal(store.trusted, true);
  const view = store.take("k1");
  assert.deepEqual(view?.ids, [3, 1, 2]);
  assert.equal(view?.seq, 40);
  assert.deepEqual(view?.records.map((r) => r.id), [3, 1]);
  assert.deepEqual(view?.columns, [[3, { thumb: "u3" }]]);
  assert.deepEqual(store.doc("schema:en:"), { version: 7 });
  assert.equal(store.take("k1"), undefined, "taken once; later opens read it again");
  assert.deepEqual((await store.read("k1"))?.ids, [3, 1, 2]);
});

test("another person's data is never handed out, and is cleared (rule 3)", async () => {
  const idb = fakeIndexedDB();
  await seeded(idb);
  const store = makeStore(idb, { fetchEpoch: async () => ({ userId: 2, epoch: "e1" }) });
  store.begin("/tasks");
  await store.adopt(2, "e1");
  assert.equal(store.take("k1"), undefined);
  assert.equal(store.doc("schema:en:"), undefined);
  assert.equal(await store.read("k1"), undefined);
  await store.writable;
  const stores = /** @type {any} */ (idb.dbs.get(DB_NAME)).stores;
  assert.equal(stores.get("views").size, 0, "the first person's views are gone from disk");
  assert.equal(stores.get("docs").size, 0);
  assert.deepEqual(stores.get("meta").get("owner"), { userId: 2, epoch: "e1" });
});

test("another epoch (permissions, schema or server version changed) clears everything", async () => {
  const idb = fakeIndexedDB();
  await seeded(idb);
  const store = makeStore(idb);
  store.begin("/tasks");
  await store.adopt(1, "e2");
  assert.equal(store.take("k1"), undefined);
  assert.equal(store.doc("schema:en:"), undefined);
  await store.writable;
  const stores = /** @type {any} */ (idb.dbs.get(DB_NAME)).stores;
  assert.equal(stores.get("views").size, 0);
  assert.deepEqual(stores.get("meta").get("owner"), { userId: 1, epoch: "e2" });
  assert.equal(store.trusted, true, "writes go on under the new epoch");
});

test("signing out removes everything stored", async () => {
  const idb = fakeIndexedDB();
  const store = await seeded(idb);
  await store.forget();
  const stores = /** @type {any} */ (idb.dbs.get(DB_NAME)).stores;
  for (const name of ["meta", "views", "docs"]) assert.equal(stores.get(name).size, 0, name);
  assert.equal(store.trusted, false);
  store.save("k2", () => ({ ids: [1], seq: 1, records: [], columns: [] }));
  await settle(store);
  assert.equal(stores.get("views").size, 0, "nothing is written after signing out");
});

test("a permission change clears the store, drops answers that started before, and resumes with the new epoch", async () => {
  const idb = fakeIndexedDB();
  let epoch = "e1";
  const store = makeStore(idb, { fetchEpoch: async () => ({ userId: 1, epoch }) });
  store.begin("/tasks");
  await store.adopt(1, "e1");
  store.save("k1", () => ({ ids: [1], seq: 5, records: [rec(1)], columns: [] }));
  await settle(store);
  const before = store.generation;
  epoch = "e2";
  store.invalidate();
  store.invalidate();
  // An answer requested before the change arrives after it: not stored.
  store.putDoc("schema:en:", { old: true }, before);
  assert.equal(store.doc("schema:en:"), undefined);
  await settle(store);
  const stores = /** @type {any} */ (idb.dbs.get(DB_NAME)).stores;
  assert.equal(stores.get("views").size, 0);
  assert.equal(stores.get("docs").size, 0);
  assert.deepEqual(stores.get("meta").get("owner"), { userId: 1, epoch: "e2" });
  store.save("k1", () => ({ ids: [1], seq: 9, records: [rec(1, 2)], columns: [] }));
  await settle(store);
  assert.equal(stores.get("views").get("k1").seq, 9);
});

test("a view that may not be stored now is skipped, and a tab whose database changed owner stops writing", async () => {
  const idb = fakeIndexedDB();
  const store = makeStore(idb);
  store.begin("/tasks");
  await store.adopt(1, "e1");
  store.save("k1", () => null);
  await settle(store);
  const stores = /** @type {any} */ (idb.dbs.get(DB_NAME)).stores;
  assert.equal(stores.get("views").size, 0);
  // Another tab signed in as someone else.
  const other = makeStore(idb, { fetchEpoch: async () => ({ userId: 2, epoch: "e1" }) });
  other.begin("/");
  await other.adopt(2, "e1");
  await other.writable;
  store.save("k1", () => ({ ids: [1], seq: 5, records: [rec(1)], columns: [] }));
  await settle(store);
  assert.equal(stores.get("views").size, 0, "user 1's tab wrote nothing into user 2's database");
  assert.equal(store.trusted, false);
});

test("caps: records per view, very long id lists, and the least recently used views go first", async () => {
  const idb = fakeIndexedDB();
  let now = 1000;
  const store = makeStore(idb, { now: () => now });
  store.begin("/");
  await store.adopt(1, "e1");
  const ids = Array.from({ length: 500 }, (_, i) => i + 1);
  store.save("big", () => ({ ids, seq: 1, records: ids.map((id) => rec(id)), columns: [] }));
  store.save("huge", () => ({ ids: Array.from({ length: MAX_IDS + 1 }, (_, i) => i), seq: 1, records: [], columns: [] }));
  await settle(store);
  const stores = /** @type {any} */ (idb.dbs.get(DB_NAME)).stores;
  assert.equal(stores.get("views").get("big").records.length, RECORDS_PER_VIEW);
  assert.equal(stores.get("views").has("huge"), false);
  for (let i = 0; i < MAX_VIEWS + 5; i++) {
    now += 10;
    store.save(`v${i}`, () => ({ ids: [1], seq: 1, records: [rec(1)], columns: [] }));
    await settle(store);
  }
  assert.equal(stores.get("views").size, MAX_VIEWS);
  assert.equal(stores.get("views").has("big"), false, "the oldest went first");
  assert.equal(stores.get("views").has(`v${MAX_VIEWS + 4}`), true);
});

test("old picture URLs are not drawn from the store", async () => {
  const idb = fakeIndexedDB();
  await seeded(idb);
  const store = makeStore(idb, { now: () => Date.now() + COLUMNS_MAX_AGE + 1000 });
  store.begin("/tasks");
  await store.adopt(1, "e1");
  const view = store.take("k1");
  assert.deepEqual(view?.ids, [3, 1, 2]);
  assert.deepEqual(view?.columns, []);
});

test("a slow page-open read is not waited for, and its data is not drawn", async () => {
  const idb = fakeIndexedDB();
  await seeded(idb);
  const store = makeStore(idb, { bootWaitMs: 0 });
  store.begin("/tasks");
  await store.adopt(1, "e1");
  assert.equal(store.take("k1"), undefined);
  await store.writable;
  assert.equal(store.trusted, true, "it may still write once the owner was checked");
});

test("the top bar's projects and UI settings: drawn from the store on any page, then checked with the server", async () => {
  const idb = fakeIndexedDB();
  const first = makeStore(idb);
  first.begin("/tasks");
  await first.adopt(1, "e1");
  await settle(first);
  const asked = storedThenFresh(first, "projects", async () => [{ id: 4, display: "Alpha" }]);
  assert.equal(asked.held, undefined, "nothing stored yet: the server's answer is waited for");
  assert.deepEqual(await asked.fresh, [{ id: 4, display: "Alpha" }]);
  await settle(first);

  // A reload on another page: the page-open read brings the list along without having opened it there.
  const store = makeStore(idb);
  store.begin("/projects/4/shot");
  await store.adopt(1, "e1");
  let requests = 0;
  const again = storedThenFresh(store, "projects", async () => {
    requests++;
    return [{ id: 4, display: "Alpha" }, { id: 5, display: "Beta" }];
  });
  assert.deepEqual(again.held, [{ id: 4, display: "Alpha" }]);
  assert.deepEqual(await again.fresh, [{ id: 4, display: "Alpha" }, { id: 5, display: "Beta" }]);
  assert.equal(requests, 1, "always checked with the server");
  assert.deepEqual(store.doc("projects"), [{ id: 4, display: "Alpha" }, { id: 5, display: "Beta" }], "a different answer is stored");

  const changedHere = storedThenFresh(store, "projects", async () => [], false);
  assert.equal(changedHere.held, undefined, "after this client changed it, the stored copy is not drawn");
  await changedHere.fresh;
});

test("an answer that started before a permission change is not stored", async () => {
  const idb = fakeIndexedDB();
  const store = makeStore(idb);
  store.begin("/");
  await store.adopt(1, "e1");
  await settle(store);
  /** @type {(v: unknown) => void} */
  let answer = () => {};
  const asked = storedThenFresh(store, "ui-settings", () => new Promise((r) => (answer = r)));
  store.invalidate();
  answer({ "ui.projectNav": { tabs: ["shot"] } });
  await asked.fresh;
  assert.equal(store.doc("ui-settings"), undefined);
});

test("answers compare by value", () => {
  assert.equal(sameValue({ a: [1, 2] }, { a: [1, 2] }), true);
  assert.equal(sameValue({ a: [1, 2] }, { a: [2, 1] }), false);
  assert.equal(sameValue(undefined, {}), false);
});

/** Schema versions as `/auth/me` names them (ADR-0060). */
const versions = (/** @type {Record<string, number>} */ typeVersions, metaVersion = 10) => ({ typeVersions, metaVersion });

/**
 * Stores, for user 1 at epoch e1 and the given versions: a task view reading task and shot, a note view, a view
 * from before ADR-0060 (no types), the schema, a record page's activity, and link names of both types.
 * @param {ReturnType<typeof fakeIndexedDB>} idb
 * @param {import("./store.js").Versions} at
 */
async function seededTyped(idb, at) {
  const store = makeStore(idb);
  store.begin("/p");
  await store.adopt(1, "e1", at);
  await settle(store);
  for (const [key, types] of /** @type {const} */ ([["tasks", ["task", "shot"]], ["notes", ["note"]], ["old", null]])) {
    store.opened("views", key, "/p");
    store.save(key, () => ({ ids: [1], seq: 5, records: [rec(1)], columns: [], types }));
  }
  store.putDoc("schema:en:", { version: 10 }, store.generation);
  store.putDoc("record:shot:3", { events: [] }, store.generation);
  store.putDoc("record:note:4", { events: [] }, store.generation);
  store.putDoc("names", { "shot:3": "sh010", "note:4": "Hello" }, store.generation);
  await settle(store);
}

test("a reload after a schema change drops only what views of the touched types stored (ADR-0060)", async () => {
  const idb = fakeIndexedDB();
  await seededTyped(idb, versions({ task: 1, shot: 1, note: 1 }));
  const store = makeStore(idb);
  store.begin("/p");
  /** @type {Set<string>[]} */
  const dropped = [];
  store.onDropTypes((t) => dropped.push(t));
  await store.adopt(1, "e1", versions({ task: 1, shot: 2, note: 1 }, 11));
  assert.equal(store.trusted, true, "the same epoch: the store stays");
  assert.equal(store.take("tasks"), undefined, "reads shot");
  assert.equal(store.take("old"), undefined, "does not say what it reads");
  assert.deepEqual(store.take("notes")?.ids, [1], "untouched: drawn from the store");
  assert.equal(store.doc("schema:en:"), undefined, "every schema document goes");
  assert.deepEqual(store.doc("names"), { "note:4": "Hello" });
  assert.deepEqual([...dropped[0] ?? []], ["shot"]);
  await settle(store);

  // On disk too, and the new versions are recorded: the next reload drops nothing more.
  const again = makeStore(idb);
  again.begin("/p");
  await again.adopt(1, "e1", versions({ task: 1, shot: 2, note: 1 }, 11));
  assert.equal(await again.read("tasks"), undefined);
  assert.equal(await again.readDoc("record:shot:3"), undefined);
  assert.deepEqual(await again.readDoc("record:note:4"), { events: [] });
  assert.deepEqual((await again.read("notes"))?.ids, [1]);
});

test("a schema notice drops the touched types at once, and a view of them waiting to be written is not stored", async () => {
  const idb = fakeIndexedDB();
  await seededTyped(idb, versions({ task: 1, shot: 1, note: 1 }));
  const store = makeStore(idb);
  store.begin("/p");
  await store.adopt(1, "e1", versions({ task: 1, shot: 1, note: 1 }));
  assert.ok(store.has("notes") && store.has("tasks"));
  store.save("tasks", () => ({ ids: [1, 2], seq: 6, records: [], columns: [], types: ["task", "shot"] }));
  store.dropTypes(["task"], versions({ task: 2, shot: 1, note: 1 }, 11));
  assert.equal(store.has("tasks"), false);
  assert.equal(store.has("notes"), true);
  await settle(store);
  const next = makeStore(idb);
  next.begin("/p");
  await next.adopt(1, "e1", versions({ task: 2, shot: 1, note: 1 }, 11));
  assert.equal(next.take("tasks"), undefined);
  assert.deepEqual(next.take("notes")?.ids, [1]);
  assert.deepEqual(next.doc("names"), { "shot:3": "sh010", "note:4": "Hello" }, "no names of task were stored");
});

test("stale types: versions that moved, types on one side only, and the metadata version alone", () => {
  const owner = { userId: 1, epoch: "e1", typeVersions: { task: 1, shot: 1 }, metaVersion: 10 };
  assert.equal(staleTypes(owner, versions({ task: 1, shot: 1 })), null);
  assert.equal(staleTypes(owner, null), null, "an older server says nothing");
  assert.deepEqual([...(staleTypes(owner, versions({ task: 1, shot: 2, asset: 3 })) ?? [])].sort(), ["asset", "shot"]);
  assert.deepEqual([...(staleTypes(owner, versions({ task: 1, shot: 1 }, 11)) ?? ["x"])], [], "only the schema documents");
  assert.equal(meets(null, new Set(["task"])), true);
  assert.equal(meets(["note"], new Set(["task"])), false);
});
