// Keeps the cache in step with the server through realtime views (ADR-0010, ADR-0011).

import { WebSocket } from "ws";
import type { AgentCache, CachedRecord } from "./cache.ts";

export interface ViewConfig {
  /** Local name, used in the localhost API: /views/<name>. */
  name: string;
  type: string;
  filter?: unknown;
  sort?: Array<{ field: string; dir?: "asc" | "desc" }>;
}

export interface SyncOptions {
  /** Server base URL, for example http://127.0.0.1:3000 */
  server: string;
  /** API key or session token. */
  token: string;
  views: ViewConfig[];
  cache: AgentCache;
  /** Called with the journal position once every view reflects it; tests and status use it. */
  onUpdate?: (seq: number) => void;
  /** Called after records changed in the cache, for the localhost event stream (ADR-0014). */
  onChange?: (change: { records: CachedRecord[]; removed: Array<{ view: string; id: number }> }) => void;
  /** Called once when the server answers 401 to the connection; sync then stops instead of retrying. */
  onUnauthorized?: () => void;
  /**
   * Declares this agent a Coreline Deck after each `hello` (ADR-0050), so the web can send it commands. Without it the
   * agent is not offered any.
   */
  deck?: DeckDeclaration;
  /**
   * Sent as Accept-Language on the socket (ADR-0120): the language the server resolves schema names in when the account
   * has none. Deck passes the system languages.
   */
  acceptLanguage?: string;
  /** Runs a command from the web; its answer goes back on the same socket. */
  onCommand?: (kind: string, args: unknown, deadline: number) => Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }>;
}

/** The Deck protocol version this agent speaks (ADR-0050). New fields are optional, so it stays 1 (ADR-0052). */
export const DECK_PROTOCOL = 1;

/** What a Deck declares after `hello` (ADR-0050); `features` and `software` were added by ADR-0052. */
export interface DeckDeclaration {
  device: string;
  name: string;
  version: string;
  commands: string[];
  features?: string[];
  /** Installed software from the last scan: keys and versions. */
  software?: Array<{ key: string; versions: Array<string | null>; configured?: true }>;
}

type ServerRecord = { type: string; id: number; version: number; fields: Record<string, unknown> };
type Msg =
  | { t: "hello"; seq: number; language?: string | null }
  | { t: "language"; language: string | null }
  | { t: "view"; sub: string; seq: number; ids: number[] }
  | { t: "delta"; seq: number; changes: Array<{ sub: string; op: "upsert"; id: number; record: ServerRecord } | { sub: string; op: "remove"; id: number }> }
  | { t: "seq"; seq: number }
  | { t: "reload"; sub: string }
  | { t: "schema"; version: number }
  | { t: "command"; id: string; kind: string; args: unknown; ttl?: number }
  | { t: "pipeline"; project: number | null }
  | { t: "error"; sub?: string; message: string };

export class Sync {
  private readonly opts: SyncOptions;
  private ws: WebSocket | null = null;
  private stopped = false;
  private retryMs = 500;
  /** Messages are applied strictly one after another. */
  private chain: Promise<void> = Promise.resolve();
  /**
   * Views re-established on the current connection. Journal progress applies only to these: a view still waiting
   * for its `view` message after a reconnect must keep its old position, or a crash would skip changes.
   */
  private readonly live = new Set<string>();
  /** Dropped copies of GET /api/schema when the server sends a schema event (ADR-0032). */
  private readonly schemaListeners = new Set<() => void>();
  /** Told when a project's pipeline configuration changed (ADR-0052); null is the studio configuration. */
  private readonly pipelineListeners = new Set<(project: number | null) => void>();
  /** Told when the account language changes (ADR-0120). */
  private readonly languageListeners = new Set<(language: string | null) => void>();
  connected = false;
  lastError: string | null = null;
  /** The account's own language choice as the server last said (ADR-0120): null for none, undefined before `hello`. */
  language: string | null | undefined = undefined;

