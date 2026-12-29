// The browser's persistent cache under the warm views (ADR-0057): one IndexedDB database holding one person's views
// (ordered ids, `seq`, the records loaded in the first rows, as the server sent them) and small documents (schema,
// link names, a record page's activity). Data is used only after the server confirmed the same person and the same
// cache epoch; anything else clears it. Reads on a page open are one transaction; writes wait for an idle moment.
// Without IndexedDB, or after any IndexedDB error, every method does nothing and the client works as before.

import { currentLanguage } from "../i18n/index.js";

/**
 * @typedef {import("./live-view.js").RecordData} RecordData
 * @typedef {{ ids: number[], seq: number, records: RecordData[], columns: [number, Record<string, any>][], types?: string[] | null }} StoredView
 *   `types`: every entity type the view reads, as the server said (ADR-0060); missing on views stored before it
 * @typedef {StoredView & { key: string, columnsAt: number }} ViewRow
 * @typedef {{ views: string[], docs: string[], at: number }} PageEntry
 * @typedef {{ views: Record<string, { bytes: number, at: number, types?: string[] | null }>, docs: Record<string, number>, pages: Record<string, PageEntry> }} Index
 * @typedef {{ typeVersions: Record<string, number>, metaVersion: number | null }} Versions the server's schema versions (ADR-0060)
 * @typedef {{ userId: number, epoch: string | null, typeVersions?: Record<string, number>, metaVersion?: number | null }} Owner
 * @typedef {{ owner: Owner | null, index: Index | null, views: Map<string, ViewRow>, docs: Map<string, any> }} BootRead
 * @typedef {{
 *   idb?: IDBFactory | null,
 *   name?: string,
 *   now?: () => number,
 *   idle?: (fn: () => void) => void,
 *   fetchEpoch?: () => Promise<{ userId: number, epoch: string, versions?: Versions | null } | null>,
 *   bootWaitMs?: number,
 *   flushEveryMs?: number,
 * }} StoreOptions
 */

export const DB_NAME = "coreline-cache";
/** Bumped when the stores change shape; an unknown older version drops every store (all of it can be fetched again). */
export const DB_VERSION = 1;
const STORES = ["meta", "views", "docs"];
/** Views kept, and their estimated total size (JSON length). */
export const MAX_VIEWS = 40;
export const MAX_VIEW_BYTES = 40 * 1024 * 1024;
/** Records stored per view: the first rows, which is what a page draws first. */
export const RECORDS_PER_VIEW = 300;
/** A view with more ids than this is not stored. */
export const MAX_IDS = 20_000;
export const MAX_DOCS = 300;
/** Views and documents remembered per page address, and addresses remembered. */
const PAGE_KEYS = 12;
const MAX_PAGES = 60;
/** Signed picture URLs last at least five hours; older stored ones are not drawn. */
export const COLUMNS_MAX_AGE = 3 * 3600_000;
/** Documents every page may need: read with every page open. */
// The top bar's project list and studio UI settings are on every page too.
// The studio schema is stored per language (ADR-0119): the page's own is read.
const ALWAYS_DOCS = () => [`schema:${currentLanguage()}:`, "names", "projects", "ui-settings", "marks"];

/** @returns {Index} */
const emptyIndex = () => ({ views: {}, docs: {}, pages: {} });

/**
 * @template T
 * @param {IDBRequest<T>} req
 * @returns {Promise<T>}
 */
function done(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * @param {IDBTransaction} tx
 * @returns {Promise<void>}
 */
function finished(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("aborted"));
  });
}

