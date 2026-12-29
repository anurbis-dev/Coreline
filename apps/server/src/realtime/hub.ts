// Realtime views over WebSocket (ADR-0010): subscriptions hold ordered id lists; journal events become
// permission-filtered upserts and removes. Work is serialized per server process so views see events in seq order.

import { readerLanguage } from "@coreline/shared";
import { localizeSchema } from "../meta/localize.ts";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import pg from "pg";
import { WebSocketServer, type WebSocket } from "ws";
import { FILE_TYPES, evaluateFilter, validateFilter, type EntityRecord, type ResolvedCondition, type ResolvedFilter } from "@coreline/shared";
import { USER_EVENT, type AuthService, type User } from "../auth/auth.ts";
import type { Access, PermissionService } from "../auth/permissions.ts";
import type { SchemaCache } from "../api/schema-cache.ts";
import { sessionCookie } from "../api/auth-routes.ts";
import { columnDependencies, type ColumnSpec } from "../data/columns.ts";
import { queryIds, QueryError, type SortKey } from "../data/query.ts";
import { computedFieldTypes, filterComputedTypes, rowLocalCondition } from "../data/computed.ts";
import { recordForReader, withFormulaValues } from "../data/formula-values.ts";
import { rowToRecord, selectColumns, type StoredRecord } from "../data/records.ts";
import { PROJECT_TYPE, schemaTypeVersions, type EntityTypeMeta, type LoadedSchema } from "../meta/meta.ts";
import { unreadCount } from "../notifications/notifications.ts";
import { parseNotice, visibleMarks } from "../people/marks.ts";
import type { FileService } from "../files/files.ts";
import { DeckRouter } from "./decks.ts";
import { CLIENT_CHANNEL_PATH, ClientChannel } from "./client-channel.ts";
import { CLIENT_NOTIFY_CHANNEL } from "../clients/notifications.ts";
import { loadRows, loadShots, resolveTarget, reviewIdOf, ReviewError, REVIEW_EVENT, shotViews, splitRows, type SeqRange, type Target } from "../review/review.ts";

export const MAX_CATCH_UP_EVENTS = 10_000;
export const MAX_SUBS_PER_CONNECTION = 50;
/** WebSocket close code for an ended session (4000-4999 are application codes). */
export const CLOSE_SESSION_ENDED = 4401;
const RECHECK_MS = 60_000;
/** Journal type of project configuration saves (ADR-0016); the entity id is the project, 0 for the studio. */
const PIPELINE_EVENT = "_pipeline";
const BATCH = 1000;

interface Subscription {
  sub: string;
  type: string;
  filterInput: unknown;
  sort: SortKey[] | undefined;
  /** The user's filter, resolved against their view of the schema; null when the view has no filter. */
  filter: ResolvedFilter | null;
  /** Filter or row condition goes through links: membership is decided in SQL, and linked types are watched. */
  viaSql: boolean;
  dependsOn: Set<string>;
  /**
   * Reviewed types whose records decide, by a condition on themselves, whether the reader sees notes mirrored from
   * their reviews (ADR-0110). A change of such a record re-checks only the notes mirrored from its reviews.
   */
  reviewTypes: Set<string>;
  /** Whether the view asked for linked columns: its own records' changes can change them too (a thumbnail field). */
  columns: boolean;
  /** Types whose changes can change the view's linked columns (ADR-0020). */
  columnTypes: Set<string>;
  /**
   * Every type the view reads (ADR-0060): its own, the filter's and row condition's paths, linked columns, path sorts
   * and aggregates. A schema change of one of them reloads the view; other schema changes leave it live.
   */
  types: Set<string>;
  /** Types a path sort goes through (ADR-0048): their changes reorder the view, so it is sent again, ordered. */
  sortTypes: Set<string>;
  /** Types behind the type's query fields the reader may see (ADR-0070): their changes send `columns_stale`. */
  queryTypes: Set<string>;
  /**
   * The type has formula fields the reader may see (ADR-0093): an edit of a row in view names it in `columns_stale`,
   * as its delta carries no formula values.
   */
  formulaOwn: boolean;
  /**
   * Types behind the query fields the view filters or sorts by (ADR-0070): their visible changes send the view again,
   * at most once per interval, since membership and order may have moved.
   */
  queryViewTypes: Set<string>;
  requery: { last: number; timer: ReturnType<typeof setTimeout> | null };
  timeZone: string | undefined;
  /** With `aggregates`: types whose changes can change counts and summaries over the view's type (ADR-0048). */
  aggregateTypes: Set<string> | null;
  /**
   * With `aggregates.project` (ADR-0062): only changes of records in this project, or of no project (studio-wide types
   * such as steps), make the counts stale; a project overview is not refreshed by work in other projects.
   */
  aggregateProject: number | null;
  /** Notices sent at most once per interval: when the last went out, what waits, and the timer that sends it. */
  throttle: Map<string, { last: number; types: Set<string>; ids: Set<number>; due: boolean; timer: ReturnType<typeof setTimeout> | null }>;
  ids: Set<number>;
  /** Events up to this seq are already reflected in `ids`. */
  fromSeq: number;
}

/** A subscription to one review (ADR-0037): rows are sent by id as they change. */
interface ReviewSub {
  sub: string;
  target: Target;
  /** Null until the review's first write. */
  reviewId: number | null;
  /** Changes up to this seq have been sent. */
  fromSeq: number;
  /** Types the reader's row condition goes through: their changes can take the record out of view. */
  dependsOn: Set<string>;
}

/** What one batch computes once for every review subscription (ADR-0037): many reviewers usually share a review. */
interface ReviewBatchCache {
  lastSeq: number;
  schema: LoadedSchema;
  /** Reviews written in the batch. */
  written: Set<number>;
  /** Review ids found for subscriptions made before the review existed, by target. */
  ids: Map<string, number | null>;
  visible: Map<string, boolean>;
  messages: Map<string, { rows: Awaited<ReturnType<typeof loadRows>>; shots: Record<string, unknown> }>;
}
const targetKey = (t: Target) => `${t.type}:${t.id}:${t.field}`;

interface Connection {
  ws: WebSocket;
  /** Kept to re-check the session: sign-out, expiry, or deactivation closes the socket. */
  token: string;
  user: User;
  /** The upgrade request's Accept-Language, for the reader's schema names when the account has no language (ADR-0119). */
  acceptLanguage: string | undefined;
  access: Access;
  subs: Map<string, Subscription>;
  reviews: Map<string, ReviewSub>;
}

/** `types`: for a "schema" event, the entity types it touched (ADR-0060), or "all"; null for older events. */
type BatchEvent = {
  seq: number;
  entity_type: string;
  entity_id: number;
  project_id: number | string | null;
  /** The project a record was moved out of, on an update that moved it (its `project` change's old value). */
  old_project_id?: number | string | null;
  op: string;
  types?: string[] | "all" | null;
};

type Change = { sub: string; op: "upsert"; id: number; record: StoredRecord } | { sub: string; op: "remove"; id: number };

export interface HubDeps {
  pool: pg.Pool;
  databaseUrl: string;
  schemas: SchemaCache;
  auth: AuthService;
  perms: PermissionService;
  /** Signed URLs for review shots; without it shots are sent without URLs. */
  files?: FileService;
  /** Coreline Decks online and commands to them (ADR-0050); the HTTP routes share the same router. */
  decks?: DeckRouter;
  /** Least time between two `columns_stale` or `aggregates_stale` notices of one subscription (ADR-0048); default 1 s. */
  staleIntervalMs?: number;
}