  constructor(opts: SyncOptions) {
    this.opts = opts;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  /** Called when a `schema` event arrives, before views are re-subscribed. Returns an unsubscribe function. */
  whenSchema(listener: () => void): () => void {
    this.schemaListeners.add(listener);
    return () => {
      this.schemaListeners.delete(listener);
    };
  }

  /** Called when the account language changes, after the first `hello` (ADR-0120). Returns an unsubscribe function. */
  whenLanguage(listener: (language: string | null) => void): () => void {
    this.languageListeners.add(listener);
    return () => {
      this.languageListeners.delete(listener);
    };
  }

  /** The account language from `hello` or a `language` message; listeners hear real changes only. */
  private setLanguage(value: unknown): void {
    if (value === undefined) return;
    const language = typeof value === "string" && value ? value : null;
    const was = this.language;
    this.language = language;
    if (was !== undefined && was !== language) for (const listener of this.languageListeners) listener(language);
  }

  /** Called when the server says a pipeline configuration changed. Returns an unsubscribe function. */
  whenPipeline(listener: (project: number | null) => void): () => void {
    this.pipelineListeners.add(listener);
    return () => {
      this.pipelineListeners.delete(listener);
    };
  }

  /**
   * The installed software changed (a scan, ADR-0052): kept for the next `hello`, and declared again right away on an
   * open connection. The server replaces a Deck's presence when the same device declares itself again.
   */
  setInstalled(software: NonNullable<DeckDeclaration["software"]>): void {
    if (!this.opts.deck) return;
    if (JSON.stringify(this.opts.deck.software) === JSON.stringify(software)) return;
    this.opts.deck = { ...this.opts.deck, software };
    if (this.declared && this.ws?.readyState === WebSocket.OPEN) this.sendDeck();
  }

  /** Whether `deck` went out on the current connection (after its `hello`). */
  private declared = false;

  private sendDeck(): void {
    if (this.opts.deck) this.ws?.send(JSON.stringify({ t: "deck", protocol: DECK_PROTOCOL, ...this.opts.deck }));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ws?.close();
    await this.chain;
  }

  private connect(): void {
    const url = this.opts.server.replace(/^http/, "ws") + "/api/ws";
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${this.opts.token}`, ...(this.opts.acceptLanguage ? { "accept-language": this.opts.acceptLanguage } : {}) },
    });
    let refused = false;
    this.ws = ws;
    ws.on("open", () => {
      this.declared = false;
      this.connected = true;
      this.retryMs = 500;
    });
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as Msg;
      // A command must not wait behind a long catch-up, and a slow launch must not hold the sync back.
      if (msg.t === "command") return void this.command(ws, msg);
      this.chain = this.chain.then(() => this.apply(msg)).catch((e: unknown) => {
        this.lastError = (e as Error).message;
      });
    });
    ws.on("unexpected-response", (_req, res) => {
      refused = true;
      this.lastError = `server refused the connection: HTTP ${res.statusCode}`;
      res.resume();
      if (res.statusCode === 401) {
        // The key was revoked or replaced: retrying cannot help, and a detached agent would wait forever (ADR-0033).
        this.stopped = true;
        ws.terminate();
        this.opts.onUnauthorized?.();
        return;
      }
      // With this listener ws leaves the handshake open; ending it emits "close", which reconnects.
      ws.terminate();
    });
    ws.on("error", (e) => {
      // Ending a refused handshake emits an error of its own; the refusal is the message worth keeping.
      if (!refused) this.lastError = e.message;
    });
    ws.on("close", () => {
      this.connected = false;
      if (this.stopped) return;
      // Reconnect with backoff; catch-up through `since` makes the gap cheap.
      setTimeout(() => this.connect(), this.retryMs).unref();
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    });
  }

  private subscribe(view: ViewConfig, withSince: boolean): void {
    // Each view remembers its own journal position, so a crash between two views loses nothing.
    const since = withSince ? (this.opts.cache.getView(view.name)?.seq ?? null) : null;
    this.ws?.send(
      JSON.stringify({
        t: "sub",
        sub: view.name,
        type: view.type,
        ...(view.filter !== undefined ? { filter: view.filter } : {}),
        ...(view.sort ? { sort: view.sort } : {}),
        ...(since !== null ? { since } : {}),
      }),
    );
  }

  private async apply(msg: Msg): Promise<void> {
    const cache = this.opts.cache;
    switch (msg.t) {
      case "hello":
        this.setLanguage(msg.language);
        this.sendDeck();
        this.declared = true;
        this.live.clear();
        for (const v of this.opts.views) this.subscribe(v, true);
        return;
      case "view": {
        const view = this.opts.views.find((v) => v.name === msg.sub);
        if (!view) return;
        await this.fetchMissing(view.type, msg.ids);
        cache.setView(view.name, view.type, msg.ids, msg.seq);
        this.live.add(view.name);
        this.advance(msg.seq);
        return;
      }
      case "delta": {
        const upserts: CachedRecord[] = [];
        for (const c of msg.changes) {
          const view = this.opts.views.find((v) => v.name === c.sub);
          if (!view) continue;
          const current = cache.getView(view.name);
          if (!current) continue;
          if (c.op === "upsert") {
            upserts.push({ type: c.record.type, id: c.record.id, version: c.record.version, fields: c.record.fields });
            if (!current.ids.includes(c.id)) current.ids.push(c.id);
          } else {
            current.ids = current.ids.filter((id) => id !== c.id);
          }
          cache.setView(view.name, view.type, current.ids, current.seq);
        }
        cache.putRecords(upserts);
        const removed = msg.changes.filter((c) => c.op === "remove").map((c) => ({ view: c.sub, id: c.id }));
        if (upserts.length || removed.length) this.opts.onChange?.({ records: upserts, removed });
        this.advance(msg.seq);
        return;
      }
      case "seq":
        this.advance(msg.seq);
        return;
      case "reload":
      case "schema": {
        if (msg.t === "schema") for (const listener of this.schemaListeners) listener();
        const views = msg.t === "reload" ? this.opts.views.filter((v) => v.name === msg.sub) : this.opts.views;
        for (const v of views) {
          this.live.delete(v.name);
          this.subscribe(v, false);
        }
        return;
      }
      case "language":
        this.setLanguage(msg.language);
        return;
      case "pipeline": {
        const project = Number.isInteger(msg.project) ? msg.project : null;
        for (const listener of this.pipelineListeners) listener(project);
        return;
      }
      case "error":
        this.lastError = msg.message;
        return;
    }
  }

  /** Runs a command from the web and answers it on the socket it came on (ADR-0050). Unknown kinds are refused. */
  private async command(ws: WebSocket, msg: Extract<Msg, { t: "command" }>): Promise<void> {
    if (typeof msg.id !== "string") return;
    const kind = typeof msg.kind === "string" ? msg.kind : "";
    // The server stops waiting after `ttl`; past this moment nothing may start any more, or a click repeated after the
    // timeout would open a second copy. A second of margin covers the trip from the server.
    const ttl = typeof msg.ttl === "number" && msg.ttl > 0 ? msg.ttl : 10_000;
    const deadline = Date.now() + ttl - 1000;
    let answer: Awaited<ReturnType<NonNullable<SyncOptions["onCommand"]>>>;
    if (!this.opts.onCommand || !this.opts.deck?.commands.includes(kind)) {
      answer = { ok: false, error: { code: "unknown_command", message: `this Coreline Deck does not know the command "${kind}"; update it` } };
    } else {
      try {
        answer = await this.opts.onCommand(kind, msg.args, deadline);
      } catch (e) {
        answer = { ok: false, error: { code: "failed", message: (e as Error).message } };
      }
    }
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "command_result", id: msg.id, ...answer }));
  }

  /** Records journal progress for live views; reports it once every configured view is live. */
  private advance(seq: number): void {
    const cache = this.opts.cache;
    cache.advanceViews([...this.live], seq);
    if (this.live.size < this.opts.views.length) return;
    if (cache.seq === null || seq > cache.seq) cache.seq = seq;
    this.opts.onUpdate?.(seq);
  }

  /** Loads records the cache does not have yet, 1000 per request. */
  private async fetchMissing(type: string, ids: number[]): Promise<void> {
    const missing = this.opts.cache.missing(type, ids);
    for (let i = 0; i < missing.length; i += 1000) {
      const chunk = missing.slice(i, i + 1000);
      const res = await fetch(`${this.opts.server}/api/query`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.token}` },
        body: JSON.stringify({ type, filter: { field: "id", op: "in", value: chunk }, limit: 1000 }),
      });
      if (!res.ok) throw new Error(`fetching ${type} records failed: HTTP ${res.status}`);
      const body = (await res.json()) as { records: ServerRecord[] };
      this.opts.cache.putRecords(body.records.map((r) => ({ type: r.type, id: r.id, version: r.version, fields: r.fields })));
    }
  }
}
