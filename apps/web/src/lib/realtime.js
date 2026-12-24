// One WebSocket per tab for every realtime view (docs/API.md "Realtime", ADR-0026). Reconnects with backoff and
// re-subscribes with `since`, so after a dropped connection only the changes are sent.

import { PASSWORD_CHANGE_EVENT, UNAUTHORIZED_EVENT } from "./api.js";
import { onSessionChange } from "./session.js";

/**
 * @typedef {{ type: string, filter?: unknown, sort?: { field: string, dir: "asc" | "desc" }[], timeZone?: string, columns?: unknown[],
 *   aggregates?: { paths?: string[], project?: number } }} ViewSpec `aggregates`: ask for `aggregates_stale` notices
 *   (ADR-0048), only about one project's records (and studio-wide ones) with `project` (ADR-0062)
 * @typedef {{ sub: string, op: "upsert", id: number, record: any } | { sub: string, op: "remove", id: number }} Change
 * @typedef {"catch_up" | "access" | "schema"} ReloadCode why the server dropped a view (ADR-0057); unknown counts as "access"
 * @typedef {{ t: "view", seq: number, ids: number[], since?: number | null, types?: string[] | null } | { t: "delta", seq: number, changes: Change[] }
 *   | { t: "columns_stale", types?: string[], ids?: number[] } | { t: "aggregates_stale" } | { t: "reload", code?: ReloadCode } | { t: "caught_up" }
 *   | { t: "error", message: string }} ViewMessage
 *   `view.since`: the `seq` the subscription was sent with, when it was (its records are then current only as of that
 *   `seq` until `caught_up`)
 * @typedef {"connecting" | "live" | "offline"} ConnectionState
 * @typedef {{ type: string, id: number, field: string }} ReviewTarget
 * @typedef {{ key: string, versions: Array<string | null>, configured?: true }} InstalledSoftware
 * @typedef {{ device: string, name: string, version: string, commands: string[], features?: string[], software?: InstalledSoftware[] | null, since: string }} Deck
 */

/** The close code the server uses when the session behind a socket ended. */
const CLOSE_SESSION_ENDED = 4401;

/** Fired on `realtime` with the connection state in `detail`. */
export const STATE_EVENT = "state";
/**
 * Fired on `realtime` when the schema changed on the server, a CustomEvent whose `detail` is `{ types, versions }`:
 * the entity types the change touched and the server's versions after it (ADR-0060), both null from an older server.
 */
export const SCHEMA_EVENT = "schema";
/** Fired on `realtime` when the reader's unread notification count changed; the count is in `unread`. */
export const UNREAD_EVENT = "unread";
/** Fired on `realtime` when one of the reader's Coreline Decks came online or went offline (ADR-0050); see `decks`. */
export const DECKS_EVENT = "decks";
/** Fired on `realtime` when a project configuration was saved (ADR-0051); `detail.project` is null for the studio's. */
export const PIPELINE_EVENT = "pipeline";
/** Fired on `realtime` for administrators when accounts changed (ADR-0054); `detail.ids` are the users. */
export const USERS_EVENT = "users";
/** Fired on `realtime` when one of the reader's favourites or recent records changed (ADR-0090); `detail` is the message. */
export const PERSONAL_EVENT = "personal";

class Realtime extends EventTarget {
  /** @type {WebSocket | null} */
  ws = null;
  /** @type {ConnectionState} */
  state = "offline";
  /**
   * `seq`: the last change received; `sentSince`: the `seq` the last `sub` was sent with; `awaiting`: a `sub` was sent
   * and its id list has not come yet (its `seq` stays where it was, so a reconnect meanwhile asks from there again).
   * @type {Map<string, { spec: ViewSpec, handler: (msg: ViewMessage) => void, seq: number | null, sentSince: number | null, awaiting: boolean }>}
   */
  subs = new Map();
  /** Review subscriptions (ADR-0037): rows of one review by id. */
  /** @type {Map<string, { target: ReviewTarget, handler: (msg: any) => void, seq: number | null }>} */
  reviews = new Map();
  next = 1;
  retry = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  timer = undefined;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  pinger = undefined;
  /** Unread notifications as the server last said (ADR-0023). */
  unread = 0;
  /** Stay connected with no view subscribed, for the unread count in the top bar. */
  keepOpen = false;
  /** The signed-in person's Coreline Decks online now, by device (ADR-0050). */
  /** @type {Map<string, Deck>} */
  decks = new Map();

  /**
   * Subscribes a view; `handler` gets its messages. Returns the function that ends the subscription.
   * @param {ViewSpec} spec
   * @param {(msg: ViewMessage) => void} handler
   * @param {number | null} [since] the `seq` of records the client already holds (from its store, ADR-0057)
   */
  subscribe(spec, handler, since = null) {
    const sub = `v${this.next++}`;
    this.subs.set(sub, { spec, handler, seq: since, sentSince: null, awaiting: false });
    if (this.state === "live") this.sendSub(sub);
    else this.connect();
    return () => {
      this.subs.delete(sub);
      if (this.state === "live") this.send({ t: "unsub", sub });
    };
  }