/** Most paths a subscription's `aggregates` may name. */
const MAX_AGGREGATE_PATHS = 40;

export class RealtimeHub {
  private readonly deps: HubDeps;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  private readonly conns = new Set<Connection>();
  private listener: pg.Client | null = null;
  private lastSeq = 0;
  private permVersion = 0;
  /** Each entity type's schema version (ADR-0060), moved by the schema events this hub has processed. */
  private typeVersions: Record<string, number> = {};
  /** Serializes the event pump and subscription setup. */
  private chain: Promise<unknown> = Promise.resolve();
  private pumping = false;
  private closed = false;
  private recheckTimer: NodeJS.Timeout | null = null;
  readonly decks: DeckRouter;
  /** Client accounts' own channel (ADR-0098, slice 5), fed by this hub's event pump in the same order. */
  readonly clients: ClientChannel;
  private readonly stopPresence: () => void;

  constructor(deps: HubDeps) {
    this.deps = deps;
    this.decks = deps.decks ?? new DeckRouter();
    this.clients = new ClientChannel({
      pool: deps.pool,
      schemas: deps.schemas,
      auth: deps.auth,
      perms: deps.perms,
      ...(deps.files ? { files: deps.files } : {}),
      serialize: (fn) => this.serialize(fn),
      lastSeq: () => this.lastSeq,
    });
    // A Deck came online or went offline: every connection of its user hears it, as a delta by device.
    this.stopPresence = this.decks.onPresence((userId, change) => {
      for (const conn of this.conns) if (conn.user.id === userId) send(conn, { t: "decks", ...change });
    });
  }

