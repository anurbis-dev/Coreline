// Realtime views kept warm between pages (ADR-0046). A page opens a view by its subscription; when the page closes,
// the view stays subscribed for a while, so it keeps receiving deltas. Opening the same view again (back to a tab,
// the previous sort) draws at once from what it holds, with nothing fetched and no page rebuilt from the network.

import { CHANGE_EVENT, LiveView } from "./live-view.js";
import { RECORDS_PER_VIEW } from "./store.js";

/**
 * @typedef {import("./realtime.js").ViewSpec} ViewSpec
 * @typedef {import("./realtime.js").ViewMessage} ViewMessage
 * @typedef {import("./live-view.js").RecordData} RecordData
 * @typedef {import("./store.js").StoredView} StoredView
 * @typedef {(spec: ViewSpec, handler: (msg: ViewMessage) => void, since?: number | null) =>
 *   { stop: () => void, resend: () => void, seq?: () => number | null }} Subscribe
 *   `resend` asks for the view again from the last change received: the server's order, then the records changed since;
 *   `since` subscribes for records already held at that `seq`; `seq` is the last change received
 * @typedef {{
 *   has: (key: string) => boolean,
 *   take: (key: string) => StoredView | undefined,
 *   read: (key: string) => Promise<StoredView | undefined>,
 *   save: (key: string, snapshot: () => StoredView | null) => void,
 *   discard: (key: string) => void,
 *   opened: (kind: "views", key: string) => void,
 *   invalidate: () => void,
 * }} Persist the browser's store under the cache (ADR-0057, `lib/store.js`)
 * @typedef {{
 *   fetchRecords: (ids: number[]) => Promise<RecordData[]>,
 *   fetchColumns?: ((ids: number[]) => Promise<Record<string, Record<string, any>>>) | null,
 *   eager?: number,
 *   pool?: Pool,
 *   computed?: string[],
 * }} ViewSource how a view gets its records; `eager` loads that many first rows after every message; `computed`: the
 *   type's query fields (ADR-0070)
 * @typedef {"page" | "record"} Pool which idle limit a view counts against: a page's list, or one record's parts
 * @typedef {{ key: string, view: LiveView, stop: () => void, resend: () => void, users: number, idleSince: number, eager: number, pool: Pool, generation: number,
 *   safe: number | "live" | null, seqOf: () => number | null, types: string[] | null }} Entry
 *   `types`: the entity types the view reads, as the server said (ADR-0060); null while not known
 *   `safe`: the `seq` the view's records agree with, for storing it: a number while a `since` subscription catches up,
 *   "live" once they follow every change (then the connection's last `seq`), null while they may not be stored
 */

/**
 * Views kept subscribed after their page closed, per pool. A record view opens up to four (the record, its tasks,
 * notes and a linked list), so clicking through records must not push the pages' lists out. With the views on screen
 * this stays well under the server's 50 subscriptions per connection.
 * @type {Record<Pool, number>}
 */
export const IDLE_VIEWS = { page: 8, record: 12 };
/** How long a view nobody shows stays subscribed. */
export const IDLE_MS = 10 * 60_000;

/**
 * A key that is the same for the same subscription whatever the order of object keys.
 * @param {unknown} value
 * @returns {string}
 */
