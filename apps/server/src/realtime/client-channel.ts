// The client channel (ADR-0098, slice 5): a WebSocket of its own at /api/client/ws for client accounts, separate from
// the studio socket. A client subscribes to the three views of the client site (its home, one shared container, the
// feedback on one item), never to an entity type or a filter. Each view is the body its REST route returns, built
// here with the same code and the client's access at that moment; the channel keeps what it last sent per view and
// sends only the parts that changed, by key (rule 5). So nothing reaches a socket that a GET would not show: no
// unshared item, no internal note, no other group's thread, no hidden field, no studio name.
//
// When the journal moves, the scope (what is shared with the client) is read once per client account and batch, and
// only for accounts the batch can concern; views that end (an unshare, a group removal, a container or project in the
// Trash) get `gone`, and an ended session (revocation, deactivation, sign-out) closes the socket with 4401.

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type pg from "pg";
import { WebSocketServer, type WebSocket } from "ws";
import { CLIENT_LIVE_VIEWS, diffParts, keysOf, readerLanguage, splitView, type ClientLiveView } from "@coreline/shared";
import { USER_EVENT, type AuthService, type User } from "../auth/auth.ts";
import type { PermissionService } from "../auth/permissions.ts";
import type { SchemaCache } from "../api/schema-cache.ts";
import { sessionCookie } from "../api/auth-routes.ts";
import type { PictureSource } from "../data/columns.ts";
import { PROJECT_TYPE, type LoadedSchema } from "../meta/meta.ts";
import { localizeSchema } from "../meta/localize.ts";
import { loadSettings } from "../settings.ts";
import { resolveSharing, type ResolvedSharing } from "../clients/config.ts";
import { clientAccess, loadClientScope } from "../clients/access.ts";
import { CLIENT_GROUP_EVENT } from "../clients/service.ts";
import { CLIENT_NOTE_EVENT, FeedbackError, FeedbackService, type FeedbackFiles } from "../clients/feedback.ts";
import { ClientViews, type ClientContext } from "../clients/views.ts";
import { unreadNotices } from "../clients/notifications.ts";
import { publicBranding } from "../clients/branding.ts";

/** The path of the client channel. */
export const CLIENT_CHANNEL_PATH = "/api/client/ws";
/** A client site page holds at most a few views (home, or a container with one item's feedback). */
export const MAX_CLIENT_SUBS = 8;
/** How long badge recounts are gathered before they run (ADR-0100). */
const UNREAD_DELAY_MS = 200;
/** Beyond this many events since a reconnect's `since`, the view is sent whole without looking for a relevant one. */
const MAX_SINCE_SCAN = 10_000;
/**
 * Signed URLs (ADR-0024) last hours; a view whose URLs were signed longer ago than this is built again and its signed
 * parts are sent with fresh signatures, so a page left open never shows expired pictures.
 */
const RESIGN_MS = 2 * 3600_000;
/** WebSocket close code for an ended session, as on the studio socket. */
const CLOSE_SESSION_ENDED = 4401;
const SETTINGS_EVENT = "_settings";
/** Journal types that can change what any client sees, whatever project they name. */
const GLOBAL_TYPES = new Set([CLIENT_GROUP_EVENT, USER_EVENT, SETTINGS_EVENT, PROJECT_TYPE]);

type Held = ReturnType<typeof keysOf>;

interface ClientSub {
  sub: string;
  view: ClientLiveView;
  type: string | null;
  id: number | null;
  /** What was last sent: comparison keys per part, and the list order. */
  held: Held;
  /** When the client's URLs were last signed (0: unknown, they came with a body the client read earlier). */
  signedAt: number;
}

interface ClientConn {
  ws: WebSocket;
  token: string;
  user: User;
  /** The socket's Accept-Language: the language of its views when the account chose none (ADR-0119). */
  acceptLanguage: string | undefined;
  /** Projects of the client's groups as last read: a batch of events elsewhere does not concern it. */
  projects: Set<number>;
  subs: Map<string, ClientSub>;
  /** The unread notice count last sent (ADR-0100); sent again only when it moves. */
  unread: number | null;
}

/** The fields of a journal event the channel reads (the hub's batch rows). */
export interface ChannelEvent {
  seq: number;
  entity_type: string;
  entity_id: number;
  project_id: number | string | null;
  old_project_id?: number | string | null;
  op: string;
}

