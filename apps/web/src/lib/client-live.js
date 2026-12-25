// The client site's live channel (ADR-0098, slice 5): one WebSocket per tab to /api/client/ws, separate from the studio
// socket. A page reads its view by REST as before, then subscribes with the body's `seq`; the server sends the parts
// that changed since, keyed (packages/shared/src/client-live.ts), and the page applies them without reading again.
// After a dropped connection it reconnects with backoff and asks again from the last position.
//
// States (docs/ui-states.md): "connecting" before the first answer, "live", "reconnecting" for a grace time after a
// drop, "offline" only once that time passed without the server, "idle" with nothing subscribed. An ended session
// (revoked, deactivated, signed out elsewhere) fires the app's UNAUTHORIZED_EVENT, which shows the signed-out page.

import { applyDelta, joinView, splitView } from "/shared/client-live.ts";
import { PASSWORD_CHANGE_EVENT, UNAUTHORIZED_EVENT } from "./api.js";

/** Fired on `clientLive` when the unread notice count moved (ADR-0100); the count is in `clientLive.unread`. */
export const NOTICES_EVENT = "notices";
/** Fired on `clientLive` when the state changes; the state is in `clientLive.state`. */
export const LIVE_STATE_EVENT = "state";
/** Fired (a CustomEvent, the body in `detail`) when the server sends the branding (ADR-0101): with hello, and on change. */
export const LIVE_BRANDING_EVENT = "branding";
/** The server closes with this code when the session behind the socket ended. */
export const CLOSE_SESSION_ENDED = 4401;
/** How long a dropped connection counts as "reconnecting" before the site says it is offline. */
export const RECONNECT_GRACE_MS = 10_000;
/** The socket stays open this long after the last view ends, so moving between pages does not reconnect. */
const LINGER_MS = 5_000;
const PING_MS = 25_000;
const MAX_BACKOFF_MS = 30_000;
/** A view the server failed to read is asked for again after this long. */
const VIEW_RETRY_MS = 5_000;

/**
 * @typedef {"idle" | "connecting" | "live" | "reconnecting" | "offline"} LiveState
 * @typedef {import("/shared/client-live.ts").ClientLiveView} LiveView
 * @typedef {{ view: LiveView, type?: string, id?: number }} LiveSpec
 * @typedef {{ changed: Set<string>, whole: boolean }} LiveInfo `changed`: the keys of the parts that changed
 *   (`meta`, `item:ID`, `note:ID`, `project:ID`, `shared:TYPE:ID`); `whole`: the server sent the view again
 * @typedef {{ spec: LiveSpec, live: import("/shared/client-live.ts").LiveParts, seq: number | null,
 *   onChange: (body: any, info: LiveInfo) => void, onGone: () => void, retryTimer?: ReturnType<typeof setTimeout> }} Entry
 */

export class ClientLive extends EventTarget {
  /** @type {LiveState} */
  state = "idle";
  /** Unread notices as the server last counted them (ADR-0100); null before it said. @type {number | null} */
  unread = null;
  /** @type {Map<string, Entry>} */
  subs = new Map();
  /** @type {WebSocket | null} */
  ws = null;
  next = 1;
  retry = 0;
  /** When the connection was lost, while it stays lost. @type {number | null} */
  droppedAt = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  timer = undefined;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  graceTimer = undefined;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  lingerTimer = undefined;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  pinger = undefined;

  /**
   * @param {{ socket?: (url: string) => WebSocket, fetchMe?: () => Promise<{ status: number, body: any } | null>, now?: () => number }} [env]
   */
  constructor(env = {}) {
    super();
    this.makeSocket = env.socket ?? ((url) => new WebSocket(url));
    this.fetchMe =
      env.fetchMe ??
      (() =>
        fetch("/api/auth/me", { credentials: "same-origin" }).then(
          async (res) => ({ status: res.status, body: res.ok ? await res.json().catch(() => null) : null }),
          () => null,
        ));
    this.now = env.now ?? (() => Date.now());
  }

  /**
   * Keeps a view live. `body` is what the page read by REST (with its `seq`); `onChange` gets the view put together
   * again after each change, `onGone` that the client may no longer see it (unshared, removed, in the Trash).
   * @param {LiveSpec} spec
   * @param {any} body
   * @param {(body: any, info: LiveInfo) => void} onChange
   * @param {() => void} [onGone]
   */
  subscribe(spec, body, onChange, onGone = () => {}) {
    const sub = `s${this.next++}`;
    /** @type {Entry} */
    const entry = { spec, live: splitView(spec.view, body), seq: typeof body?.seq === "number" ? body.seq : null, onChange, onGone };
    this.subs.set(sub, entry);
    clearTimeout(this.lingerTimer);
    if (this.state === "live") this.sendSub(sub);
    else this.connect();
    return {
      stop: () => {
        clearTimeout(entry.retryTimer);
        if (!this.subs.delete(sub)) return;
        if (this.state === "live") this.send({ t: "unsub", sub });
        if (!this.subs.size) this.lingerTimer = setTimeout(() => this.close(), LINGER_MS);
      },
      /**
       * The page's own write answered with the fresh view (a note sent): held as the new state, so the next change is
       * applied to it. @param {any} fresh
       */
      replace: (fresh) => {
        if (this.subs.get(sub) === entry) entry.live = splitView(spec.view, fresh);
      },
    };
  }

  /** Ends every view and the socket (the signed-in account changed). */
  reset() {
    this.subs.clear();
    this.setUnread(null);
    this.close();
  }