  /**
   * Like `subscribe`, and `resend` asks the server for the view again from the last change it sent: a fresh id list in
   * the server's order, then the records changed since, so nothing held goes stale and nothing is fetched again.
   * `seq` is the last change received, for storing the view with it (ADR-0057).
   * @param {ViewSpec} spec
   * @param {(msg: ViewMessage) => void} handler
   * @param {number | null} [since] the `seq` of records the client already holds
   * @returns {{ stop: () => void, resend: () => void, seq: () => number | null }}
   */
  watch(spec, handler, since = null) {
    const stop = this.subscribe(spec, handler, since);
    const sub = `v${this.next - 1}`;
    return {
      stop,
      resend: () => {
        if (this.state === "live" && this.subs.get(sub)?.seq != null) this.sendSub(sub);
      },
      seq: () => this.subs.get(sub)?.seq ?? null,
    };
  }

  /**
   * Subscribes to one review (ADR-0037): `review` (the whole review, without `since`) and `review_delta` messages go
   * to `handler`, and `reload` / `error` notices. With `since` (the `seq` of a GET) only later changes are sent.
   * Returns the function that ends the subscription.
   * @param {ReviewTarget} target
   * @param {number | null} since
   * @param {(msg: any) => void} handler
   */
  subscribeReview(target, since, handler) {
    const sub = `r${this.next++}`;
    this.reviews.set(sub, { target, handler, seq: since });
    if (this.state === "live") this.sendReviewSub(sub);
    else this.connect();
    return () => {
      this.reviews.delete(sub);
      if (this.state === "live") this.send({ t: "unsub", sub });
    };
  }

  /** @param {string} sub */
  sendReviewSub(sub) {
    const entry = this.reviews.get(sub);
    if (!entry) return;
    this.send({ t: "review_sub", sub, ...entry.target, ...(entry.seq !== null ? { since: entry.seq } : {}) });
  }