export interface ClientChannelDeps {
  pool: pg.Pool;
  schemas: SchemaCache;
  auth: AuthService;
  perms: PermissionService;
  /** Signs thumbnails and note attachments (drawings) as the client GETs do. */
  files?: PictureSource & FeedbackFiles;
  /** Runs work in the hub's order, so a subscription and the event pump never interleave. */
  serialize<T>(fn: () => Promise<T>): Promise<T>;
  /** The last journal position the hub processed. */
  lastSeq(): number;
}

export class ClientChannel {
  private readonly deps: ClientChannelDeps;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  private readonly conns = new Set<ClientConn>();
  private readonly unreadPending = new Set<number>();
  private unreadTimer: NodeJS.Timeout | null = null;
  private unreadBusy = false;
  private readonly views: ClientViews;
  private readonly feedback: FeedbackService;
  /** The hub position at the last pass of ready files: previews made after a client's `since` are not in the journal. */
  private picturesSeq = -1;
  /** The sharing setting as it resolved for a schema version; dropped by settings and schema events. */
  /** Per schema version and reader language: the resolved setting carries choice labels (ADR-0119). */
  private sharing = new Map<string, ResolvedSharing>();
  /** Moves with every setting or schema change, so a read that raced one is not cached. */
  private sharingGeneration = 0;
  /** The public branding last sent to sockets after a settings change (ADR-0101). */
  private lastBranding: string | null = null;

  constructor(deps: ClientChannelDeps) {
    this.deps = deps;
    this.views = new ClientViews(deps.pool, deps.files);
    this.feedback = new FeedbackService(deps.pool, deps.files ?? null);
  }

  /** Open client sockets and their views, for monitoring and tests. */
  stats(): { connections: number; subscriptions: number } {
    let subscriptions = 0;
    for (const c of this.conns) subscriptions += c.subs.size;
    return { connections: this.conns.size, subscriptions };
  }

  stop(): void {
    if (this.unreadTimer) clearTimeout(this.unreadTimer);
    this.unreadTimer = null;
    for (const c of this.conns) c.ws.terminate();
    this.conns.clear();
    this.wss.close();
  }