export function viewKey(value) {
  if (Array.isArray(value)) return `[${value.map(viewKey).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${viewKey(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export class ViewCache {
  /** @type {Map<string, Entry>} least recently opened first */
  entries = new Map();
  /** @type {ReturnType<typeof setInterval> | undefined} */
  sweeper = undefined;
  /** A view whose `generation` differs (a schema change it reads, ADR-0060) is not kept once released. */
  generation = 0;

  /**
   * @param {Subscribe} subscribe
   * @param {{ now?: () => number, maxIdle?: Partial<Record<Pool, number>>, idleMs?: number, persist?: Persist | null }} [options]
   */
  constructor(subscribe, options = {}) {
    this.subscribe = subscribe;
    this.persist = options.persist ?? null;
    this.now = options.now ?? (() => Date.now());
    this.maxIdle = { ...IDLE_VIEWS, ...options.maxIdle };
    this.idleMs = options.idleMs ?? IDLE_MS;
  }

  /**
   * The live view of a subscription, warm when it was open recently. Call `release` when the page no longer shows it.
   * The first page that opens a view decides how it fetches records; pages that open the same subscription fetch the
   * same records the same way.
   * @param {ViewSpec} spec
   * @param {ViewSource} source
   * @returns {{ view: LiveView, release: (keep?: boolean) => void }} `release(false)` ends the view at once when no
   *   other page shows it, for views not worth keeping
   */
  open(spec, source) {
    const key = viewKey(spec);
    let entry = this.entries.get(key);
    // A view refused while idle (for example at the server's subscription limit) asks again instead of showing it.
    if (entry && entry.users === 0 && entry.view.error) {
      this.drop(entry);
      entry = undefined;
    }
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      if (entry.users === 0) {
        // Rows added while nobody looked sit at the end; a page opened again shows the view's real order. Only the id
        // list and the records changed since the last delta come back: every record held stays.
        if (entry.view.unordered) entry.resend();
        // Pictures that went stale while idle are fetched now, for the rows shown.
        entry.view.active = true;
        void entry.view.refreshShown().catch(() => {});
      }
    } else {
      entry = this.create(key, spec, source);
    }
    this.persist?.opened("views", key);
    const opened = entry;
    opened.users++;
    opened.view.active = true;
    opened.eager = Math.max(opened.eager, source.eager ?? 0);
    if (opened.eager && opened.view.ready) void opened.view.ensure(0, opened.eager).catch(() => {});
    let released = false;
    return {
      view: opened.view,
      release: (keep = true) => {
        if (released) return;
        released = true;
        opened.users--;
        if (opened.users > 0) return;
        opened.view.active = false;
        opened.idleSince = this.now();
        // A refused view, or one from before a schema change (its fetchers may name old fields), is not kept.
        if (opened.view.error || !keep || opened.generation !== this.generation) this.drop(opened);
        // Nor stored, for a view not worth keeping.
        if (!keep && opened.users === 0) this.persist?.discard(opened.key);
        this.trim();
      },
    };
  }

  /**
   * A new view: drawn at once from the browser's store when it holds it (ADR-0057), then subscribed with `since`.
   * @param {string} key
   * @param {ViewSpec} spec
   * @param {ViewSource} source
   * @returns {Entry}
   */
  create(key, spec, source) {
    const view = new LiveView(source.fetchRecords, source.fetchColumns ?? null, source.computed ?? []);
    let ended = false;
    /** @type {ReturnType<Subscribe> | null} */
    let handle = null;
    /** @type {Entry} */
    const created = {
      key,
      view,
      stop: () => {
        ended = true;
        handle?.stop();
      },
      resend: () => handle?.resend(),
      users: 0,
      idleSince: 0,
      eager: 0,
      pool: source.pool ?? "page",
      generation: this.generation,
      safe: null,
      seqOf: () => handle?.seq?.() ?? null,
      types: null,
    };
    /** @param {ViewMessage} msg */
    const handler = (msg) => {
      if (msg.t === "reload") {
        created.safe = null;
        // Access changed: nothing stored may be shown again (rule 3). A schema change already dropped what it made old
        // (the `schema` notice comes first, ADR-0060); a catch-up only makes this view old.
        if (msg.code !== "catch_up" && msg.code !== "schema") this.persist?.invalidate();
        // What an idle view holds may no longer be visible to this person, so it is not kept. A shown view refetches
        // its rows from the next id list (LiveView.stale), or keeps them on screen after a catch-up (LiveView.recheck).
        if (created.users === 0) {
          this.drop(created);
          return;
        }
      } else if (msg.t === "view") {
        if (msg.types !== undefined) created.types = msg.types;
        // After a `since` subscription the ids are new but the records are those of `since` until the catch-up ends.
        created.safe = msg.since == null ? "live" : msg.since;
      } else if (msg.t === "caught_up" && typeof created.safe === "number") {
        created.safe = "live";
      }
      view.apply(msg);
      if (created.eager && view.active) void view.ensure(0, created.eager).catch(() => {});
    };
    /** @param {number | null} since */
    const start = (since) => {
      if (!ended) handle = this.subscribe(spec, handler, since);
    };
    const persist = this.persist;
    if (persist) view.addEventListener(CHANGE_EVENT, () => persist.save(key, () => this.snapshot(created)));
    const stored = persist?.take(key);
    if (stored) {
      created.types = stored.types ?? null;
      view.hydrate(stored);
      created.safe = stored.seq;
      start(stored.seq);
    } else if (persist?.has(key)) {
      // Stored but not read with the page: read it now, then subscribe from it (a few milliseconds).
      persist.read(key).then(
        (found) => {
          if (found && !view.ready && !ended) {
            created.types = found.types ?? null;
            view.hydrate(found);
            created.safe = found.seq;
            start(found.seq);
          } else start(null);
        },
        () => start(null),
      );
    } else {
      start(null);
    }
    this.entries.set(key, created);
    return created;
  }

  /**
   * What the store keeps of a view: its ids, the `seq` its records agree with, and the records and pictures of its
   * first rows, exactly as received. Null while it may not be stored (no id list yet, refused, or dropped by a reload).
   * @param {Entry} entry
   * @returns {StoredView | null}
   */
  snapshot(entry) {
    const view = entry.view;
    const seq = entry.safe === "live" ? entry.seqOf() : entry.safe;
    if (seq === null || !view.ready || view.error || view.stale || view.recheck) return null;
    /** @type {StoredView["records"]} */
    const records = [];
    /** @type {StoredView["columns"]} */
    const columns = [];
    for (const id of view.ids.slice(0, RECORDS_PER_VIEW)) {
      const record = view.records.get(id);
      if (!record || view.unverified.has(id)) continue;
      if (record.columns) {
        const { columns: _, ...plain } = record;
        records.push(plain);
      } else records.push(record);
      const values = view.columns.get(id);
      if (values && !view.staleColumns.has(id)) columns.push([id, values]);
    }
    return { ids: view.ids.slice(), seq, records, columns, types: entry.types };
  }

  /** Ends the oldest idle views beyond their pool's limit and those idle too long. */
  trim() {
    const idle = [...this.entries.values()].filter((e) => e.users === 0);
    const cutoff = this.now() - this.idleMs;
    /** @type {Record<Pool, number>} */
    const extra = { page: -this.maxIdle.page, record: -this.maxIdle.record };
    for (const e of idle) extra[e.pool]++;
    for (const e of idle) {
      if (extra[e.pool] > 0 || e.idleSince <= cutoff) {
        this.drop(e);
        extra[e.pool]--;
      }
    }
    const left = idle.some((e) => this.entries.has(e.key));
    if (left && this.sweeper === undefined) this.sweeper = setInterval(() => this.trim(), 60_000);
    if (!left && this.sweeper !== undefined) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  /** After a schema change: ends every view nobody shows, and views shown now end when their page lets them go. */
  /**
   * The schema changed: idle views are ended and shown ones are not kept once released. With `types` (ADR-0060),
   * only the views that read a touched type, or that do not say what they read.
   * @param {string[]} [types]
   */
  schemaChanged(types) {
    const touched = types ? new Set(types) : null;
    for (const e of [...this.entries.values()]) {
      if (touched && Array.isArray(e.types) && !e.types.some((t) => touched.has(t))) continue;
      e.generation = -1;
      if (e.users === 0) this.drop(e);
    }
    this.trim();
  }

  /** Forgets every view without unsubscribing, after the connection was closed (signing out). */
  forgetAll() {
    this.entries.clear();
    this.trim();
  }

  /** @param {Entry} entry */
  drop(entry) {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    entry.stop();
  }
}