  connect() {
    if (this.ws) return;
    clearTimeout(this.timer);
    this.setState("connecting");
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws`);
    this.ws = ws;
    let greeted = false;
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.t === "hello") greeted = true;
      this.receive(msg);
    };
    ws.onclose = async (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pinger);
      this.setState("offline");
      // The server closes with 4401 when the session ended, and refuses the upgrade (no hello) without one.
      if (e.code === CLOSE_SESSION_ENDED || !greeted) {
        const res = await fetch("/api/auth/me", { credentials: "same-origin" }).catch(() => null);
        if (res?.status === 401) {
          this.subs.clear();
          this.reviews.clear();
          window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
          return;
        }
        // The session must set a new password first (ADR-0054): no live data until it has.
        const me = res?.ok ? await res.json().catch(() => null) : null;
        if (me?.passwordChangeRequired) {
          window.dispatchEvent(new Event(PASSWORD_CHANGE_EVENT));
          return;
        }
      }
      if (this.ws) return;
      // Reconnect only while something is subscribed: 1 s, 2 s, 4 s ... up to 30 s.
      if (this.subs.size === 0 && this.reviews.size === 0 && !this.keepOpen) return;
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++);
      this.timer = setTimeout(() => this.connect(), delay);
    };
  }

  /** @param {any} msg */
  receive(msg) {
    switch (msg.t) {
      case "hello":
        this.retry = 0;
        this.setState("live");
        this.setUnread(msg.unread);
        // Keeps proxies from closing an idle connection.
        clearInterval(this.pinger);
        this.pinger = setInterval(() => this.send({ t: "ping" }), 25_000);
        // A view ahead of the server's journal (its database was restored or reset) holds records the server never
        // had at that position: it starts again from nothing, like a view whose access changed (ADR-0057).
        if (typeof msg.head === "number") {
          for (const entry of this.subs.values()) {
            if (entry.seq !== null && entry.seq > msg.head) {
              entry.seq = null;
              entry.handler({ t: "reload", code: "access" });
            }
          }
        }
        for (const sub of this.subs.keys()) this.sendSub(sub);
        for (const sub of this.reviews.keys()) this.sendReviewSub(sub);
        return;
      case "review":
      case "review_delta": {
        const entry = this.reviews.get(msg.sub);
        if (!entry) return;
        entry.seq = msg.seq;
        entry.handler(msg);
        return;
      }
      case "view": {
        const entry = this.subs.get(msg.sub);
        if (!entry) return;
        entry.seq = msg.seq;
        entry.awaiting = false;
        entry.handler({ t: "view", seq: msg.seq, ids: msg.ids, since: entry.sentSince, types: Array.isArray(msg.types) ? msg.types : null });
        return;
      }
      case "caught_up": {
        const entry = this.subs.get(msg.sub);
        if (entry) entry.handler({ t: "caught_up" });
        return;
      }
      case "delta": {
        /** @type {Map<string, Change[]>} */
        const bySub = new Map();
        for (const c of msg.changes) {
          if (!bySub.has(c.sub)) bySub.set(c.sub, []);
          bySub.get(c.sub)?.push(c);
        }
        for (const [sub, entry] of this.subs) {
          if (entry.seq === null) continue;
          if (!entry.awaiting) entry.seq = msg.seq;
          const changes = bySub.get(sub);
          if (changes) entry.handler({ t: "delta", seq: msg.seq, changes });
        }
        return;
      }
      case "seq":
        for (const entry of this.subs.values()) if (entry.seq !== null && !entry.awaiting) entry.seq = msg.seq;
        return;
      case "reload": {
        const review = this.reviews.get(msg.sub);
        if (review) {
          // The server dropped it (access or schema changed): subscribe again from where it was; a review that is no
          // longer visible answers with an error.
          review.handler({ t: "reload" });
          this.sendReviewSub(msg.sub);
          return;
        }
        const entry = this.subs.get(msg.sub);
        if (!entry) return;
        entry.seq = null;
        entry.handler({ t: "reload", code: msg.code === "catch_up" || msg.code === "schema" ? msg.code : "access" });
        this.sendSub(msg.sub);
        return;
      }
      case "columns_stale": {
        const entry = this.subs.get(msg.sub);
        if (entry) entry.handler({ t: "columns_stale", ...(msg.types ? { types: msg.types } : {}), ...(msg.ids ? { ids: msg.ids } : {}) });
        return;
      }
      case "aggregates_stale": {
        // Counts over the view's type may have changed, in the view or not (ADR-0048): no data, a signal to recount.
        this.subs.get(msg.sub)?.handler({ t: "aggregates_stale" });
        return;
      }
      case "schema": {
        const typed = Array.isArray(msg.types) && msg.typeVersions && typeof msg.typeVersions === "object";
        const detail = typed ? { types: msg.types, versions: { typeVersions: msg.typeVersions, metaVersion: typeof msg.version === "number" ? msg.version : null } } : { types: null, versions: null };
        this.dispatchEvent(new CustomEvent(SCHEMA_EVENT, { detail }));
        return;
      }
      case "notifications":
        this.setUnread(msg.unread);
        return;
      case "decks":
        this.applyDecks(msg);
        return;
      case "pipeline":
        this.dispatchEvent(new CustomEvent(PIPELINE_EVENT, { detail: { project: typeof msg.project === "number" ? msg.project : null } }));
        return;
      case "personal":
        this.dispatchEvent(new CustomEvent(PERSONAL_EVENT, { detail: msg }));
        return;
      case "users":
        this.dispatchEvent(new CustomEvent(USERS_EVENT, { detail: { ids: Array.isArray(msg.ids) ? msg.ids.map(Number) : [] } }));
        return;
      case "error": {
        const entry = msg.sub ? (this.subs.get(msg.sub) ?? this.reviews.get(msg.sub)) : undefined;
        if (entry) entry.handler({ t: "error", message: String(msg.message) });
        return;
      }
    }
  }

  /**
   * The server's list of online Decks (after `hello`), or a change to it applied by device.
   * @param {{ decks?: Deck[], upserted?: Deck[], removed?: string[] }} msg
   */
  applyDecks(msg) {
    if (Array.isArray(msg.decks)) this.decks = new Map(msg.decks.map((d) => [d.device, d]));
    for (const d of msg.upserted ?? []) this.decks.set(d.device, d);
    for (const device of msg.removed ?? []) this.decks.delete(device);
    this.dispatchEvent(new Event(DECKS_EVENT));
  }

  /** @param {unknown} unread */
  setUnread(unread) {
    this.unread = Number(unread) || 0;
    this.dispatchEvent(new Event(UNREAD_EVENT));
  }

  /** @param {string} sub */
  sendSub(sub) {
    const entry = this.subs.get(sub);
    if (!entry) return;
    entry.sentSince = entry.seq;
    entry.awaiting = true;
    this.send({ t: "sub", sub, ...entry.spec, ...(entry.seq !== null ? { since: entry.seq } : {}) });
  }

  /** @param {unknown} msg */
  send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** @param {ConnectionState} state */
  setState(state) {
    this.state = state;
    this.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: state }));
  }

  /** Closes the connection, for example after signing out. */
  close() {
    this.subs.clear();
    this.reviews.clear();
    // Another person may sign in next: their Decks come with the next connection's snapshot.
    this.applyDecks({ decks: [] });
    this.keepOpen = false;
    clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    clearInterval(this.pinger);
    this.setState("offline");
  }
}

export const realtime = new Realtime();

onSessionChange(() => realtime.close());