export class Store {
  /** Off after any IndexedDB error, or when there is none. */
  disabled = false;
  /** @type {IDBDatabase | null} */
  db = null;
  /** @type {Promise<IDBDatabase | null> | null} */
  opening = null;
  /** @type {Promise<BootRead | null> | null} */
  boot = null;
  bootStarted = 0;
  /** The person and epoch this tab validated with the server; writes need both. */
  /** @type {number | null} */
  userId = null;
  /** @type {string | null} */
  epoch = null;
  /** @type {Owner | null} what `adopt` was last asked for */
  target = null;
  /** The server's schema versions this tab's stored data agrees with (ADR-0060). @type {Versions | null} */
  versions = null;
  /** @type {Set<(types: Set<string>) => void>} */
  dropListeners = new Set();
  /** Bumped whenever stored data is thrown away: work started before stores nothing. */
  generation = 0;
  /** What the page-open read found, usable once validated. */
  /** @type {Map<string, ViewRow>} */
  views = new Map();
  /** @type {Map<string, any>} */
  docs = new Map();
  /** The index as last read or written: which views and documents exist. */
  /** @type {Index} */
  index = emptyIndex();
  /** @type {Map<string, () => StoredView | null>} */
  dirtyViews = new Map();
  /** @type {Map<string, any>} */
  dirtyDocs = new Map();
  /** @type {Set<string>} views to delete with the next write */
  discarded = new Set();
  /** @type {Set<string>} views and documents used since the last write (their last use moves) */
  touched = new Set();
  /** @type {Map<string, { views: Set<string>, docs: Set<string> }>} page address → what it opened since the last write */
  pageUses = new Map();
  flushScheduled = false;
  lastFlush = 0;
  /** Resolves when the store may be written: the owner check (and a clear, when needed) has run. */
  /** @type {Promise<void>} */
  writable = Promise.resolve();
  invalidateTimer = /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined);

  /** @param {StoreOptions} [options] */
  constructor(options = {}) {
    this.idb = options.idb === undefined ? globalIndexedDB() : options.idb;
    this.name = options.name ?? DB_NAME;
    this.now = options.now ?? (() => Date.now());
    this.idle = options.idle ?? defaultIdle;
    this.fetchEpoch = options.fetchEpoch ?? (async () => null);
    this.bootWaitMs = options.bootWaitMs ?? 200;
    this.flushEveryMs = options.flushEveryMs ?? 2000;
    if (!this.idb) this.disabled = true;
  }

  /** @type {Set<() => void>} called whenever stored data is thrown away */
  clearListeners = new Set();

  /**
   * Calls `fn` whenever stored data is thrown away (sign-out, another person, a permission or schema change), so
   * holders of data that would be stored again from memory drop it too.
   * @param {() => void} fn
   */
  onClear(fn) {
    this.clearListeners.add(fn);
  }

  cleared() {
    for (const fn of this.clearListeners) fn();
  }

  /**
   * Calls `fn` with the entity types whose stored data was dropped after a schema change (ADR-0060), so holders of
   * data of those types in memory drop it too.
   * @param {(types: Set<string>) => void} fn
   */
  onDropTypes(fn) {
    this.dropListeners.add(fn);
  }

  /** Whether stored data may be used and written now. */
  get trusted() {
    return !this.disabled && this.userId !== null && this.epoch !== null;
  }

  /** @returns {Promise<IDBDatabase | null>} */
  open() {
    if (this.disabled || !this.idb) return Promise.resolve(null);
    if (!this.opening) {
      const idb = this.idb;
      this.opening = new Promise((resolve) => {
        let req;
        try {
          req = idb.open(this.name, DB_VERSION);
        } catch {
          this.fail();
          resolve(null);
          return;
        }
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
          for (const name of STORES) db.createObjectStore(name);
        };
        req.onsuccess = () => {
          this.db = req.result;
          // Another tab upgrading the database: let it, and stop using this one.
          this.db.onversionchange = () => {
            this.db?.close();
            this.fail();
          };
          resolve(this.db);
        };
        req.onerror = () => {
          this.fail();
          resolve(null);
        };
        req.onblocked = () => {
          this.fail();
          resolve(null);
        };
      });
    }
    return this.opening;
  }

  fail() {
    this.disabled = true;
    this.views.clear();
    this.docs.clear();
    this.dirtyViews.clear();
    this.dirtyDocs.clear();
  }

  /**
   * Starts the page-open read, before the session is known: owner, index, and the views and documents the address
   * opened last time. Nothing read is used until `adopt` confirms the owner and the epoch.
   * @param {string} address path and query of the page being opened
   */
  begin(address) {
    if (this.disabled || this.boot) return;
    this.bootStarted = this.now();
    this.boot = this.open().then(async (db) => {
      if (!db) return null;
      try {
        const tx = db.transaction(STORES, "readonly");
        const meta = tx.objectStore("meta");
        /** @type {BootRead} */
        const read = { owner: null, index: null, views: new Map(), docs: new Map() };
        const ownerReq = meta.get("owner");
        const indexReq = meta.get("index");
        indexReq.onsuccess = () => {
          const index = /** @type {Index | undefined} */ (indexReq.result);
          if (!index) return;
          const page = index.pages[address];
          for (const key of page?.views ?? []) {
            const r = tx.objectStore("views").get(key);
            r.onsuccess = () => r.result && read.views.set(key, r.result);
          }
          for (const key of new Set([...ALWAYS_DOCS(), ...(page?.docs ?? [])])) {
            const r = tx.objectStore("docs").get(key);
            r.onsuccess = () => r.result !== undefined && read.docs.set(key, r.result);
          }
        };
        await finished(tx);
        read.owner = ownerReq.result ?? null;
        read.index = indexReq.result ?? null;
        return read;
      } catch {
        this.fail();
        return null;
      }
    });
  }

  /**
   * The server confirmed who is signed in and the cache epoch: stored data of that person and epoch becomes usable,
   * anything else is cleared before it can be read. Waits for the page-open read for a short while only.
   * @param {number} userId
   * @param {string | null} epoch null when not known yet (after signing in); it is then asked for
   * @param {Versions | null} [versions] the server's schema versions: stored data of types whose version moved is
   *   dropped before anything is drawn (ADR-0060)
   */
  async adopt(userId, epoch, versions = null) {
    if (this.disabled) return;
    // The same person again (a second call for one sign-in, or no epoch to compare): nothing to do.
    if (this.target && this.target.userId === userId && (epoch === null || epoch === this.target.epoch)) return;
    this.target = { userId, epoch };
    this.versions = versions;
    this.generation++;
    this.views.clear();
    this.docs.clear();
    this.dirtyViews.clear();
    this.dirtyDocs.clear();
    this.userId = userId;
    this.epoch = null;
    const generation = this.generation;
    if (!this.boot) this.begin("");
    const boot = /** @type {Promise<BootRead | null>} */ (this.boot);
    const wait = Math.max(0, this.bootStarted + this.bootWaitMs - this.now());
    const inTime = await Promise.race([boot, new Promise((r) => setTimeout(() => r(undefined), wait))]);
    if (generation !== this.generation || this.disabled) return;
    if (epoch === null) {
      const fresh = await this.fetchEpoch().catch(() => null);
      if (generation !== this.generation) return;
      if (!fresh || fresh.userId !== userId) {
        this.userId = null;
        this.target = null;
        return;
      }
      epoch = fresh.epoch;
      this.target = { userId, epoch };
      if (fresh.versions) versions = this.versions = fresh.versions;
    }
    const known = /** @type {BootRead | null | undefined} */ (inTime);
    if (known && known.owner?.userId === userId && known.owner.epoch === epoch) {
      this.epoch = epoch;
      this.index = known.index ?? emptyIndex();
      this.views = known.views;
      this.docs = known.docs;
      // Schema changes since the data was stored: their types go before the first frame, in memory now and on disk
      // before the next write.
      const stale = staleTypes(known.owner, versions);
      if (stale) {
        this.forgetInMemory(stale);
        const owner = { userId, epoch, ...versions };
        this.writable = this.purge(stale, owner).catch(() => this.fail());
      } else this.writable = Promise.resolve();
      return;
    }
    // Read too late, or someone else's, or another epoch: nothing is drawn from it. In the background, check the
    // owner again and clear what does not belong; writes wait for that.
    const owned = epoch;
    this.writable = (async () => {
      const read = known === undefined ? await boot : known;
      if (generation !== this.generation) return;
      if (read && read.owner?.userId === userId && read.owner.epoch === owned) {
        this.index = read.index ?? emptyIndex();
        const stale = staleTypes(read.owner, versions);
        if (stale) await this.purge(stale, { userId, epoch: owned, ...versions });
      } else {
        await this.clear({ userId, epoch: owned, ...(versions ?? {}) });
        this.index = emptyIndex();
      }
      if (generation === this.generation && !this.disabled) this.epoch = owned;
    })().catch(() => this.fail());
  }

  /** Signed out, or the session is gone: everything stored is removed. */
  async forget() {
    this.target = null;
    this.generation++;
    this.cleared();
    this.userId = null;
    this.epoch = null;
    this.views.clear();
    this.docs.clear();
    this.dirtyViews.clear();
    this.dirtyDocs.clear();
    this.touched.clear();
    this.pageUses.clear();
    this.index = emptyIndex();
    if (this.disabled) return;
    this.writable = this.clear(null).catch(() => this.fail());
    await this.writable;
  }

  /**
   * Permissions or the schema changed on the server (a `reload` that is not a catch-up, or a schema notice): nothing
   * stored may be shown again. Clears at once in memory; the database is cleared and the new epoch asked for once,
   * for a burst of notices.
   */
  invalidate() {
    if (this.disabled || this.userId === null) return;
    this.generation++;
    this.cleared();
    this.epoch = null;
    this.views.clear();
    this.docs.clear();
    this.dirtyViews.clear();
    this.dirtyDocs.clear();
    this.touched.clear();
    this.pageUses.clear();
    this.index = emptyIndex();
    if (this.invalidateTimer !== undefined) return;
    const userId = this.userId;
    /** @type {() => void} */
    let release = () => {};
    this.writable = new Promise((r) => (release = r));
    this.invalidateTimer = setTimeout(async () => {
      this.invalidateTimer = undefined;
      const generation = this.generation;
      try {
        await this.clear({ userId, epoch: null });
        const fresh = await this.fetchEpoch().catch(() => null);
        // Another notice came meanwhile: its own round asks again.
        if (this.invalidateTimer !== undefined || this.userId !== userId) return;
        if (!fresh || fresh.userId !== userId) return;
        if (fresh.versions) this.versions = fresh.versions;
        await this.writeOwner({ userId, epoch: fresh.epoch, ...(this.versions ?? {}) });
        if (this.userId === userId && this.invalidateTimer === undefined && generation === this.generation) this.epoch = fresh.epoch;
      } catch {
        this.fail();
      } finally {
        release();
      }
    }, 0);
  }

  /**
   * Removes every view and document; with an owner, records it as the new owner.
   * @param {Owner | null} owner
   */
  async clear(owner) {
    const db = await this.open();
    if (!db) return;
    const tx = db.transaction(STORES, "readwrite");
    for (const name of STORES) tx.objectStore(name).clear();
    if (owner) {
      tx.objectStore("meta").put(owner, "owner");
      tx.objectStore("meta").put(emptyIndex(), "index");
    }
    await finished(tx);
  }

  /** @param {Owner} owner */
  async writeOwner(owner) {
    const db = await this.open();
    if (!db) return;
    const tx = db.transaction(["meta"], "readwrite");
    tx.objectStore("meta").put(owner, "owner");
    await finished(tx);
  }

  // --- Schema changes per type (ADR-0060) ----------------------------------------------------------

  /**
   * The schema changed on the server for some types (a `schema` notice that names them): what views of those types
   * stored is dropped, in memory at once and on disk before the next write; every other view stays stored.
   * @param {string[]} types the touched entity types
   * @param {Versions} versions the server's versions after the change
   */
  dropTypes(types, versions) {
    if (this.disabled || this.userId === null) return;
    const touched = new Set(types);
    this.versions = versions;
    // Answers that started before (link names, a schema) are not stored; views waiting to be written are checked.
    this.generation++;
    this.dirtyDocs.clear();
    for (const [key, snapshot] of [...this.dirtyViews]) {
      const s = snapshot();
      if (!s || meets(s.types, touched)) this.dirtyViews.delete(key);
    }
    this.forgetInMemory(touched);
    const userId = this.userId;
    const epoch = this.epoch;
    if (epoch === null) return;
    const run = () => this.purge(touched, { userId, epoch, ...versions });
    this.writable = this.writable.then(run, run).catch(() => this.fail());
  }

  /**
   * Drops what the page-open read holds for the touched types, and tells listeners.
   * @param {Set<string>} touched
   */
  forgetInMemory(touched) {
    for (const [key, row] of [...this.views]) if (meets(row.types, touched)) this.views.delete(key);
    for (const key of [...this.docs.keys()]) {
      if (staleDoc(key, touched)) this.docs.delete(key);
      else if (key === "names") this.docs.set(key, withoutNames(this.docs.get(key), touched));
    }
    for (const key of Object.keys(this.index.views)) if (meets(this.index.views[key]?.types, touched)) delete this.index.views[key];
    for (const fn of this.dropListeners) fn(touched);
  }

  /**
   * Removes the touched types' views and documents from the database and records the new versions, in one
   * transaction, unless the database belongs to someone else or another epoch now.
   * @param {Set<string>} touched
   * @param {Owner} owner
   */
  async purge(touched, owner) {
    const db = await this.open();
    if (!db) return;
    const tx = db.transaction(STORES, "readwrite");
    const meta = tx.objectStore("meta");
    const ownerReq = meta.get("owner");
    const indexReq = meta.get("index");
    const namesReq = tx.objectStore("docs").get("names");
    namesReq.onsuccess = () => {
      const stored = /** @type {Owner | undefined} */ (ownerReq.result);
      if (!stored || stored.userId !== owner.userId || stored.epoch !== owner.epoch) {
        tx.abort();
        return;
      }
      const index = /** @type {Index} */ (indexReq.result ?? emptyIndex());
      for (const [key, v] of Object.entries(index.views)) {
        if (!meets(v.types, touched)) continue;
        tx.objectStore("views").delete(key);
        delete index.views[key];
      }
      for (const key of Object.keys(index.docs)) {
        if (!staleDoc(key, touched)) continue;
        tx.objectStore("docs").delete(key);
        delete index.docs[key];
      }
      if (namesReq.result !== undefined) tx.objectStore("docs").put(withoutNames(namesReq.result, touched), "names");
      meta.put(index, "index");
      meta.put(owner, "owner");
      this.index = index;
    };
    await finished(tx).catch(() => {});
  }

  // --- Views -------------------------------------------------------------------------------------

  /** @param {string} key */
  has(key) {
    return this.trusted && key in this.index.views;
  }

  /**
   * A view the page-open read found, once: the page draws it in its first frame.
   * @param {string} key
   * @returns {StoredView | undefined}
   */
  take(key) {
    if (!this.trusted) return undefined;
    const row = this.views.get(key);
    if (!row) return undefined;
    this.views.delete(key);
    this.touch(key);
    return this.usable(row);
  }

  /**
   * A stored view read now (a page opened later in the session); undefined when there is none or it took too long.
   * @param {string} key
   * @param {number} [timeoutMs]
   * @returns {Promise<StoredView | undefined>}
   */
  async read(key, timeoutMs = 300) {
    if (!this.has(key)) return undefined;
    const generation = this.generation;
    const db = await this.open();
    if (!db) return undefined;
    try {
      const get = done(db.transaction(["views"], "readonly").objectStore("views").get(key));
      const row = /** @type {ViewRow | undefined} */ (await Promise.race([get, new Promise((r) => setTimeout(() => r(undefined), timeoutMs))]));
      if (!row || generation !== this.generation || !this.trusted) return undefined;
      this.touch(key);
      return this.usable(row);
    } catch {
      this.fail();
      return undefined;
    }
  }

  /**
   * @param {ViewRow} row
   * @returns {StoredView}
   */
  usable(row) {
    const fresh = this.now() - row.columnsAt < COLUMNS_MAX_AGE;
    return { ids: row.ids, seq: row.seq, records: row.records, columns: fresh ? row.columns : [], types: row.types ?? null };
  }

  /**
   * Marks a view changed; `snapshot` is asked at write time and returns null when the view may not be stored now.
   * @param {string} key
   * @param {() => StoredView | null} snapshot
   */
  save(key, snapshot) {
    if (this.disabled || this.userId === null) return;
    this.dirtyViews.set(key, snapshot);
    this.schedule();
  }

  /**
   * Removes a stored view that is not worth keeping (a half-typed search).
   * @param {string} key
   */
  discard(key) {
    if (this.disabled || this.userId === null) return;
    this.dirtyViews.set(key, () => null);
    this.discarded.add(key);
    this.schedule();
  }

  /**
   * Records that the current page opened a view or a document, so the next page open reads it with the rest.
   * @param {"views" | "docs"} kind
   * @param {string} key
   * @param {string} [address]
   */
  opened(kind, key, address = currentAddress()) {
    if (this.disabled || this.userId === null || !address) return;
    let use = this.pageUses.get(address);
    if (!use) this.pageUses.set(address, (use = { views: new Set(), docs: new Set() }));
    use[kind].add(key);
    this.touch(key);
  }

  /** @param {string} key */
  touch(key) {
    this.touched.add(key);
    this.schedule();
  }

  // --- Documents ---------------------------------------------------------------------------------

  /**
   * A document the page-open read found (or one written in this session).
   * @param {string} key
   */
  doc(key) {
    if (!this.trusted) return undefined;
    return this.docs.get(key);
  }

  /**
   * A stored document read now.
   * @param {string} key
   * @returns {Promise<any>}
   */
  async readDoc(key) {
    if (!this.trusted) return undefined;
    if (this.docs.has(key)) return this.docs.get(key);
    if (!(key in this.index.docs)) return undefined;
    const generation = this.generation;
    const db = await this.open();
    if (!db) return undefined;
    try {
      const value = await done(db.transaction(["docs"], "readonly").objectStore("docs").get(key));
      if (generation !== this.generation || !this.trusted) return undefined;
      return value;
    } catch {
      this.fail();
      return undefined;
    }
  }

  /**
   * Stores a document, unless stored data was thrown away since `generation` was read (the answer may predate a
   * permission change).
   * @param {string} key
   * @param {any} value
   * @param {number} generation `store.generation` when the request for it started
   */
  putDoc(key, value, generation) {
    if (this.disabled || this.userId === null || generation !== this.generation) return;
    this.docs.set(key, value);
    this.dirtyDocs.set(key, value);
    this.schedule();
  }

  // --- Writing -----------------------------------------------------------------------------------

  schedule() {
    if (this.flushScheduled || this.disabled) return;
    this.flushScheduled = true;
    const wait = Math.max(0, this.lastFlush + this.flushEveryMs - this.now());
    setTimeout(() => this.idle(() => void this.flush()), wait);
  }

  /** Writes everything changed in one transaction, if the database still belongs to this person and epoch. */
  async flush() {
    this.flushScheduled = false;
    this.lastFlush = this.now();
    await this.writable;
    // Not writable (an epoch is being asked for): what changed is kept and written with the next change.
    if (!this.trusted) return;
    const owner = { userId: /** @type {number} */ (this.userId), epoch: /** @type {string} */ (this.epoch) };
    const generation = this.generation;
    /** @type {Map<string, ViewRow | null>} */
    const views = new Map();
    for (const [key, snapshot] of this.dirtyViews) {
      const s = this.discarded.has(key) ? null : snapshot();
      if (this.discarded.has(key)) views.set(key, null);
      if (!s) continue;
      if (s.ids.length > MAX_IDS) views.set(key, null);
      else views.set(key, { key, ids: s.ids, seq: s.seq, records: s.records.slice(0, RECORDS_PER_VIEW), columns: s.columns, columnsAt: this.now(), types: s.types ?? null });
    }
    const docs = new Map(this.dirtyDocs);
    const touched = new Set(this.touched);
    const pageUses = new Map(this.pageUses);
    this.dirtyViews.clear();
    this.dirtyDocs.clear();
    this.discarded.clear();
    this.touched.clear();
    this.pageUses.clear();
    if (!views.size && !docs.size && !touched.size && !pageUses.size) return;
    const db = await this.open();
    if (!db || generation !== this.generation) return;
    try {
      const tx = db.transaction(STORES, "readwrite");
      const meta = tx.objectStore("meta");
      const ownerReq = meta.get("owner");
      const indexReq = meta.get("index");
      indexReq.onsuccess = () => {
        const stored = /** @type {Owner | undefined} */ (ownerReq.result);
        // Another tab signed in as someone else, or moved to a newer epoch: this tab's data does not belong here.
        if (!stored || stored.userId !== owner.userId || stored.epoch !== owner.epoch || generation !== this.generation) {
          tx.abort();
          return;
        }
        const index = /** @type {Index} */ (indexReq.result ?? emptyIndex());
        const now = this.now();
        for (const [key, row] of views) {
          if (!row) {
            tx.objectStore("views").delete(key);
            delete index.views[key];
            continue;
          }
          tx.objectStore("views").put(row, key);
          index.views[key] = { bytes: JSON.stringify(row).length, at: now, types: row.types ?? null };
        }
        for (const [key, value] of docs) {
          tx.objectStore("docs").put(value, key);
          index.docs[key] = now;
        }
        for (const key of touched) {
          const v = index.views[key];
          if (v) v.at = now;
          if (key in index.docs) index.docs[key] = now;
        }
        for (const [address, use] of pageUses) {
          const page = index.pages[address];
          index.pages[address] = {
            views: [...new Set([...use.views, ...(page?.views ?? [])])].slice(0, PAGE_KEYS),
            docs: [...new Set([...use.docs, ...(page?.docs ?? [])])].slice(0, PAGE_KEYS),
            at: now,
          };
        }
        evict(index, tx);
        meta.put(index, "index");
        this.index = index;
      };
      await finished(tx);
    } catch {
      // Aborted because the database belongs to someone else or another epoch: this tab stops writing until it is
      // validated again. Other errors turn the store off.
      if (generation === this.generation) {
        const stillOurs = await this.ownerMatches(owner).catch(() => false);
        if (!stillOurs) {
          this.epoch = null;
          this.views.clear();
          this.docs.clear();
        }
      }
    }
  }

  /**
   * @param {Owner} owner
   * @returns {Promise<boolean>}
   */
  async ownerMatches(owner) {
    const db = await this.open();
    if (!db) return false;
    const stored = /** @type {Owner | undefined} */ (await done(db.transaction(["meta"], "readonly").objectStore("meta").get("owner")));
    return Boolean(stored && stored.userId === owner.userId && stored.epoch === owner.epoch);
  }
}

