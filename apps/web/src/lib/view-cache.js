// Realtime views kept warm between pages (ADR-0046). A page opens a view by its subscription; when the page closes,
// the view stays subscribed for a while, so it keeps receiving deltas. Opening the same view again (back to a tab,
// the previous sort) draws at once from what it holds, with nothing fetched and no page rebuilt from the network.

import { LiveView } from "./live-view.js";

/**
 * @typedef {import("./realtime.js").ViewSpec} ViewSpec
 * @typedef {import("./realtime.js").ViewMessage} ViewMessage
 * @typedef {import("./live-view.js").RecordData} RecordData
 * @typedef {(spec: ViewSpec, handler: (msg: ViewMessage) => void) => { stop: () => void, resend: () => void }} Subscribe
 *   `resend` asks for the view again from the last change received: the server's order, then the records changed since
 * @typedef {{
 *   fetchRecords: (ids: number[]) => Promise<RecordData[]>,
 *   fetchColumns?: ((ids: number[]) => Promise<Record<string, Record<string, any>>>) | null,
 *   eager?: number,
 *   pool?: Pool,
 * }} ViewSource how a view gets its records; `eager` loads that many first rows after every message
 * @typedef {"page" | "record"} Pool which idle limit a view counts against: a page's list, or one record's parts
 * @typedef {{ key: string, view: LiveView, stop: () => void, resend: () => void, users: number, idleSince: number, eager: number, pool: Pool, generation: number }} Entry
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
  /** Bumped on every schema change; a view from an older schema is not kept once released. */
  generation = 0;

  /**
   * @param {Subscribe} subscribe
   * @param {{ now?: () => number, maxIdle?: Partial<Record<Pool, number>>, idleMs?: number }} [options]
   */
  constructor(subscribe, options = {}) {
    this.subscribe = subscribe;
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
      const view = new LiveView(source.fetchRecords, source.fetchColumns ?? null);
      /** @type {Entry} */
      const created = { key, view, stop: () => {}, resend: () => {}, users: 0, idleSince: 0, eager: 0, pool: source.pool ?? "page", generation: this.generation };
      const handle = this.subscribe(spec, (msg) => {
        // The server dropped the view (access or schema changed): what an idle view holds may no longer be visible to
        // this person, so it is not kept. A shown view refetches its rows from the next id list (LiveView.stale).
        if (msg.t === "reload" && created.users === 0) {
          this.drop(created);
          return;
        }
        view.apply(msg);
        if (created.eager && view.active) void view.ensure(0, created.eager).catch(() => {});
      });
      created.stop = handle.stop;
      created.resend = handle.resend;
      this.entries.set(key, created);
      entry = created;
    }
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
        this.trim();
      },
    };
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
  schemaChanged() {
    this.generation++;
    for (const e of [...this.entries.values()]) if (e.users === 0) this.drop(e);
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