  async start(server: Server): Promise<void> {
    this.lastSeq = await this.counter();
    this.permVersion = await this.permissionsVersion();
    this.typeVersions = await schemaTypeVersions(this.deps.pool);
    this.listener = new pg.Client({ connectionString: this.deps.databaseUrl });
    await this.listener.connect();
    this.listener.on("notification", (n) => {
      if (n.channel === "notifications") void this.serialize(() => this.pushUnread(n.payload ?? "*")).catch(() => {});
      else if (n.channel === "personal") void this.serialize(() => this.pushMark(n.payload)).catch(() => {});
      else if (n.channel === "files") this.fileReady(Number(n.payload));
      else if (n.channel === CLIENT_NOTIFY_CHANNEL) {
        const users = (n.payload ?? "").split(",").map(Number).filter((x) => Number.isSafeInteger(x) && x > 0);
        this.clients.scheduleUnread(users);
      }
      else this.schedulePump();
    });
    this.listener.on("error", () => {
      // Connection lost: a restart of the server process reconnects; keep serving existing sockets meanwhile.
    });
    await this.listener.query("LISTEN events");
    await this.listener.query("LISTEN notifications");
    await this.listener.query("LISTEN files");
    await this.listener.query("LISTEN personal");
    await this.listener.query(`LISTEN ${CLIENT_NOTIFY_CHANNEL}`);
    this.recheckTimer = setInterval(() => void this.serialize(async () => (await this.recheckSessions(), await this.clients.recheckSessions(), await this.clients.resign())).catch(() => {}), RECHECK_MS);
    this.recheckTimer.unref();
    server.on("upgrade", (req, socket, head) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === CLIENT_CHANNEL_PATH) this.clients.upgrade(req, socket, head).catch(() => socket.destroy());
      else if (path === "/api/ws") this.upgrade(req, socket, head).catch(() => socket.destroy());
    });
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.stopPresence();
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    for (const c of this.conns) c.ws.terminate();
    this.conns.clear();
    this.clients.stop();
    await this.chain.catch(() => {});
    await this.listener?.end().catch(() => {});
    this.wss.close();
  }

  /** Number of open connections and subscriptions, for monitoring and tests. */
  stats(): { connections: number; subscriptions: number; lastSeq: number; clients: { connections: number; subscriptions: number } } {
    let subscriptions = 0;
    for (const c of this.conns) subscriptions += c.subs.size + c.reviews.size;
    return { connections: this.conns.size, subscriptions, lastSeq: this.lastSeq, clients: this.clients.stats() };
  }

  // --- Connections -----------------------------------------------------------------------------

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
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
    // A session that must set a new password first gets no live data (ADR-0054), nor does a client account here: it has
    // its own channel (ADR-0098, slice 5); studio realtime, Decks and agent sync are studio tools.
    if (authenticated.passwordChangeRequired || authenticated.twoFactorSetupRequired || authenticated.user.kind === "client") {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const acceptLanguage = ([] as Array<string | undefined>).concat(req.headers["accept-language"])[0];
    const schema = await this.deps.schemas.get();
    const access = await this.deps.perms.accessFor(authenticated.user, localizeSchema(schema, readerLanguage(authenticated.user.language, acceptLanguage)));
    const unread = await unreadCount(this.deps.pool, authenticated.user.id);
    // The journal's head: no `seq` a client was ever sent is beyond it, unless the database went back (ADR-0057).
    const journalHead = await this.counter();
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const conn: Connection = { ws, token, user: authenticated.user, acceptLanguage, access, subs: new Map(), reviews: new Map() };
      this.conns.add(conn);
      const deckSocket = { send: (msg: unknown) => send(conn, msg) };
      ws.on("close", () => {
        this.conns.delete(conn);
        this.decks.unregister(conn.user.id, deckSocket);
      });
      ws.on("message", (data) => {
        const raw = data.toString();
        // Deck messages (ADR-0050) are answered at once: a command result must not wait behind the event pump.
        if (this.deckMessage(conn, deckSocket, raw)) return;
        this.serialize(() => this.onMessage(conn, raw)).catch((e: unknown) => send(conn, { t: "error", message: (e as Error).message }));
      });
      // The account's own language choice (ADR-0120), so Deck and its agent follow it; null: the device's.
      send(conn, { t: "hello", seq: this.lastSeq, head: journalHead, schemaVersion: schema.version, unread, language: authenticated.user.language });
      send(conn, { t: "decks", decks: this.decks.list(authenticated.user.id) });
    });
  }

  /** Handles `deck` and `command_result` from an agent (ADR-0050). False for every other message. */
  private deckMessage(conn: Connection, socket: { send(msg: unknown): void }, raw: string): boolean {
    if (!raw.includes('"deck"') && !raw.includes('"command_result"')) return false;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (!msg || typeof msg !== "object") return false;
    if (msg.t === "deck") {
      const refused = this.decks.register(conn.user.id, socket, msg);
      if (refused) send(conn, { t: "error", message: refused });
      return true;
    }
    if (msg.t === "command_result") {
      this.decks.result(conn.user.id, socket, msg);
      return true;
    }
    return false;
  }

  private async onMessage(conn: Connection, raw: string): Promise<void> {
    let msg: { t?: string; sub?: unknown; type?: unknown; id?: unknown; field?: unknown; filter?: unknown; sort?: unknown; since?: unknown; timeZone?: unknown; columns?: unknown; aggregates?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      send(conn, { t: "error", message: "messages must be JSON" });
      return;
    }
    if (msg.t === "ping") return send(conn, { t: "pong", seq: this.lastSeq });
    if (typeof msg.sub !== "string" || msg.sub.length === 0 || msg.sub.length > 64) {
      return send(conn, { t: "error", message: "sub must be a short string" });
    }
    if (msg.t === "unsub") {
      conn.subs.delete(msg.sub);
      conn.reviews.delete(msg.sub);
      return;
    }
    if (msg.t !== "sub" && msg.t !== "review_sub") return send(conn, { t: "error", sub: msg.sub, message: `unknown message type "${String(msg.t)}"` });
    if (!conn.subs.has(msg.sub) && !conn.reviews.has(msg.sub) && conn.subs.size + conn.reviews.size >= MAX_SUBS_PER_CONNECTION) {
      return send(conn, { t: "error", sub: msg.sub, message: `at most ${MAX_SUBS_PER_CONNECTION} subscriptions per connection` });
    }
    const since = typeof msg.since === "number" && Number.isInteger(msg.since) ? msg.since : null;
    if (msg.t === "review_sub") {
      const key = /^[a-z][a-z0-9_]{0,39}$/;
      if (typeof msg.type !== "string" || !key.test(msg.type) || typeof msg.field !== "string" || !key.test(msg.field) || !Number.isSafeInteger(msg.id) || (msg.id as number) < 1) {
        return send(conn, { t: "error", sub: msg.sub, message: "review_sub needs type, id and field" });
      }
      // One name, one subscription: a view of that name ends.
      conn.subs.delete(msg.sub);
      try {
        await this.subscribeReview(conn, msg.sub, { type: msg.type, id: msg.id as number, field: msg.field }, since);
      } catch (e) {
        if (e instanceof ReviewError || e instanceof QueryError) return send(conn, { t: "error", sub: msg.sub, message: e.message });
        throw e;
      }
      return;
    }
    conn.reviews.delete(msg.sub);
    try {
      await this.subscribe(conn, msg.sub, String(msg.type), msg.filter, msg.sort as SortKey[] | undefined, since, typeof msg.timeZone === "string" ? msg.timeZone : undefined, msg.columns, msg.aggregates);
    } catch (e) {
      if (e instanceof QueryError) return send(conn, { t: "error", sub: msg.sub, message: e.message });
      throw e;
    }
  }

  private async subscribe(
    conn: Connection,
    subId: string,
    type: string,
    filterInput: unknown,
    sort: SortKey[] | undefined,
    since: number | null,
    timeZone?: string,
    columns?: unknown,
    aggregates?: unknown,
  ) {
    const schema = await this.deps.schemas.get();
    const view = conn.access.schema.types.get(type);
    if (!view) throw new QueryError(`unknown entity type "${type}"`);
    let filter: ResolvedFilter | null = null;
    if (filterInput !== undefined) {
      // Relative dates are fixed when the view starts; clients re-subscribe to move them (for example each day).
      const v = validateFilter(filterInput, conn.access.schema.schema, type, { me: conn.user.person, myProjects: conn.access.myProjects, ...(timeZone ? { timeZone } : {}) });
      if (!v.ok) throw new QueryError(`invalid filter: ${v.errors.map((e) => `${e.at || "/"} ${e.message}`).join("; ")}`);
      filter = v.filter;
    }
    const rows = conn.access.rows(type, "view");
    const dependsOn = new Set<string>();
    for (const f of [filter, rows === "deny" ? null : rows]) if (f) collectPathTypes(f, dependsOn);
    // A filter or sort on a query field (ADR-0070) depends on the records it counts: the view is sent again, throttled.
    // Row-local formulas (ADR-0093) are in the records themselves, judged in memory and kept in place like stored fields.
    const queryViewTypes = new Set<string>(filter ? filterComputedTypes(schema, conn.access, filter, { rowLocal: false }) : []);
    // Linked columns are not sent over the socket: the client reads them with /api/columns and gets a
    // "columns_stale" notice when records they depend on change.
    const columnTypes = columns === undefined ? new Set<string>() : columnDependencies(this.deps.pool, schema, conn.access, type, columns as ColumnSpec[]);
    // A path sort (ADR-0048) depends on the records it goes through: their changes reorder the view, which deltas do
    // not carry, so the view is sent again in its new order (clients take a repeated "view" as the new list).
    const sortTypes = new Set<string>();
    const hopTypes = (path: unknown, what: string): string[] => {
      const v = validateFilter({ field: path, op: "is_null" }, conn.access.schema.schema, type);
      if (!v.ok) throw new QueryError(`${what}: ${v.errors.map((e) => e.message).join("; ")}`);
      return (v.filter as ResolvedCondition).steps.map((s) => s.to);
    };
    if (Array.isArray(sort))
      for (const k of sort) {
        if (typeof k?.field !== "string") continue;
        if (k.field.includes(".")) for (const t of hopTypes(k.field, `sort "${k.field}"`)) sortTypes.add(t);
        // A sort by a query field (ADR-0070), on the record or at the end of a path, reorders when its records change.
        const v = validateFilter({ field: k.field, op: "is_null" }, conn.access.schema.schema, type);
        if (v.ok && (v.filter as ResolvedCondition).field.computed) for (const t of filterComputedTypes(schema, conn.access, v.filter, { rowLocal: false })) queryViewTypes.add(t);
      }
    const queryTypes = new Set<string>();
    for (const f of view.fields.values()) if (f.def.computed) for (const t of computedFieldTypes(schema, conn.access, type, f.def.key)) queryTypes.add(t);
    // Row-local formula values come stamped in the delta; the others are read again after an edit of the row.
    const formulaOwn = [...view.fields.values()].some((f) => f.def.formula === "read");
    // Counts and summaries over the type (filter panel, summary row) go stale when any record of the type changes, in the
    // view or not, or a record they reach through the filter or the given paths.
    let aggregateTypes: Set<string> | null = null;
    let aggregateProject: number | null = null;
    if (aggregates !== undefined) {
      const paths = (aggregates as { paths?: unknown } | null)?.paths ?? [];
      const keys = aggregates && typeof aggregates === "object" && !Array.isArray(aggregates) ? Object.keys(aggregates) : null;
      const project = (aggregates as { project?: unknown } | null)?.project;
      if (
        !keys ||
        keys.some((k) => k !== "paths" && k !== "project") ||
        !Array.isArray(paths) ||
        paths.length > MAX_AGGREGATE_PATHS ||
        (project !== undefined && !(Number.isSafeInteger(project) && (project as number) > 0))
      )
        throw new QueryError(`aggregates must be { "paths"?: [up to ${MAX_AGGREGATE_PATHS} field paths], "project"?: id }`);
      aggregateProject = project === undefined ? null : (project as number);
      aggregateTypes = new Set([type, ...dependsOn]);
      for (const p of paths) {
        for (const t of hopTypes(p, `aggregates path "${String(p)}"`)) aggregateTypes.add(t);
        // Counts by a query field (ADR-0070) change with the records it counts.
        const v = validateFilter({ field: p, op: "is_null" }, conn.access.schema.schema, type);
        if (v.ok) for (const t of filterComputedTypes(schema, conn.access, v.filter)) aggregateTypes.add(t);
      }
      // So do counts under a filter on one, and counts over the type's own query fields, which clients name without a
      // path (a section, a summary, a group level or an overview chart over `n_tasks`).
      if (filter) for (const t of filterComputedTypes(schema, conn.access, filter)) aggregateTypes.add(t);
      for (const f of view.fields.values()) if (f.def.computed) for (const t of computedFieldTypes(schema, conn.access, type, f.def.key)) aggregateTypes.add(t);
    }
    const reviewTypes = rows === "deny" || rows === null ? new Set<string>() : reviewSourceTypes(rows);
    const types = new Set([type, ...dependsOn, ...reviewTypes, ...columnTypes, ...sortTypes, ...queryTypes, ...queryViewTypes, ...(aggregateTypes ?? [])]);
    // A record's computed field values are not in it, so a filter naming one is judged in SQL, never in memory; the
    // record's own row-local formulas are stamped into it (ADR-0093), so a filter on them is judged in memory.
    const usesQuery = filter !== null && filterComputedTypes(schema, conn.access, filter, { rowLocal: false }).size > 0;
    const sql = dependsOn.size > 0 || usesQuery || (rows !== "deny" && rows !== null && hasReviewSource(rows));
    const sub: Subscription = { sub: subId, type, filterInput, sort, filter, viaSql: sql, dependsOn, reviewTypes, columns: columns !== undefined, columnTypes, types, sortTypes, queryTypes, formulaOwn, queryViewTypes, requery: { last: 0, timer: null }, timeZone, aggregateTypes, aggregateProject, throttle: new Map(), ids: new Set(), fromSeq: 0 };

    // The id list and the journal position come from one snapshot, so they agree exactly (ADR-0010).
    const client = await this.deps.pool.connect();
    let ids: number[];
    let seq: number;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      seq = Number((await client.query("SELECT seq FROM journal_counter")).rows[0].seq);
      ids = await queryIds(client, schema, { type, ...(filterInput !== undefined ? { filter: filterInput } : {}), ...(sort ? { sort } : {}), ...(timeZone ? { timeZone } : {}) }, conn.access);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    if (since !== null && seq - since > MAX_CATCH_UP_EVENTS) {
      send(conn, { t: "reload", sub: subId, code: "catch_up", reason: "too many changes since the last update" });
      return;
    }
    sub.ids = new Set(ids);
    sub.fromSeq = seq;
    conn.subs.set(subId, sub);
    send(conn, { t: "view", sub: subId, seq, ids, types: [...types] });

    // Records in the view that changed after the client's last update: send them so it refetches nothing.
    if (since !== null && since < seq) {
      const changed = await this.changedIds(type, since, seq);
      const inView = changed.filter((id) => sub.ids.has(id));
      if (inView.length) {
        const records = await this.loadRecords(schema.types.get(type)!, inView);
        send(conn, { t: "delta", seq, changes: inView.map((id) => ({ sub: subId, op: "upsert", id, record: recordForReader(schema, conn.access, records.get(id)!) })) });
      }
    }
    // Events the pump already processed after the snapshot: re-check those records now.
    if (this.lastSeq > seq) {
      const changed = await this.changedIds(type, seq, this.lastSeq);
      const changes = await this.refreshMembership(conn, sub, schema, changed);
      sub.fromSeq = this.lastSeq;
      if (changes.length) send(conn, { t: "delta", seq: this.lastSeq, changes });
    }
    // Counts the client held from before (a reconnect) or that changed since the snapshot may be out of date.
    if (sub.aggregateTypes && (since !== null || this.lastSeq > seq)) this.notifyStale(conn, sub, "aggregates_stale", [], []);
    // Every record changed after `since` has been sent: from here the client's records agree with its `seq`, so it may
    // keep that `seq` (ADR-0057). Until now it held ids from the snapshot but records from `since`.
    if (since !== null && conn.subs.get(subId) === sub) send(conn, { t: "caught_up", sub: subId, seq: sub.fromSeq });
  }

  /**
   * Starts a review subscription (ADR-0037): the whole review, or with `since` the rows changed after it. Rows carry
   * the seq of their last write, so catch-up reads the review, not the journal.
   */
  private async subscribeReview(conn: Connection, subId: string, target: Target, since: number | null): Promise<void> {
    const schema = await this.deps.schemas.get();
    const client = await this.deps.pool.connect();
    let seq: number;
    let reviewId: number | null;
    let rows: Awaited<ReturnType<typeof loadRows>> = [];
    let shots = new Map<string, number>();
    let whole = since === null;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      seq = Number((await client.query("SELECT seq FROM journal_counter")).rows[0].seq);
      // A position this journal never reached (a restored database, another server): the client's copy is unknown.
      if (since !== null && since > seq) whole = true;
      await resolveTarget(client, schema, conn.access, target, "read");
      reviewId = await reviewIdOf(client, target);
      if (reviewId !== null) {
        const range: SeqRange | undefined = whole ? undefined : { since: since! };
        rows = await loadRows(client, reviewId, range);
        shots = await loadShots(client, reviewId, range);
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    const shotMsg = await shotViews(this.deps.files, shots);
    // The record's view condition and the review's (ADR-0039): a change through either re-checks the subscription.
    const dependsOn = new Set<string>();
    for (const rule of [conn.access.rows(target.type, "view"), conn.access.reviewRows(target.type, target.field, "view")]) if (rule && rule !== "deny") collectPathTypes(rule, dependsOn);
    // The message is complete before the subscription starts, so no delta can come without the rows under it.
    const sub: ReviewSub = { sub: subId, target, reviewId, fromSeq: seq, dependsOn };
    conn.reviews.set(subId, sub);
    if (whole) send(conn, { t: "review", sub: subId, seq, ...splitRows(rows), shots: shotMsg });
    else send(conn, { t: "review_delta", sub: subId, seq, rows, shots: shotMsg });
  }

  /** Whether the connection may read the review; when not, the subscription ends with a reload notice. */
  private async reviewStillVisible(conn: Connection, sub: ReviewSub, cache: ReviewBatchCache): Promise<boolean> {
    const key = `${conn.user.id}:${targetKey(sub.target)}`;
    let ok = cache.visible.get(key);
    if (ok === undefined) {
      try {
        await resolveTarget(this.deps.pool, cache.schema, conn.access, sub.target, "read");
        ok = true;
      } catch (e) {
        if (!(e instanceof ReviewError || e instanceof QueryError)) throw e;
        ok = false;
      }
      cache.visible.set(key, ok);
    }
    if (!ok) {
      conn.reviews.delete(sub.sub);
      send(conn, { t: "reload", sub: sub.sub, code: "access", reason: "no access to this review" });
    }
    return ok;
  }

  // --- Processed files -------------------------------------------------------------------------

  /** Files the media worker finished since the last pass (ADR-0061), handled together. */
  private readyFiles = new Set<number>();

  private fileReady(id: number): void {
    if (!Number.isSafeInteger(id) || id <= 0 || this.closed) return;
    const first = !this.readyFiles.size;
    this.readyFiles.add(id);
    if (first) void this.serialize(() => this.filesReady()).catch(() => {});
  }

  /**
   * A file got its previews: the pictures of records that hold it change although no record did. Views with linked
   * columns get the same "columns_stale" notice a change of those records would give.
   */
  private async filesReady(): Promise<void> {
    const files = [...this.readyFiles].map(String);
    this.readyFiles.clear();
    if (files.length) await this.clients.refreshPictures().catch((e: unknown) => console.error("client channel: pictures", e));
    if (!files.length || !this.conns.size) return;
    const schema = await this.deps.schemas.get();
    const holders = new Map<string, Set<number>>();
    for (const type of schema.types.values()) {
      const refs: string[] = [];
      const params: unknown[] = [files];
      for (const f of type.fields.values()) {
        if (f.builtin || !FILE_TYPES.has(f.def.type)) continue;
        if (f.storage.kind === "column") refs.push(`"${f.storage.column}"->>'id'`);
        else if (f.storage.kind === "json") refs.push(`data->$${params.push(f.storage.key)}::text->>'id'`);
      }
      if (!refs.length) continue;
      const r = await this.deps.pool.query(`SELECT id FROM "${type.table}" WHERE deleted_at IS NULL AND (${refs.map((x) => `${x} = ANY($1::text[])`).join(" OR ")})`, params);
      if (r.rows.length) holders.set(type.key, new Set(r.rows.map((x) => Number(x.id))));
    }
    if (!holders.size) return;
    for (const conn of this.conns) {
      for (const sub of conn.subs.values()) {
        if (!sub.columns) continue;
        const types = [...sub.columnTypes].filter((t) => holders.has(t));
        const own = [...(holders.get(sub.type) ?? [])].filter((id) => sub.ids.has(id));
        if (types.length || own.length) this.notifyStale(conn, sub, "columns_stale", types, own);
      }
    }
  }

  // --- Event pump ------------------------------------------------------------------------------

  private schedulePump(): void {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    this.serialize(async () => {
      this.pumping = false;
      await this.pump();
    }).catch(() => {
      this.pumping = false;
    });
  }

  private async pump(): Promise<void> {
    for (;;) {
      const r = await this.deps.pool.query(
        `SELECT seq, entity_type, entity_id, project_id, op, CASE WHEN op = 'schema' THEN changes->'types' END AS types,
           CASE WHEN op = 'update' THEN changes->'project'->0->>'id' END AS old_project_id
         FROM events WHERE seq > $1 ORDER BY seq LIMIT $2`,
        [this.lastSeq, BATCH],
      );
      if (r.rowCount === 0) return;
      await this.processBatch(r.rows as BatchEvent[]);
      if (r.rowCount! < BATCH) return;
    }
  }

  private async processBatch(events: BatchEvent[]): Promise<void> {
    const lastSeq = events[events.length - 1]!.seq;
    await this.announcePipeline(events);
    await this.announceUsers(events);
    const schemaChanged = events.some((e) => e.op === "schema");
    const permVersion = await this.permissionsVersion();
    const permsChanged = permVersion !== this.permVersion;
    if (schemaChanged || permsChanged) {
      this.permVersion = permVersion;
      const schema = schemaChanged ? await this.deps.schemas.reload() : await this.deps.schemas.get();
      // The types the batch's schema events touched (ADR-0060); null when one does not say (written before ADR-0060).
      const touched = schemaChanged ? this.applySchemaEvents(events, schema) : new Set<string>();
      // Without the types, the map is read again from the table, which every schema write keeps.
      if (touched === null) this.typeVersions = await schemaTypeVersions(this.deps.pool);
      // Admin changes (deactivation, admin flag, person link) also bump the permissions version.
      await this.recheckSessions();
      for (const conn of this.conns) {
        conn.access = await this.deps.perms.accessFor(conn.user, localizeSchema(schema, readerLanguage(conn.user.language, conn.acceptLanguage)));
        if (schemaChanged) send(conn, { t: "schema", version: schema.version, ...(touched ? { types: [...touched], typeVersions: this.typeVersions } : {}) });
        // Permissions moved, or a schema change that does not say what it touched: every view may be different, and
        // clients subscribe again. Otherwise only the views that read a touched type.
        const all = permsChanged || touched === null;
        const code = permsChanged ? "access" : "schema";
        const reason = permsChanged ? "permissions changed" : "schema changed";
        for (const sub of [...conn.subs.values()]) {
          if (!all && ![...sub.types].some((t) => touched!.has(t))) continue;
          send(conn, { t: "reload", sub: sub.sub, code, reason });
          conn.subs.delete(sub.sub);
        }
        for (const review of [...conn.reviews.values()]) {
          if (!all && !touched!.has(review.target.type) && ![...review.dependsOn].some((t) => touched!.has(t))) continue;
          send(conn, { t: "reload", sub: review.sub, code, reason });
          conn.reviews.delete(review.sub);
        }
      }
      // Views left live take the batch's record changes below, as usual.
    }

    const schema = await this.deps.schemas.get();
    const byType = new Map<string, Array<{ seq: number; id: number; project: number | null; oldProject: number | null }>>();
    const num = (v: number | string | null | undefined) => (v === null || v === undefined ? null : Number(v));
    for (const e of events)
      byType.set(e.entity_type, [...(byType.get(e.entity_type) ?? []), { seq: e.seq, id: e.entity_id, project: num(e.project_id), oldProject: num(e.old_project_id) }]);
    const records = new Map<string, Map<number, StoredRecord>>();
    for (const [type, list] of byType) {
      const meta = schema.types.get(type);
      if (meta) records.set(type, await this.loadRecords(meta, [...new Set(list.map((x) => x.id))]));
    }

    const reviews: ReviewBatchCache = { lastSeq, schema, written: new Set(), ids: new Map(), visible: new Map(), messages: new Map() };
    // Per note type, the notes mirrored from reviews of the batch's changed records (ADR-0110), read once per batch
    // and only when a subscription needs them.
    const mirroredCache = new Map<string, Promise<Array<{ type: string; seq: number; note: number }>>>();
    const mirroredOf = (noteType: string) => {
      let p = mirroredCache.get(noteType);
      if (!p) mirroredCache.set(noteType, (p = this.mirroredNotes(noteType, byType)));
      return p;
    };
    for (const e of events) if (e.entity_type === REVIEW_EVENT) reviews.written.add(e.entity_id);

    for (const conn of this.conns) {
      // Review deltas first: a client that keeps the batch's seq as its position already holds the review rows.
      await this.reviewBatch(conn, events, reviews);
      const changes: Change[] = [];
      const stale: Array<{ sub: Subscription; kind: "columns_stale" | "aggregates_stale"; types: string[]; ids: number[] }> = [];
      const reorder: Subscription[] = [];
      // Ids of changed records this reader may see, per type, computed once per connection and batch.
      const visible = new Map<string, Promise<Set<number>>>();
      const visibleOf = (t: string): Promise<Set<number>> => {
        let v = visible.get(t);
        if (!v) {
          const changed = [...new Set((byType.get(t) ?? []).map((x) => x.id))];
          // Deleted records too (ADR-0097): a record the reader could see that went to Trash changes what they count.
          v = conn.access.schema.types.has(t) && changed.length ? queryIds(this.deps.pool, schema, { type: t, onlyIds: changed, includeDeleted: true }, conn.access).then((ids) => new Set(ids)) : Promise.resolve(new Set());
          visible.set(t, v);
        }
        return v;
      };
      for (const sub of conn.subs.values()) {
        const own = (byType.get(sub.type) ?? []).filter((x) => x.seq > sub.fromSeq).map((x) => x.id);
        const wasInView = sub.aggregateTypes ? new Set(own.filter((id) => sub.ids.has(id))) : null;
        const linkedChanged = [...sub.dependsOn].some((t) => (byType.get(t) ?? []).some((x) => x.seq > sub.fromSeq));
        // Notes mirrored from reviews of reviewed records that changed (ADR-0110): their visibility may have moved.
        const mirrored = sub.reviewTypes.size && !linkedChanged ? (await mirroredOf(sub.type)).filter((x) => sub.reviewTypes.has(x.type) && x.seq > sub.fromSeq).map((x) => x.note) : [];
        if (linkedChanged) {
          changes.push(...(await this.recomputeView(conn, sub, schema)));
        } else if (own.length || mirrored.length) {
          const ids = [...new Set([...own, ...mirrored])];
          if (sub.viaSql) changes.push(...(await this.refreshMembership(conn, sub, schema, ids)));
          else changes.push(...this.evaluateInMemory(conn, sub, schema, ids, records.get(sub.type) ?? new Map()));
        }
        // Changes of a type the reader may see now: only those can change what they read, and only those may be noticed.
        const seenChange = async (t: string): Promise<boolean> => {
          const changed = (byType.get(t) ?? []).filter((x) => x.seq > sub.fromSeq).map((x) => x.id);
          if (!changed.length) return false;
          const v = await visibleOf(t);
          return changed.some((id) => v.has(id));
        };
        if (sub.columns || sub.queryTypes.size || sub.formulaOwn) {
          const types = [...(sub.columns ? sub.columnTypes : [])].filter((t) => (byType.get(t) ?? []).some((x) => x.seq > sub.fromSeq));
          // Query field values (ADR-0070) are not in deltas: the client re-reads them for its visible rows, after a
          // visible change of what they count, or after an edit of the row itself (its delta carries none).
          for (const t of sub.queryTypes) if (!types.includes(t) && (await seenChange(t))) types.push(t);
          const ownIds = sub.columns || sub.queryTypes.size || sub.formulaOwn ? [...new Set(own)].filter((id) => sub.ids.has(id)) : [];
          if (types.length || ownIds.length) stale.push({ sub, kind: "columns_stale", types, ids: ownIds });
        }
        if (sub.queryViewTypes.size) for (const t of sub.queryViewTypes) if (await seenChange(t)) {
          this.requery(conn, sub);
          break;
        }
        if (sub.sortTypes.size && [...sub.sortTypes].some((t) => (byType.get(t) ?? []).some((x) => x.seq > sub.fromSeq))) reorder.push(sub);
        // Counts are stale only for changes the reader may see: a record visible now, or one of the view's that just
        // left it. A change to a hidden record sends nothing, so notices do not reveal activity on hidden records.
        if (sub.aggregateTypes) {
          let seen = false;
          for (const t of sub.aggregateTypes) {
            const ids = (byType.get(t) ?? [])
              // A record moved out of the project changes its counts too.
              .filter((x) => x.seq > sub.fromSeq && (sub.aggregateProject === null || x.project === null || x.project === sub.aggregateProject || x.oldProject === sub.aggregateProject))
              .map((x) => x.id);
            if (!ids.length) continue;
            const v = await visibleOf(t);
            if (ids.some((id) => v.has(id) || (t === sub.type && wasInView!.has(id)))) {
              seen = true;
              break;
            }
          }
          if (seen) stale.push({ sub, kind: "aggregates_stale", types: [], ids: [] });
        }
        sub.fromSeq = Math.max(sub.fromSeq, lastSeq);
      }
      send(conn, changes.length ? { t: "delta", seq: lastSeq, changes } : { t: "seq", seq: lastSeq });
      // A view sorted through a path, whose hop records changed: its ids again, in the new order.
      for (const sub of reorder) {
        const ids = await queryIds(
          this.deps.pool,
          schema,
          { type: sub.type, ...(sub.filterInput !== undefined ? { filter: sub.filterInput } : {}), ...(sub.sort ? { sort: sub.sort } : {}), ...(sub.timeZone ? { timeZone: sub.timeZone } : {}) },
          conn.access,
        ).catch((e: unknown) => {
          if (e instanceof QueryError) return null;
          throw e;
        });
        if (!ids) {
          send(conn, { t: "reload", sub: sub.sub, code: "access", reason: "the view can no longer be ordered" });
          conn.subs.delete(sub.sub);
          continue;
        }
        sub.ids = new Set(ids);
        send(conn, { t: "view", sub: sub.sub, seq: lastSeq, ids, types: [...sub.types] });
      }
      // After the delta, so a client refreshing columns already holds the new rows.
      for (const m of stale) this.notifyStale(conn, m.sub, m.kind, m.types, m.ids);
    }
    // Client sockets after studio ones; a failure there must not stop the studio's pump.
    await this.clients.batch(events, lastSeq).catch((e: unknown) => console.error("client channel: batch", e));
    this.lastSeq = lastSeq;
  }

  /**
   * Account changes (ADR-0054): sessions are checked again at once (a revoked session, a deactivated account, or a
   * required password change closes the socket), and administrators hear `{ t: "users", ids }` so the users list and
   * an open account page refresh. Other readers hear nothing: accounts are administrators' business.
   */
  private async announceUsers(events: BatchEvent[]): Promise<void> {
    const ids = [...new Set(events.filter((e) => e.entity_type === USER_EVENT).map((e) => Number(e.entity_id)))];
    if (!ids.length || !this.conns.size) return;
    await this.recheckSessions();
    for (const conn of this.conns) if (conn.user.isAdmin) send(conn, { t: "users", ids });
  }

  /**
   * Project configuration saves (ADR-0051): `{ t: "pipeline", project }` (null for the studio) to every connection that
   * may read that configuration, so open screens and Decks read it again. Rare, so one visibility query per reader.
   */
  /**
   * Moves `typeVersions` by the batch's schema events, in journal order, and returns the types they touched; null when
   * an event does not name its types (journaled before ADR-0060). "all" touches every type of the schema.
   */
  private applySchemaEvents(events: BatchEvent[], schema: LoadedSchema): Set<string> | null {
    const touched = new Set<string>();
    let known = true;
    for (const e of events) {
      if (e.op !== "schema") continue;
      const types = e.types === "all" ? [...new Set([...schema.types.keys(), ...Object.keys(this.typeVersions)])] : Array.isArray(e.types) ? e.types : null;
      if (!types) {
        known = false;
        continue;
      }
      const version = Number(e.entity_id);
      this.typeVersions = { ...this.typeVersions };
      for (const t of types) {
        this.typeVersions[t] = version;
        touched.add(t);
      }
    }
    return known ? touched : null;
  }

  private async announcePipeline(events: BatchEvent[]): Promise<void> {
    const projects = [...new Set(events.filter((e) => e.entity_type === PIPELINE_EVENT).map((e) => Number(e.entity_id)))];
    if (!projects.length || !this.conns.size) return;
    const schema = await this.deps.schemas.get();
    for (const conn of this.conns) {
      for (const project of projects) {
        if (project === 0) {
          send(conn, { t: "pipeline", project: null });
          continue;
        }
        let visible = false;
        try {
          visible = (await queryIds(this.deps.pool, schema, { type: PROJECT_TYPE, onlyIds: [project] }, conn.access)).length > 0;
        } catch {
          // The reader cannot see projects at all.
        }
        if (visible) send(conn, { t: "pipeline", project });
      }
    }
  }

  /**
   * Review subscriptions of one connection after a batch. A write to the review, or a change of its record or of a type
   * the reader's row condition goes through, re-checks access; a write then sends the changed rows. Access checks,
   * review ids and messages are computed once per batch and shared by every subscriber.
   */
  private async reviewBatch(conn: Connection, events: BatchEvent[], cache: ReviewBatchCache): Promise<void> {
    for (const sub of [...conn.reviews.values()]) {
      const t = sub.target;
      if (sub.reviewId === null && cache.written.size) {
        const key = targetKey(t);
        if (!cache.ids.has(key)) cache.ids.set(key, await reviewIdOf(this.deps.pool, t));
        sub.reviewId = cache.ids.get(key) ?? null;
      }
      const written = sub.reviewId !== null && cache.written.has(sub.reviewId) && events.some((e) => e.entity_type === REVIEW_EVENT && e.entity_id === sub.reviewId && e.seq > sub.fromSeq);
      const recordTouched = events.some((e) => e.seq > sub.fromSeq && ((e.entity_type === t.type && e.entity_id === t.id) || sub.dependsOn.has(e.entity_type)));
      if ((written || recordTouched) && !(await this.reviewStillVisible(conn, sub, cache))) continue;
      if (written) {
        const key = `${sub.reviewId}:${sub.fromSeq}`;
        let msg = cache.messages.get(key);
        if (!msg) {
          const range = { since: sub.fromSeq, until: cache.lastSeq };
          const rows = await loadRows(this.deps.pool, sub.reviewId!, range);
          msg = { rows, shots: await shotViews(this.deps.files, await loadShots(this.deps.pool, sub.reviewId!, range)) };
          cache.messages.set(key, msg);
        }
        if (msg.rows.length || Object.keys(msg.shots).length) send(conn, { t: "review_delta", sub: sub.sub, seq: cache.lastSeq, rows: msg.rows, shots: msg.shots });
      }
      sub.fromSeq = Math.max(sub.fromSeq, cache.lastSeq);
    }
  }

  /** Membership decided with the shared evaluator: the same result the SQL compiler gives (shared cases). */
  private evaluateInMemory(conn: Connection, sub: Subscription, schema: LoadedSchema, ids: number[], records: Map<number, StoredRecord>): Change[] {
    const view = conn.access.schema.types.get(sub.type);
    const rows = conn.access.rows(sub.type, "view");
    const changes: Change[] = [];
    const noLookup = () => undefined;
    for (const id of ids) {
      const r = records.get(id);
      // The row condition reads stored fields; the user's filter reads what this reader sees, row-local formula values
      // included (null when the reader may not see a field one reads, as in SQL).
      const visible = r && !r.deleted && view ? recordForReader(schema, conn.access, r) : null;
      const matches =
        !!visible &&
        rows !== "deny" &&
        (!rows || evaluateFilter(rows, { type: r!.type, id: r!.id, fields: r!.fields }, noLookup)) &&
        (!sub.filter || evaluateFilter(sub.filter, { type: visible.type, id: visible.id, fields: visible.fields }, noLookup));
      if (matches) {
        sub.ids.add(id);
        changes.push({ sub: sub.sub, op: "upsert", id, record: visible });
      } else if (sub.ids.delete(id)) {
        changes.push({ sub: sub.sub, op: "remove", id });
      }
    }
    return changes;
  }

  /** Notes of a type mirrored from reviews of the given changed records, with the seq of the record's change. */
  private async mirroredNotes(noteType: string, byType: Map<string, Array<{ seq: number; id: number }>>): Promise<Array<{ type: string; seq: number; note: number }>> {
    const types: string[] = [];
    const ids: number[] = [];
    const seqs: number[] = [];
    for (const [t, list] of byType) {
      if (t.startsWith("_")) continue;
      for (const x of list) {
        types.push(t);
        ids.push(x.id);
        seqs.push(x.seq);
      }
    }
    if (!ids.length) return [];
    const r = await this.deps.pool.query(
      `SELECT c.type, max(c.seq) AS seq, l.note_id FROM unnest($2::text[], $3::bigint[], $4::bigint[]) AS c(type, id, seq)
       JOIN reviews v ON v.record_type = c.type AND v.record_id = c.id
       JOIN review_note_links l ON l.review_id = v.id AND l.note_type = $1
       GROUP BY c.type, l.note_id`,
      [noteType, types, ids, seqs],
    );
    return r.rows.map((x) => ({ type: x.type as string, seq: Number(x.seq), note: Number(x.note_id) }));
  }

  /** Membership of some records decided in SQL (filters through links). */
  private async refreshMembership(conn: Connection, sub: Subscription, schema: LoadedSchema, ids: number[]): Promise<Change[]> {
    if (ids.length === 0) return [];
    const matched = new Set(
      await queryIds(this.deps.pool, schema, { type: sub.type, ...(sub.filterInput !== undefined ? { filter: sub.filterInput } : {}), onlyIds: ids }, conn.access),
    );
    const view = conn.access.schema.types.get(sub.type)!;
    const records = matched.size ? await this.loadRecords(schema.types.get(sub.type)!, [...matched]) : new Map<number, StoredRecord>();
    const changes: Change[] = [];
    for (const id of ids) {
      if (matched.has(id)) {
        sub.ids.add(id);
        changes.push({ sub: sub.sub, op: "upsert", id, record: recordForReader(schema, conn.access, records.get(id)!) });
      } else if (sub.ids.delete(id)) {
        changes.push({ sub: sub.sub, op: "remove", id });
      }
    }
    return changes;
  }

  /** A linked record changed: re-run the view and send the difference. */
  private async recomputeView(conn: Connection, sub: Subscription, schema: LoadedSchema): Promise<Change[]> {
    const fresh = new Set(
      await queryIds(this.deps.pool, schema, { type: sub.type, ...(sub.filterInput !== undefined ? { filter: sub.filterInput } : {}) }, conn.access),
    );
    const added = [...fresh].filter((id) => !sub.ids.has(id));
    const removed = [...sub.ids].filter((id) => !fresh.has(id));
    const view = conn.access.schema.types.get(sub.type)!;
    const records = added.length ? await this.loadRecords(schema.types.get(sub.type)!, added) : new Map<number, StoredRecord>();
    sub.ids = fresh;
    return [
      ...added.map((id): Change => ({ sub: sub.sub, op: "upsert", id, record: recordForReader(schema, conn.access, records.get(id)!) })),
      ...removed.map((id): Change => ({ sub: sub.sub, op: "remove", id })),
    ];
  }

  /**
   * Sends a stale notice at most once per interval per subscription (ADR-0048): the first at once, later ones merged
   * (types and ids united) and sent when the interval ends, so a burst of edits makes one refresh, not one per event.
   */
  /**
   * Sends a view filtered or sorted by a query field again (ADR-0070), at most once per interval: its ids in the new
   * order, as for a path sort. Clients take a repeated "view" as the new list and fetch the records they lack.
   */
  private requery(conn: Connection, sub: Subscription): void {
    const interval = this.deps.staleIntervalMs ?? 1000;
    const state = sub.requery;
    if (state.timer) return;
    const run = () => {
      state.timer = null;
      state.last = Date.now();
      void this.serialize(async () => {
        if (conn.subs.get(sub.sub) !== sub || !this.conns.has(conn)) return;
        const schema = await this.deps.schemas.get();
        const ids = await queryIds(
          this.deps.pool,
          schema,
          { type: sub.type, ...(sub.filterInput !== undefined ? { filter: sub.filterInput } : {}), ...(sub.sort ? { sort: sub.sort } : {}), ...(sub.timeZone ? { timeZone: sub.timeZone } : {}) },
          conn.access,
        ).catch((e: unknown) => {
          if (e instanceof QueryError) return null;
          throw e;
        });
        if (!ids) {
          send(conn, { t: "reload", sub: sub.sub, code: "access", reason: "the view can no longer be ordered" });
          conn.subs.delete(sub.sub);
          return;
        }
        sub.ids = new Set(ids);
        send(conn, { t: "view", sub: sub.sub, seq: this.lastSeq, ids, types: [...sub.types] });
      }).catch(() => {});
    };
    const wait = state.last + interval - Date.now();
    if (wait <= 0) run();
    else {
      state.timer = setTimeout(run, wait);
      state.timer.unref?.();
    }
  }

  private notifyStale(conn: Connection, sub: Subscription, kind: "columns_stale" | "aggregates_stale", types: string[], ids: number[]): void {
    const interval = this.deps.staleIntervalMs ?? 1000;
    let st = sub.throttle.get(kind);
    if (!st) {
      st = { last: 0, types: new Set(), ids: new Set(), due: false, timer: null };
      sub.throttle.set(kind, st);
    }
    for (const t of types) st.types.add(t);
    for (const id of ids) st.ids.add(id);
    st.due = true;
    const state = st;
    const flush = () => {
      state.timer = null;
      // The view may have ended or been replaced, or the socket closed, while the notice waited.
      if (!state.due || conn.subs.get(sub.sub) !== sub || !this.conns.has(conn)) return;
      const t = [...state.types];
      const i = [...state.ids].filter((id) => sub.ids.has(id));
      state.types.clear();
      state.ids.clear();
      state.due = false;
      // Only a notice that goes out starts a new interval.
      if (kind === "aggregates_stale") send(conn, { t: kind, sub: sub.sub });
      else if (t.length || i.length) send(conn, { t: kind, sub: sub.sub, ...(t.length ? { types: t } : {}), ...(i.length ? { ids: i } : {}) });
      else return;
      state.last = Date.now();
    };
    if (state.timer) return;
    const wait = state.last + interval - Date.now();
    if (wait <= 0) flush();
    else {
      state.timer = setTimeout(flush, wait);
      state.timer.unref?.();
    }
  }

  /** Sends the new unread notification count to the connections of these users (ADR-0023). */
  private async pushUnread(payload: string): Promise<void> {
    let users: Set<number> | null = null;
    try {
      if (payload !== "*") users = new Set(JSON.parse(payload) as number[]);
    } catch {
      return;
    }
    const counts = new Map<number, number>();
    for (const conn of this.conns) {
      if (users && !users.has(conn.user.id)) continue;
      if (!counts.has(conn.user.id)) counts.set(conn.user.id, await unreadCount(this.deps.pool, conn.user.id));
      send(conn, { t: "notifications", unread: counts.get(conn.user.id) });
    }
  }

  /**
   * A favourite or recent record changed (ADR-0090): the person's own sockets hear it, each after reading the record
   * with its own access, so a record hidden from that socket since is not sent (rule 3).
   */
  private async pushMark(payload: string | undefined): Promise<void> {
    const n = parseNotice(payload);
    if (!n) return;
    for (const conn of this.conns) {
      if (conn.user.id !== n.user) continue;
      if (n.op === "remove") {
        send(conn, { t: "personal", kind: n.kind, op: "remove", type: n.type, id: n.id });
        continue;
      }
      const [item] = await visibleMarks(this.deps.pool, conn.access, [{ type: n.type, id: n.id, at: n.at ?? new Date().toISOString() }]);
      if (item && this.conns.has(conn)) send(conn, { t: "personal", kind: n.kind, op: "upsert", item });
    }
  }

  /**
   * Closes sockets whose session ended and refreshes the user record of the others. A socket whose account language
   * changed reads the schema in the new language from now on and hears `{ t: "language" }` (ADR-0120).
   */
  private async recheckSessions(): Promise<void> {
    for (const conn of [...this.conns]) {
      const a = await this.deps.auth.authenticate(conn.token);
      if (!a || a.passwordChangeRequired || a.twoFactorSetupRequired) {
        conn.ws.close(CLOSE_SESSION_ENDED, "session ended");
        this.conns.delete(conn);
      } else {
        const was = conn.user.language;
        conn.user = a.user;
        if (was === a.user.language) continue;
        try {
          conn.access = await this.deps.perms.accessFor(conn.user, localizeSchema(await this.deps.schemas.get(), readerLanguage(conn.user.language, conn.acceptLanguage)));
          if (this.conns.has(conn)) send(conn, { t: "language", language: a.user.language });
        } catch (e) {
          // Keep the old names for this socket; the session checks of the other sockets must still run.
          console.error("realtime: language refresh", e);
        }
      }
    }
  }

  // --- Helpers ---------------------------------------------------------------------------------

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private async loadRecords(type: EntityTypeMeta, ids: number[]): Promise<Map<number, StoredRecord>> {
    const r = await this.deps.pool.query(`SELECT ${selectColumns(type)} FROM "${type.table}" WHERE id = ANY($1::bigint[])`, [ids]);
    // Row-local formula values (ADR-0093) are stamped once per batch and shared by every subscriber.
    return new Map(r.rows.map((row) => [row.id as number, withFormulaValues(type, rowToRecord(type, row))]));
  }

  private async changedIds(type: string, afterSeq: number, toSeq: number): Promise<number[]> {
    const r = await this.deps.pool.query(
      "SELECT DISTINCT entity_id FROM events WHERE entity_type = $1 AND seq > $2 AND seq <= $3",
      [type, afterSeq, toSeq],
    );
    return r.rows.map((x) => x.entity_id as number);
  }

  private async counter(): Promise<number> {
    return Number((await this.deps.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);
  }

  private async permissionsVersion(): Promise<number> {
    return Number((await this.deps.pool.query("SELECT version FROM permissions_version")).rows[0].version);
  }
}

function send(conn: Connection, msg: unknown): void {
  if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg));
}