/**
 * Drops the least recently used views beyond the caps, documents beyond theirs, and the oldest page entries.
 * @param {Index} index
 * @param {IDBTransaction} tx
 */
function evict(index, tx) {
  const views = Object.entries(index.views).sort(([, a], [, b]) => b.at - a.at);
  let bytes = 0;
  views.forEach(([key, v], i) => {
    bytes += v.bytes;
    if (i >= MAX_VIEWS || bytes > MAX_VIEW_BYTES) {
      tx.objectStore("views").delete(key);
      delete index.views[key];
    }
  });
  const docs = Object.entries(index.docs).sort(([, a], [, b]) => b - a);
  docs.forEach(([key], i) => {
    if (i >= MAX_DOCS) {
      tx.objectStore("docs").delete(key);
      delete index.docs[key];
    }
  });
  const pages = Object.entries(index.pages).sort(([, a], [, b]) => b.at - a.at);
  // A page keeps the keys it opened even before they are stored (a view whose id list comes after this write); a
  // key with nothing behind it costs one empty read on the next page open.
  pages.forEach(([address], i) => {
    if (i >= MAX_PAGES) delete index.pages[address];
  });
}

/** @returns {IDBFactory | null} */
function globalIndexedDB() {
  try {
    return globalThis.indexedDB ?? null;
  } catch {
    return null;
  }
}

