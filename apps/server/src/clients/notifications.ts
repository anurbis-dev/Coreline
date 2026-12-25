// Client notifications (ADR-0100): "versions added to a list you see" and "the studio replied to you", stored per client
// account by a journal follower and read back through the client's current scope and access. Nothing here depends on
// how a share is stored: who may see what is always `loadClientScope`'s answer, and a reply is checked with the code
// behind the client's own feedback GET.

import pg from "pg";
import type { EntityRef } from "@coreline/shared";
import type { SchemaCache } from "../api/schema-cache.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { loadSettings } from "../settings.ts";
import { resolveSharing, type ResolvedSharing } from "./config.ts";
import { loadClientScope, type ClientScope } from "./access.ts";
import { CLIENT_NOTE_EVENT, FeedbackService } from "./feedback.ts";
import type { ClientContext, ClientViews } from "./views.ts";

/** The NOTIFY channel that tells the client channel whose unread count moved (payload: user ids, comma-separated). */
export const CLIENT_NOTIFY_CHANNEL = "client_notifications";
/** Notices listed per read. */
export const MAX_NOTICES = 50;
const CURSOR_BATCH = 500;
const POLL_MS = 30_000;

export type NoticeKind = "items_added" | "studio_reply";

interface NoticeRow {
  id: number;
  kind: NoticeKind;
  targetType: string;
  targetId: number;
  containerType: string;
  containerId: number;
  ids: number[];
  updatedAt: string;
  readAt: string | null;
}

interface NewNotice {
  user: number;
  kind: NoticeKind;
  target: EntityRef;
  container: EntityRef;
  ids: number[];
}

/** Ids of one item type in a list field value. */
function refIds(value: unknown, type: string): number[] {
  return Array.isArray(value) ? value.filter((x) => x && x.type === type && Number.isSafeInteger(Number(x.id))).map((x) => Number(x.id)) : [];
}

/** Writes notices from the journal, from its own cursor; safe to run in every server process. */
export class ClientNotifier {
  private readonly pool: pg.Pool;
  private readonly schemas: SchemaCache;
  private readonly databaseUrl: string | undefined;
  private readonly feedback: FeedbackService;
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> = Promise.resolve();
  private busy = false;
  private again = false;
  private closed = false;

  constructor(deps: { pool: pg.Pool; schemas: SchemaCache; databaseUrl?: string }) {
    this.pool = deps.pool;
    this.schemas = deps.schemas;
    this.databaseUrl = deps.databaseUrl;
    this.feedback = new FeedbackService(deps.pool);
  }

  async start(): Promise<void> {
    if (this.databaseUrl) {
      this.listener = new pg.Client({ connectionString: this.databaseUrl });
      await this.listener.connect();
      this.listener.on("notification", () => this.schedule());
      this.listener.on("error", () => {
        // Connection lost: the timer keeps notices flowing until the process restarts.
      });
      await this.listener.query("LISTEN events");
    }
    this.timer = setInterval(() => this.schedule(), POLL_MS);
    this.timer.unref();
    this.schedule();
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    await this.running.catch(() => {});
    await this.listener?.end().catch(() => {});
  }

  private schedule(): void {
    if (this.closed) return;
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    this.running = (async () => {
      do {
        this.again = false;
        await this.runOnce().catch((e: unknown) => console.error("client notifications failed", e));
      } while (this.again && !this.closed);
      this.busy = false;
    })();
  }

  /** Processes the journal after the cursor; returns the notices written. */
  async runOnce(): Promise<number> {
    let total = 0;
    for (let round = 0; round < 50; round++) {
      const r = await this.batch();
      total += r.written;
      if (!r.more) break;
    }
    return total;
  }