function collectPathTypes(f: ResolvedFilter, out: Set<string>): void {
  if (f.kind === "condition") for (const s of f.steps) out.add(s.to);
  else if (f.kind === "not") collectPathTypes(f.child, out);
  else if (f.kind === "related") {
    out.add(f.type);
    collectPathTypes(f.where, out);
  } else if (f.kind === "reviewSource") {
    // ADR-0110: types the reviewed records' conditions go through. The reviewed types themselves are watched apart
    // (reviewSourceTypes): a change there re-checks only the notes mirrored from that record's reviews.
    for (const e of f.visible) if (e.where) collectPathTypes(e.where, out);
  } else for (const c of f.children) collectPathTypes(c, out);
}

/** Whether a row condition holds a review source node (ADR-0110), which only SQL can evaluate. */
function hasReviewSource(f: ResolvedFilter): boolean {
  if (f.kind === "reviewSource") return true;
  if (f.kind === "and" || f.kind === "or") return f.children.some(hasReviewSource);
  if (f.kind === "not") return hasReviewSource(f.child);
  return false;
}

/** The reviewed types whose own fields a review source node's conditions read (ADR-0110). */
function reviewSourceTypes(f: ResolvedFilter): Set<string> {
  const out = new Set<string>();
  const walk = (x: ResolvedFilter): void => {
    if (x.kind === "reviewSource") {
      for (const e of x.visible) if (e.where) out.add(e.type);
    } else if (x.kind === "and" || x.kind === "or") x.children.forEach(walk);
    else if (x.kind === "not") walk(x.child);
  };
  walk(f);
  return out;
}