  close() {
    clearTimeout(this.timer);
    clearTimeout(this.graceTimer);
    clearInterval(this.pinger);
    const ws = this.ws;
    this.ws = null;
    this.droppedAt = null;
    this.retry = 0;
    ws?.close();
    this.setState("idle");
  }

  /** Tries again at once (the browser is back online, or the tab is shown again). */
  wake() {
    if (!this.subs.size || this.state === "live" || this.ws) return;
    clearTimeout(this.timer);
    this.retry = 0;
    this.connect();
  }

  connect() {
    if (this.ws) return;
    clearTimeout(this.timer);
    this.setState(this.droppedAt === null ? "connecting" : this.lostState());
    const ws = this.makeSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/client/ws`);
    this.ws = ws;
    let greeted = false;
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      /** @type {any} */
      let msg;
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (msg?.t === "hello") greeted = true;
      this.receive(msg);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pinger);
      void this.lost(e.code, greeted);
    };
  }

  /** The state of a connection that is lost: reconnecting within the grace time, offline after it. */
  lostState() {
    return this.droppedAt !== null && this.now() - this.droppedAt >= RECONNECT_GRACE_MS ? "offline" : "reconnecting";
  }

  /**
   * @param {number} code
   * @param {boolean} greeted
   */
  async lost(code, greeted) {
    // A session that ended closes with 4401; an upgrade refused (signed out, a password to change) never says hello.
    if (code === CLOSE_SESSION_ENDED || !greeted) {
      const me = await this.fetchMe();
      if (me?.status === 401) {
        this.reset();
        window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
        return;
      }
      if (me?.body?.passwordChangeRequired) {
        this.reset();
        window.dispatchEvent(new Event(PASSWORD_CHANGE_EVENT));
        return;
      }
    }
    if (this.ws) return;
    if (!this.subs.size) return this.close();
    if (this.droppedAt === null) {
      this.droppedAt = this.now();
      clearTimeout(this.graceTimer);
      this.graceTimer = setTimeout(() => {
        if (!this.ws || this.state !== "live") this.setState(this.lostState());
      }, RECONNECT_GRACE_MS);
    }
    this.setState(this.lostState());
    // 1 s, 2 s, 4 s ... up to 30 s.
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.retry++);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  /** @param {any} msg */
  receive(msg) {
    switch (msg?.t) {
      case "hello":
        if (msg.branding) this.dispatchEvent(new CustomEvent(LIVE_BRANDING_EVENT, { detail: msg.branding }));
        this.retry = 0;
        this.droppedAt = null;
        clearTimeout(this.graceTimer);
        this.setState("live");
        clearInterval(this.pinger);
        this.pinger = setInterval(() => this.send({ t: "ping" }), PING_MS);
        for (const sub of this.subs.keys()) this.sendSub(sub);
        return;
      case "view": {
        const entry = this.subs.get(msg.sub);
        if (!entry) return;
        if (typeof msg.seq === "number") entry.seq = msg.seq;
        if (msg.same) return;
        const before = entry.live;
        entry.live = splitView(entry.spec.view, msg.body);
        const changed = new Set([...Object.keys(before.parts), ...Object.keys(entry.live.parts)]);
        entry.onChange(joinView(entry.spec.view, entry.live), { changed, whole: true });
        return;
      }
      case "delta": {
        const entry = this.subs.get(msg.sub);
        if (!entry) return;
        if (typeof msg.seq === "number") entry.seq = msg.seq;
        const { live, changed } = applyDelta(entry.live, msg);
        entry.live = live;
        entry.onChange(joinView(entry.spec.view, live), { changed, whole: false });
        return;
      }
      case "branding":
        this.dispatchEvent(new CustomEvent(LIVE_BRANDING_EVENT, { detail: msg.branding }));
        return;
      case "notifications":
        if (typeof msg.unread === "number") this.setUnread(msg.unread);
        return;
      case "error": {
        // A view the server could not read (a passing failure): asked for again from where it was, after a pause.
        const entry = msg.sub ? this.subs.get(msg.sub) : null;
        if (!entry || !msg.retry) return;
        clearTimeout(entry.retryTimer);
        entry.retryTimer = setTimeout(() => {
          if (this.subs.get(msg.sub) === entry && this.state === "live") this.sendSub(msg.sub);
        }, VIEW_RETRY_MS);
        return;
      }
      case "gone": {
        const entry = this.subs.get(msg.sub);
        if (!entry) return;
        this.subs.delete(msg.sub);
        entry.onGone();
        return;
      }
      default:
        return;
    }
  }

  /** @param {string} sub */
  sendSub(sub) {
    const e = this.subs.get(sub);
    if (!e) return;
    this.send({ t: "sub", sub, view: e.spec.view, ...(e.spec.type ? { type: e.spec.type, id: e.spec.id } : {}), ...(e.seq !== null ? { since: e.seq } : {}) });
  }

  /** @param {unknown} msg */
  send(msg) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  /** @param {number | null} n */
  setUnread(n) {
    if (this.unread === n) return;
    this.unread = n;
    this.dispatchEvent(new Event(NOTICES_EVENT));
  }

  /** @param {LiveState} state */
  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.dispatchEvent(new Event(LIVE_STATE_EVENT));
  }
}

/** The tab's channel. */
export const clientLive = new ClientLive();

if (typeof window !== "undefined" && typeof document !== "undefined") {
  window.addEventListener("online", () => clientLive.wake());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") clientLive.wake();
  });
}