  // --- Connections -----------------------------------------------------------------------------

  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const cookie = sessionCookie(req.headers.cookie);
    // A cookie travels with cross-site requests too: accept it only from pages of the same host.
    if (!bearer && cookie && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const token = bearer ?? cookie ?? "";
    const authenticated = await this.deps.auth.authenticate(token);
    if (!authenticated) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    // Client accounts only (studio accounts have the studio socket), and not before a forced password change.
    if (authenticated.passwordChangeRequired || authenticated.user.kind !== "client") {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const conn: ClientConn = { ws, token, user: authenticated.user, acceptLanguage: req.headers["accept-language"], projects: new Set(), subs: new Map(), unread: null };
      this.conns.add(conn);
      ws.on("close", () => this.conns.delete(conn));
      ws.on("message", (data) => {
        const raw = data.toString();
        this.deps.serialize(() => this.onMessage(conn, raw)).catch(() => send(conn, { t: "error", message: "the request failed" }));
      });
      // No journal position here: a client hears positions only with its own views' changes.
      // The branding (ADR-0101) as it is now rides on hello: a change between the page's read and this connect is not
      // missed, and later changes come as `branding` messages.
      void this.brandingBody()
        .catch(() => null)
        .then((branding) => send(conn, branding ? { t: "hello", branding } : { t: "hello" }));
      // The unread notices badge (ADR-0100), counted with what the client may see now.
      this.scheduleUnread([conn.user.id]);
    });
  }

  private async onMessage(conn: ClientConn, raw: string): Promise<void> {
    if (!this.conns.has(conn)) return;
    let msg: { t?: unknown; sub?: unknown; view?: unknown; type?: unknown; id?: unknown; since?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return send(conn, { t: "error", message: "messages must be JSON" });
    }
    if (!msg || typeof msg !== "object") return send(conn, { t: "error", message: "messages must be JSON objects" });
    // A pong carries no journal position: how busy the studio is stays the studio's business.
    if (msg.t === "ping") return send(conn, { t: "pong" });
    if (typeof msg.sub !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(msg.sub)) return send(conn, { t: "error", message: "sub must be a short name" });
    if (msg.t === "unsub") {
      conn.subs.delete(msg.sub);
      return;
    }
    if (msg.t !== "sub") return send(conn, { t: "error", sub: msg.sub, message: `unknown message type "${String(msg.t)}"` });
    const view = CLIENT_LIVE_VIEWS.find((v) => v === msg.view);
    // Only the client site's own views: an entity type, a filter or a review is never a client subscription.
    if (!view) return send(conn, { t: "error", sub: msg.sub, message: `view must be one of ${CLIENT_LIVE_VIEWS.join(", ")}` });
    const needsTarget = view !== "home";
    const okTarget = typeof msg.type === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(msg.type) && Number.isSafeInteger(msg.id) && (msg.id as number) > 0;
    if (needsTarget && !okTarget) return send(conn, { t: "error", sub: msg.sub, message: `${view} needs type and id` });
    if (!conn.subs.has(msg.sub) && conn.subs.size >= MAX_CLIENT_SUBS) return send(conn, { t: "error", sub: msg.sub, message: `at most ${MAX_CLIENT_SUBS} views per connection` });
    const since = typeof msg.since === "number" && Number.isSafeInteger(msg.since) && msg.since >= 0 ? msg.since : null;
    try {
      await this.subscribe(conn, msg.sub, view, needsTarget ? (msg.type as string) : null, needsTarget ? (msg.id as number) : null, since);
    } catch (e) {
      console.error("client channel: subscribe", e);
      this.fail(conn, msg.sub);
    }
  }

  private async subscribe(conn: ClientConn, subId: string, view: ClientLiveView, type: string | null, id: number | null, since: number | null): Promise<void> {
    conn.subs.delete(subId);
    const ctx = await this.context(conn, await this.deps.schemas.get());
    conn.projects = new Set(ctx.scope.projects);
    const body = await this.build(ctx, view, type, id);
    if (!body) return send(conn, { t: "gone", sub: subId });
    const live = splitView(view, body);
    const seq = this.deps.lastSeq();
    // A reconnect whose view nothing has touched since: no body. Checked after the view was read, with no upper bound,
    // so an event the read already reflects but the hub has not processed yet still sends the view.
    // Previews made since `since` are not in the journal either: then the body goes too.
    const same = since !== null && since <= seq && since > this.picturesSeq && !(await this.changedSince(ctx, since));
    const held = keysOf(live);
    // With `same`, the client holds URLs signed for its earlier body: its signed parts count as unknown, so the next
    // re-signing pass (within a minute) sends them with fresh signatures.
    if (same) for (const [k, raw] of held.raw) if (/[?&]exp=\d+&sig=/.test(raw)) held.raw.set(k, "");
    conn.subs.set(subId, { sub: subId, view, type, id, held, signedAt: same ? 0 : Date.now() });
    send(conn, same ? { t: "view", sub: subId, seq, same: true } : { t: "view", sub: subId, seq, body });
  }

  /** Whether the journal holds, after `since`, an event that may concern the client (the batch filter, in SQL). */
  private async changedSince(ctx: ClientContext, since: number): Promise<boolean> {
    if (this.deps.lastSeq() - since > MAX_SINCE_SCAN) return true;
    const r = await this.deps.pool.query(
      `SELECT 1 FROM events WHERE seq > $1 AND (
         op = 'schema' OR entity_type = ANY($2::text[])
         OR (entity_type = ANY($3::text[]) AND (project_id IS NULL OR project_id = ANY($4::bigint[])
           OR (op = 'update' AND (changes->'project'->0->>'id')::bigint = ANY($4::bigint[])))))
       LIMIT 1`,
      [since, [...GLOBAL_TYPES], [...this.projectTypes(ctx.sharing)], ctx.scope.projects],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** The public branding (ADR-0101): the same body as GET /api/client/branding, and nothing else. */
  private async brandingBody() {
    const branding = publicBranding((await loadSettings(this.deps.pool))["client.branding"]);
    this.lastBranding = JSON.stringify(branding);
    return branding;
  }

  /** After a settings change: the branding to every client socket, when its public body changed. */
  private async pushBranding(): Promise<void> {
    // Every socket got the branding with hello, which also set lastBranding, so an unchanged body sends nothing.
    const before = this.lastBranding;
    const branding = await this.brandingBody();
    if (this.lastBranding === before) return;
    for (const conn of this.conns) send(conn, { t: "branding", branding });
  }

  /** Journal types whose records the client site shows or reads through: containers, items, notes, thread rows. */
  private projectTypes(sharing: ResolvedSharing): Set<string> {
    const out = new Set<string>([CLIENT_NOTE_EVENT]);
    for (const c of sharing.containers.values()) out.add(c.type).add(c.itemType);
    for (const t of sharing.items.keys()) out.add(t);
    if (sharing.notes) out.add(sharing.notes.type);
    return out;
  }

  private async resolved(schema: LoadedSchema): Promise<ResolvedSharing> {
    const key = `${schema.version}:${schema.language ?? ""}`;
    const cached = this.sharing.get(key);
    if (cached) return cached;
    // Read outside the hub's queue too (badge counts): a setting change seen while reading must not be overwritten
    // by what was read before it, so the result is kept only when no change came in meanwhile.
    const generation = this.sharingGeneration;
    const value = resolveSharing(schema, (await loadSettings(this.deps.pool))["client.sharing"]);
    if (generation === this.sharingGeneration) {
      for (const k of this.sharing.keys()) if (!k.startsWith(`${schema.version}:`)) this.sharing.delete(k);
      this.sharing.set(key, value);
    }
    return value;
  }

  /** The client's view of the studio now: one scope read (ADR-0098: the scope is never cached across changes). */
  private async context(conn: ClientConn, stored: LoadedSchema): Promise<ClientContext> {
    const user = conn.user;
    // Views carry the reader's names (ADR-0119), as the client's REST routes build them.
    const schema = localizeSchema(stored, readerLanguage(user.language, conn.acceptLanguage));
    const sharing = await this.resolved(schema);
    const scope = await loadClientScope(this.deps.pool, schema, sharing, user.id);
    return { schema, sharing, scope, access: clientAccess(user, schema, sharing, scope) };
  }

  /** A view's body, exactly as its REST route builds it; null when the client may not see it (any more). */
  private async build(ctx: ClientContext, view: ClientLiveView, type: string | null, id: number | null): Promise<unknown> {
    if (view === "home") return this.views.home(ctx);
    if (view === "container") return this.views.container(ctx, type!, id!);
    try {
      return await this.feedback.clientFeedback(ctx.schema, ctx.sharing, ctx.scope, ctx.access.user, type!, id!);
    } catch (e) {
      if (e instanceof FeedbackError && e.status === 404) return null;
      throw e;
    }
  }

  // --- The journal -----------------------------------------------------------------------------

  /**
   * A batch of journal events, in the hub's order. Sessions are checked again on account events; then each client
   * account the batch may concern has its scope read once and its views built once (shared by its tabs), and every view
   * whose parts changed gets a delta. A batch that changes nothing a client sees sends that client nothing.
   */
  async batch(events: ChannelEvent[], lastSeq: number): Promise<void> {
    // First, whatever else: a later subscription must never be built with a setting that changed meanwhile.
    if (events.some((e) => e.entity_type === SETTINGS_EVENT || e.op === "schema")) {
      this.sharing.clear();
      this.sharingGeneration++;
    }
    if (!this.conns.size || !events.length) return;
    if (events.some((e) => e.entity_type === SETTINGS_EVENT)) await this.pushBranding();
    if (events.some((e) => e.entity_type === USER_EVENT)) await this.recheckSessions();
    if (!this.conns.size) return;
    const schema = await this.deps.schemas.get();
    const sharing = await this.resolved(schema);
    const projectTypes = this.projectTypes(sharing);
    const containerTypes = new Set([...sharing.containers.keys()]);
    const num = (v: number | string | null | undefined) => (v === null || v === undefined ? null : Number(v));
    const global = events.some((e) => GLOBAL_TYPES.has(e.entity_type) || e.op === "schema");
    const touched = new Set<number>();
    /** Events of the shown types: what each view checks before it is built again. */
    const shown: ChannelEvent[] = [];
    for (const e of events) {
      if (!projectTypes.has(e.entity_type)) continue;
      shown.push(e);
      for (const p of [num(e.project_id), num(e.old_project_id)]) if (p !== null) touched.add(p);
    }
    if (!global && !shown.length) return;

    const contexts = new Map<string, Promise<ClientContext>>();
    const bodies = new Map<string, Promise<unknown>>();
    for (const conn of [...this.conns]) {
      if (!conn.subs.size) continue;
      // A studio-wide change (a group, an account, the setting, a project) or a change in one of the client's projects.
      // A record without a project concerns nobody's scope.
      if (!global && ![...conn.projects].some((p) => touched.has(p))) continue;
      let ctxP = contexts.get(contextKey(conn));
      if (!ctxP) contexts.set(contextKey(conn), (ctxP = this.context(conn, schema)));
      for (const sub of [...conn.subs.values()]) {
        // One client's failure must not cost the others their updates: that view is asked for again by the page.
        try {
          const ctx = await ctxP;
          conn.projects = new Set(ctx.scope.projects);
          if (!global && !this.concerns(sub, shown, containerTypes, sharing, ctx)) continue;
          const key = `${contextKey(conn)}:${sub.view}:${sub.type}:${sub.id}`;
          let bodyP = bodies.get(key);
          if (!bodyP) bodies.set(key, (bodyP = this.build(ctx, sub.view, sub.type, sub.id)));
          this.push(conn, sub, await bodyP, lastSeq);
        } catch (e) {
          console.error("client channel: view", e);
          this.fail(conn, sub.sub);
        }
      }
    }
    // What a notice may show moves with the scope and the threads (an unshare, an item off the list, a reply deleted or
    // made internal hides it): the badge of every client the batch may concern is counted again, soon and off the queue.
    this.scheduleUnread([...this.conns].filter((c) => global || [...c.projects].some((p) => touched.has(p))).map((c) => c.user.id));
  }

  /** A view that could not be built: it ends with an error the page answers by subscribing again. */
  private fail(conn: ClientConn, subId: string): void {
    conn.subs.delete(subId);
    send(conn, { t: "error", sub: subId, retry: true, message: "the view could not be read; subscribe again" });
  }

  /** Whether a batch's events of shown types may change one view (the scope already moved with global events). */
  private concerns(sub: ClientSub, shown: ChannelEvent[], containerTypes: Set<string>, sharing: ResolvedSharing, ctx: ClientContext): boolean {
    // A container's list edit or Trash move changes which items (and so which feedback) the client sees.
    if (shown.some((e) => containerTypes.has(e.entity_type))) return true;
    if (sub.view === "home") return true;
    if (sub.view === "container") {
      // An item shown now, or one listed that may show now (restored from the Trash, moved into the project).
      const listed = new Set(ctx.scope.containers.find((c) => c.type === sub.type && c.id === sub.id)?.items ?? []);
      const itemType = sharing.containers.get(sub.type!)?.itemType;
      return shown.some((e) => e.entity_type === itemType && (sub.held.keys.has(`item:${e.entity_id}`) || listed.has(Number(e.entity_id))));
    }
    // Feedback: the item itself (its decision, a Trash move), or any thread note or thread row of the project.
    const noteType = sharing.notes?.type;
    return shown.some((e) => (e.entity_type === sub.type && Number(e.entity_id) === sub.id) || e.entity_type === CLIENT_NOTE_EVENT || e.entity_type === noteType);
  }

  /** Sends a view's changed parts, or `gone` when the client may no longer see it. */
  private push(conn: ClientConn, sub: ClientSub, body: unknown, seq: number): void {
    if (conn.subs.get(sub.sub) !== sub) return;
    if (!body) {
      conn.subs.delete(sub.sub);
      send(conn, { t: "gone", sub: sub.sub });
      return;
    }
    const live = splitView(sub.view, body);
    const resign = Date.now() - sub.signedAt > RESIGN_MS;
    const delta = diffParts(sub.held, live, { exact: resign });
    if (resign) sub.signedAt = Date.now();
    if (!delta) return;
    sub.held = keysOf(live);
    send(conn, { t: "delta", sub: sub.sub, seq, ...delta });
  }

  /**
   * Views whose URLs are getting old (or came with an earlier body) are built again, and their signed parts sent with
   * fresh signatures. Run with the hub's session recheck, once a minute.
   */
  async resign(): Promise<void> {
    if (!this.conns.size) return;
    const schema = await this.deps.schemas.get();
    const contexts = new Map<string, Promise<ClientContext>>();
    for (const conn of [...this.conns]) {
      for (const sub of [...conn.subs.values()]) {
        if (sub.view === "feedback" || Date.now() - sub.signedAt <= RESIGN_MS) continue;
        try {
          let ctxP = contexts.get(contextKey(conn));
          if (!ctxP) contexts.set(contextKey(conn), (ctxP = this.context(conn, schema)));
          this.push(conn, sub, await this.build(await ctxP, sub.view, sub.type, sub.id), this.deps.lastSeq());
        } catch (e) {
          console.error("client channel: resign", e);
          this.fail(conn, sub.sub);
        }
      }
    }
  }

  /** Files got their previews (ADR-0061): thumbnails and covers on homes and containers may have appeared. */
  async refreshPictures(): Promise<void> {
    this.picturesSeq = this.deps.lastSeq();
    if (!this.conns.size) return;
    const schema = await this.deps.schemas.get();
    const contexts = new Map<string, Promise<ClientContext>>();
    for (const conn of [...this.conns]) {
      for (const sub of [...conn.subs.values()]) {
        if (sub.view === "feedback") continue;
        try {
          let ctxP = contexts.get(contextKey(conn));
          if (!ctxP) contexts.set(contextKey(conn), (ctxP = this.context(conn, schema)));
          this.push(conn, sub, await this.build(await ctxP, sub.view, sub.type, sub.id), this.deps.lastSeq());
        } catch (e) {
          console.error("client channel: pictures", e);
          this.fail(conn, sub.sub);
        }
      }
    }
  }

  /**
   * The unread notice count of these client accounts (ADR-0100) to their sockets (or to one new socket): after the
   * notifier wrote notices, after a read elsewhere, and when a socket connects. Counted per account, once.
   */
  async pushUnread(users: number[]): Promise<void> {
    const wanted = new Set(users);
    const targets = [...this.conns].filter((c) => wanted.has(c.user.id));
    if (!targets.length) return;
    const schema = await this.deps.schemas.get();
    const counts = new Map<number, Promise<number>>();
    for (const conn of targets) {
      let n = counts.get(conn.user.id);
      if (!n)
        counts.set(
          conn.user.id,
          (n = this.context(conn, schema).then((ctx) => {
            // The projects a socket without views follows too, so later batches recount its badge.
            for (const c of targets) if (c.user.id === conn.user.id) c.projects = new Set(ctx.scope.projects);
            return unreadNotices(this.deps.pool, this.feedback, ctx);
          })),
        );
      const unread = await n.catch(() => null);
      if (unread === null || !this.conns.has(conn) || unread === conn.unread) continue;
      conn.unread = unread;
      send(conn, { t: "notifications", unread });
    }
  }

  /**
   * Counts the badge of these accounts again soon, coalesced and outside the hub's queue: counting reads the scope and
   * the threads, and must not hold up anyone's deltas. One pass runs at a time, so a later count is never overtaken.
   */
  scheduleUnread(users: Iterable<number>): void {
    for (const u of users) this.unreadPending.add(u);
    if (this.unreadTimer || this.unreadBusy || !this.unreadPending.size) return;
    this.unreadTimer = setTimeout(() => void this.countUnread(), UNREAD_DELAY_MS);
    this.unreadTimer.unref?.();
  }

  /** One recount pass at a time; accounts asked for meanwhile wait for the next pass. */
  private async countUnread(): Promise<void> {
    this.unreadTimer = null;
    this.unreadBusy = true;
    try {
      while (this.unreadPending.size) {
        const due = [...this.unreadPending];
        this.unreadPending.clear();
        await this.pushUnread(due).catch((e: unknown) => console.error("client channel: unread", e));
      }
    } finally {
      this.unreadBusy = false;
    }
  }

  /** Closes sockets whose session ended (revoked, deactivated, signed out, expired) and refreshes the others' user. */
  async recheckSessions(): Promise<void> {
    for (const conn of [...this.conns]) {
      const a = await this.deps.auth.authenticate(conn.token);
      if (!a || a.passwordChangeRequired || a.user.kind !== "client") {
        this.conns.delete(conn);
        conn.ws.close(CLOSE_SESSION_ENDED, "session ended");
      } else {
        conn.user = a.user;
      }
    }
  }
}

/** Contexts are shared by the sockets of one account that read in one language. */
function contextKey(conn: ClientConn): string {
  return `${conn.user.id}:${readerLanguage(conn.user.language, conn.acceptLanguage)}`;
}

function send(conn: ClientConn, msg: unknown): void {
  if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg));
}
