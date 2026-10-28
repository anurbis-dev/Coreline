// One WebSocket per tab for every realtime view (docs/API.md "Realtime", ADR-0026). Reconnects with backoff and
// re-subscribes with `since`, so after a dropped connection only the changes are sent.

/**
 * @typedef {{ type: string, filter?: unknown, sort?: { field: string, dir: "asc" | "desc" }[], timeZone?: string }} ViewSpec
 * @typedef {{ sub: string, op: "upsert", id: number, record: any } | { sub: string, op: "remove", id: number }} Change
 * @typedef {{ t: "view", seq: number, ids: number[] } | { t: "delta", seq: number, changes: Change[] }
 *   | { t: "reload" } | { t: "error", message: string }} ViewMessage
 * @typedef {"connecting" | "live" | "offline"} ConnectionState
 */

/** Fired on `realtime` with the connection state in `detail`. */
export const STATE_EVENT = "state";
/** Fired on `realtime` when the schema changed on the server. */
export const SCHEMA_EVENT = "schema";

class Realtime extends EventTarget {
  /** @type {WebSocket | null} */
  ws = null;
  /** @type {ConnectionState} */
  state = "offline";
  /** @type {Map<string, { spec: ViewSpec, handler: (msg: ViewMessage) => void, seq: number | null }>} */
  subs = new Map();
  next = 1;
  retry = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  timer = undefined;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  pinger = undefined;

  /**
   * Subscribes a view; `handler` gets its messages. Returns the function that ends the subscription.
   * @param {ViewSpec} spec
   * @param {(msg: ViewMessage) => void} handler
   */
  subscribe(spec, handler) {
    const sub = `v${this.next++}`;
    this.subs.set(sub, { spec, handler, seq: null });
    if (this.state === "live") this.sendSub(sub);
    else this.connect();
    return () => {
      this.subs.delete(sub);
      if (this.state === "live") this.send({ t: "unsub", sub });
    };
  }

  connect() {
    if (this.ws) return;
    clearTimeout(this.timer);
    this.setState("connecting");
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws`);
    this.ws = ws;
    ws.onmessage = (e) => this.receive(JSON.parse(String(e.data)));
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pinger);
      this.setState("offline");
      // Reconnect only while something is subscribed: 1 s, 2 s, 4 s ... up to 30 s.
      if (this.subs.size === 0) return;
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
        // Keeps proxies from closing an idle connection.
        clearInterval(this.pinger);
        this.pinger = setInterval(() => this.send({ t: "ping" }), 25_000);
        for (const sub of this.subs.keys()) this.sendSub(sub);
        return;
      case "view": {
        const entry = this.subs.get(msg.sub);
        if (!entry) return;
        entry.seq = msg.seq;
        entry.handler({ t: "view", seq: msg.seq, ids: msg.ids });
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
          entry.seq = msg.seq;
          const changes = bySub.get(sub);
          if (changes) entry.handler({ t: "delta", seq: msg.seq, changes });
        }
        return;
      }
      case "seq":
        for (const entry of this.subs.values()) if (entry.seq !== null) entry.seq = msg.seq;
        return;
      case "reload": {
        const entry = this.subs.get(msg.sub);
        if (!entry) return;
        entry.seq = null;
        entry.handler({ t: "reload" });
        this.sendSub(msg.sub);
        return;
      }
      case "schema":
        this.dispatchEvent(new Event(SCHEMA_EVENT));
        return;
      case "error": {
        const entry = msg.sub ? this.subs.get(msg.sub) : undefined;
        if (entry) entry.handler({ t: "error", message: String(msg.message) });
        return;
      }
    }
  }

  /** @param {string} sub */
  sendSub(sub) {
    const entry = this.subs.get(sub);
    if (!entry) return;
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
    clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    clearInterval(this.pinger);
    this.setState("offline");
  }
}

export const realtime = new Realtime();