/** @param {() => void} fn */
function defaultIdle(fn) {
  if (typeof requestIdleCallback === "function") requestIdleCallback(fn, { timeout: 2000 });
  else setTimeout(fn, 0);
}

function currentAddress() {
  return typeof location === "undefined" ? "" : location.pathname + location.search;
}

/**
 * A small answer drawn from the store at once and checked with the server behind it (ADR-0057 amendment): `held` is
 * the stored copy of this person at this epoch, if any; `fresh` is the server's answer, stored when it differs.
 * For answers the epoch does not cover in full (the top bar's projects and UI settings), so a stored copy is never
 * the last word.
 * @template T
 * @param {Store} store
 * @param {string} key a document key the page-open read always loads (`ALWAYS_DOCS` in store.js)
 * @param {() => Promise<T>} request
 * @param {boolean} [useHeld] false after this client changed the answer itself: the stored copy is known to be old
 * @returns {{ held: T | undefined, fresh: Promise<T> }}
 */
export function storedThenFresh(store, key, request, useHeld = true) {
  const held = useHeld ? store.doc(key) : undefined;
  const generation = store.generation;
  store.touch(key);
  const fresh = request().then((value) => {
    if (!sameValue(value, held)) store.putDoc(key, value, generation);
    return value;
  });
  return { held, fresh };
}