  private async batch(): Promise<{ written: number; more: boolean }> {
    const c = await this.pool.connect();
    let users: number[] = [];
    try {
      await c.query("BEGIN");
      const cur = await c.query("SELECT seq FROM client_notify_cursor FOR UPDATE SKIP LOCKED");
      if (!cur.rowCount) {
        await c.query("ROLLBACK");
        return { written: 0, more: false };
      }
      const from = Number(cur.rows[0].seq);
      const upto = Number((await c.query("SELECT seq FROM journal_counter")).rows[0].seq);
      if (upto <= from) {
        await c.query("ROLLBACK");
        return { written: 0, more: false };
      }
      const schema = await this.schemas.get();
      const sharing = resolveSharing(schema, (await loadSettings(c))["client.sharing"]);
      const types = [CLIENT_NOTE_EVENT, ...sharing.containers.keys()];
      const r = await c.query(
        `SELECT seq, entity_type, entity_id, project_id, op, changes FROM events WHERE seq > $1 AND seq <= $2 AND entity_type = ANY($3) ORDER BY seq LIMIT ${CURSOR_BATCH}`,
        [from, upto, types],
      );
      const more = r.rowCount === CURSOR_BATCH;
      const next = more ? Number(r.rows[r.rows.length - 1].seq) : upto;
      const notices = await this.notices(c, schema, sharing, r.rows);
      for (const n of notices) await upsert(c, n);
      users = [...new Set(notices.map((n) => n.user))];
      await c.query("UPDATE client_notify_cursor SET seq = $1", [next]);
      await c.query("COMMIT");
      if (users.length) await notifyUsers(this.pool, users);
      return { written: notices.length, more: more || next < upto };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** The notices a batch of events makes, each checked against its reader's scope now. */
  private async notices(c: pg.ClientBase, schema: LoadedSchema, sharing: ResolvedSharing, rows: Array<Record<string, any>>): Promise<NewNotice[]> {
    const out: NewNotice[] = [];
    const scopes = new Map<number, ClientScope>();
    const scopeOf = async (user: number) => {
      let s = scopes.get(user);
      if (!s) scopes.set(user, (s = await loadClientScope(c, schema, sharing, user)));
      return s;
    };
    for (const e of rows) {
      // One event that cannot be read (a broken record, a setting that no longer resolves) is logged and skipped, so
      // the cursor moves and later events still notify; its savepoint keeps the transaction usable.
      await c.query("SAVEPOINT client_notice");
      try {
        out.push(...(await this.noticesOf(c, schema, sharing, e, scopeOf)));
        await c.query("RELEASE SAVEPOINT client_notice");
      } catch (err) {
        if (fatal(err)) throw err;
        await c.query("ROLLBACK TO SAVEPOINT client_notice");
        console.error(`client notifications: event ${e.seq} skipped`, err);
      }
    }
    return out;
  }

  /** The notices one event makes. */
  private async noticesOf(c: pg.ClientBase, schema: LoadedSchema, sharing: ResolvedSharing, e: Record<string, any>, scopeOf: (user: number) => Promise<ClientScope>): Promise<NewNotice[]> {
    const out: NewNotice[] = [];
    {
      const project = e.project_id === null ? null : Number(e.project_id);
      const spec = sharing.containers.get(e.entity_type);
      if (spec && e.op === "update" && Array.isArray(e.changes?.[spec.items]) && project !== null) {
        const [before, after] = e.changes[spec.items] as [unknown, unknown];
        const had = new Set(refIds(before, spec.itemType));
        const added = [...new Set(refIds(after, spec.itemType).filter((id) => !had.has(id)))];
        if (!added.length) return out;
        const id = Number(e.entity_id);
        for (const user of await clientsOf(c, project, null)) {
          const held = (await scopeOf(user)).containers.find((x) => x.type === e.entity_type && x.id === id);
          const seen = held ? added.filter((i) => held.items.includes(i)) : [];
          if (seen.length) out.push({ user, kind: "items_added", target: { type: e.entity_type, id }, container: { type: e.entity_type, id }, ids: seen });
        }
      } else if (e.entity_type === CLIENT_NOTE_EVENT && e.op === "create" && project !== null) {
        const thread = (e.changes?.thread as unknown[] | undefined)?.[1] as { note?: EntityRef; item?: EntityRef; group?: number | null; author?: number } | undefined;
        if (!thread?.note || !thread.item || !thread.author) return out;
        const author = await c.query("SELECT kind FROM users WHERE id = $1", [thread.author]);
        if (author.rows[0]?.kind !== "studio") return out;
        const item = { type: thread.item.type, id: Number(thread.item.id) };
        for (const user of await clientsOf(c, project, thread.group ?? null)) {
          const scope = await scopeOf(user);
          const note = Number(thread.note.id);
          if (!(await this.feedback.clientVisibleNotes(schema, sharing, scope, [{ item, note }], c)).has(note)) continue;
          const holder = scope.containers.find((x) => sharing.containers.get(x.type)?.itemType === item.type && x.items.includes(item.id));
          if (holder) out.push({ user, kind: "studio_reply", target: item, container: { type: holder.type, id: holder.id }, ids: [Number(thread.note.id)] });
        }
      }
    }
    return out;
  }
}

/**
 * Whether an error stops the batch (tried again later) rather than skipping its event: every database error does, as
 * it may pass (a lock, a migration, a stale schema), except bad data in the event itself (SQLSTATE class 22). Errors
 * of our own reading code (no SQLSTATE) are about the event and skip it.
 */
function fatal(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  // A SQLSTATE is five digits and capitals; Node's network codes (ECONNRESET…) are fatal too; anything else is ours.
  const database = typeof code === "string" && (/^[0-9A-Z]{5}$/.test(code) || /^E[A-Z]+$/.test(code));
  if (!database) return /Connection terminated|not queryable/i.test(err instanceof Error ? err.message : "");
  return !String(code).startsWith("22");
}

/** Active client accounts in the client groups of a project, or of one group. */
async function clientsOf(c: pg.ClientBase, project: number, group: number | null): Promise<number[]> {
  const r = await c.query(
    `SELECT DISTINCT m.user_id FROM client_group_members m JOIN client_groups g ON g.id = m.group_id JOIN users u ON u.id = m.user_id
     WHERE g.project_id = $1 AND ($2::bigint IS NULL OR g.id = $2) AND u.kind = 'client' AND u.active ORDER BY m.user_id`,
    [project, group],
  );
  return r.rows.map((x) => Number(x.user_id));
}

/** Merges a notice into the reader's open one for the same target, or starts one. */
async function upsert(c: pg.ClientBase, n: NewNotice): Promise<void> {
  await c.query(
    `INSERT INTO client_notifications (user_id, kind, target_type, target_id, container_type, container_id, ids) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id, kind, target_type, target_id) WHERE read_at IS NULL DO UPDATE SET
       ids = ARRAY(SELECT DISTINCT x FROM unnest(client_notifications.ids || EXCLUDED.ids) x ORDER BY x),
       container_type = EXCLUDED.container_type, container_id = EXCLUDED.container_id, updated_at = now()`,
    [n.user, n.kind, n.target.type, n.target.id, n.container.type, n.container.id, n.ids],
  );
}

/** Tells the client channel (in every server process) that these readers' notices changed. */
export async function notifyUsers(db: pg.Pool | pg.ClientBase, users: number[]): Promise<void> {
  if (users.length) await db.query("SELECT pg_notify($1, $2)", [CLIENT_NOTIFY_CHANNEL, users.join(",")]);
}

async function readRows(db: pg.Pool, user: number, unreadOnly: boolean): Promise<NoticeRow[]> {
  const r = await db.query(
    `SELECT id, kind, target_type, target_id, container_type, container_id, ids, updated_at, read_at FROM client_notifications
     WHERE user_id = $1 ${unreadOnly ? "AND read_at IS NULL" : ""} ORDER BY updated_at DESC, id DESC LIMIT $2`,
    [user, unreadOnly ? 1000 : MAX_NOTICES],
  );
  return r.rows.map((x) => ({
    id: Number(x.id),
    kind: x.kind as NoticeKind,
    targetType: x.target_type,
    targetId: Number(x.target_id),
    containerType: x.container_type,
    containerId: Number(x.container_id),
    ids: (x.ids as Array<string | number>).map(Number),
    updatedAt: new Date(x.updated_at).toISOString(),
    readAt: x.read_at ? new Date(x.read_at).toISOString() : null,
  }));
}

/**
 * Stored notices as the reader may see them now: the container still shared, the items still in the list, the reply
 * still one the reader's thread shows. Missing from the map when nothing of a notice is visible any more. A few
 * queries whatever the number of notices (the badge is counted often).
 */
async function visible(feedback: FeedbackService, ctx: ClientContext, rows: NoticeRow[]): Promise<Map<number, { container: EntityRef; ids: number[] }>> {
  const out = new Map<number, { container: EntityRef; ids: number[] }>();
  const replies: Array<{ row: NoticeRow; holder: EntityRef }> = [];
  for (const n of rows) {
    if (n.kind === "items_added") {
      const c = ctx.scope.containers.find((x) => x.type === n.containerType && x.id === n.containerId);
      const ids = c ? n.ids.filter((i) => c.items.includes(i)) : [];
      if (ids.length) out.set(n.id, { container: { type: n.containerType, id: n.containerId }, ids });
      continue;
    }
    const holders = ctx.scope.containers.filter((x) => ctx.sharing.containers.get(x.type)?.itemType === n.targetType && x.items.includes(n.targetId));
    if (!holders.length) continue;
    const holder = holders.find((x) => x.type === n.containerType && x.id === n.containerId) ?? holders[0]!;
    replies.push({ row: n, holder: { type: holder.type, id: holder.id } });
  }
  if (replies.length) {
    const notes = replies.flatMap(({ row }) => row.ids.map((note) => ({ item: { type: row.targetType, id: row.targetId }, note })));
    const shown = await feedback.clientVisibleNotes(ctx.schema, ctx.sharing, ctx.scope, notes);
    for (const { row, holder } of replies) {
      const ids = row.ids.filter((i) => shown.has(i));
      if (ids.length) out.set(row.id, { container: holder, ids });
    }
  }
  return out;
}

/** How many unread notices the reader may see now (the header badge). */
export async function unreadNotices(pool: pg.Pool, feedback: FeedbackService, ctx: ClientContext): Promise<number> {
  return (await visible(feedback, ctx, await readRows(pool, ctx.access.user.id, true))).size;
}

/**
 * The reader's latest notices, newest first, each as visible now, with the names it shows (GET
 * /api/client/notifications). `unread` counts every unread notice, also those older than the latest 50, so the badge
 * and "Mark all as read" agree with the header.
 */
export async function listNotices(pool: pg.Pool, feedback: FeedbackService, views: ClientViews, ctx: ClientContext) {
  const unreadRows = await readRows(pool, ctx.access.user.id, true);
  const latest = await readRows(pool, ctx.access.user.id, false);
  const all = new Map<number, NoticeRow>();
  for (const r of [...unreadRows, ...latest]) all.set(r.id, r);
  const seen = await visible(feedback, ctx, [...all.values()]);
  const unread = unreadRows.filter((r) => seen.has(r.id)).length;
  const shown: Array<{ row: NoticeRow; container: EntityRef; ids: number[] }> = [];
  for (const row of latest) {
    const v = seen.get(row.id);
    if (v) shown.push({ row, ...v });
  }
  const want = new Map<string, Set<number>>();
  const add = (t: string, id: number) => want.set(t, (want.get(t) ?? new Set()).add(id));
  for (const s of shown) {
    add(s.container.type, s.container.id);
    if (s.row.kind === "studio_reply") add(s.row.targetType, s.row.targetId);
  }
  const records = new Map<string, Map<number, Record<string, unknown>>>();
  for (const [t, ids] of want) records.set(t, await views.read(ctx, t, [...ids]));
  const itemTypes = [...new Set([...ctx.sharing.containers.values()].map((c) => c.itemType))];
  return {
    unread,
    types: views.describeTypes(ctx, [...new Set([...want.keys(), ...itemTypes])]),
    notifications: shown.map((s) => ({
      id: s.row.id,
      kind: s.row.kind,
      count: s.ids.length,
      at: s.row.updatedAt,
      read: s.row.readAt !== null,
      container: { ...s.container, fields: records.get(s.container.type)?.get(s.container.id) ?? null },
      itemType: ctx.sharing.containers.get(s.container.type)?.itemType ?? null,
      item: s.row.kind === "studio_reply" ? { type: s.row.targetType, id: s.row.targetId, fields: records.get(s.row.targetType)?.get(s.row.targetId) ?? null } : null,
    })),
  };
}

/** Marks the reader's notices read: the given ones, or all. Returns whether anything changed. */
export async function markNoticesRead(pool: pg.Pool, user: number, ids: number[] | "all"): Promise<boolean> {
  const r =
    ids === "all"
      ? await pool.query("UPDATE client_notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL", [user])
      : await pool.query("UPDATE client_notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND id = ANY($2::bigint[])", [user, ids]);
  if (r.rowCount) await notifyUsers(pool, [user]);
  return (r.rowCount ?? 0) > 0;
}

/** Read notices older than this are deleted (the list shows the latest 50 anyway). */
const KEEP_READ_DAYS = 90;

export async function pruneNotices(pool: pg.Pool): Promise<void> {
  await pool.query(`DELETE FROM client_notifications WHERE read_at < now() - interval '${KEEP_READ_DAYS} days'`);
}