/**
 * Whether two JSON answers are the same.
 * @param {unknown} a
 * @param {unknown} b
 */
export function sameValue(a, b) {
  return a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b));
}

/**
 * Whether a view that reads `types` is concerned by a schema change of `touched`; a view that does not say what it
 * reads (stored before ADR-0060) always is.
 * @param {string[] | null | undefined} types
 * @param {Set<string>} touched
 */
export function meets(types, touched) {
  return !Array.isArray(types) || types.some((t) => touched.has(t));
}

/**
 * A stored document a schema change of `touched` makes old: every schema, and the record documents of those types.
 * @param {string} key
 * @param {Set<string>} touched
 */
function staleDoc(key, touched) {
  if (key.startsWith("schema:")) return true;
  const m = /^record:([^:]+):/.exec(key);
  return Boolean(m && touched.has(/** @type {string} */ (m[1])));
}

/**
 * Link names ("type:id" → name) without those of the touched types (their display field may have changed).
 * @param {unknown} names
 * @param {Set<string>} touched
 */
function withoutNames(names, touched) {
  if (!names || typeof names !== "object") return names;
  return Object.fromEntries(Object.entries(names).filter(([key]) => !touched.has(key.slice(0, key.indexOf(":")))));
}

/**
 * The types whose stored data is older than the server's schema (ADR-0060), or null when nothing moved. A different
 * metadata version alone gives an empty set: only the stored schema documents go.
 * @param {Owner | null | undefined} owner what the data was stored under
 * @param {Versions | null | undefined} versions the server's versions now
 * @returns {Set<string> | null}
 */
export function staleTypes(owner, versions) {
  if (!versions) return null;
  const before = owner?.typeVersions ?? {};
  const now = versions.typeVersions;
  const out = new Set();
  for (const t of new Set([...Object.keys(before), ...Object.keys(now)])) if (before[t] !== now[t]) out.add(t);
  if (out.size || owner?.metaVersion !== versions.metaVersion) return out;
  return null;
}
