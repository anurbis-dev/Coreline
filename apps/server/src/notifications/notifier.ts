// The notifier (ADR-0023) follows the journal and writes notifications from the studio rules and personal follows.
// Its cursor row is locked while a batch is processed, so several server processes never notify twice; a process
// that finds the row locked leaves the work to the one holding it.

import pg from "pg";
import type { PermissionService, Access } from "../auth/permissions.ts";
import { rowToUser, USER_COLUMNS } from "../auth/auth.ts";
import type { SchemaCache } from "../api/schema-cache.ts";
import { queryRecords } from "../data/query.ts";
import { rowToRecord, selectColumns } from "../data/records.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { announce, FOLLOW_REASON, inboxCategory, listRules, type NotificationRule } from "./notifications.ts";

const BATCH = 1000;
const POLL_MS = 30_000;
/** `@login` in text; a trailing dot or dash belongs to the sentence, not the login. */
const MENTION = /(?:^|[^\w@.])@([a-z0-9][a-z0-9._-]{0,63})/gi;

interface JournalEvent {
  seq: number;
  actorId: number | null;
  type: string;
  id: number;
  op: string;
  projectId: number | null;
  changes: Record<string, [unknown, unknown] | unknown>;
}

interface Candidate {
  userId: number;
  event: JournalEvent;
  reasons: Set<string>;
  /** Fields the recipient must be able to see for this notification (empty: the record is enough). */
  fields: Set<string>;
}

type Ref = { type: string; id: number };

export interface NotifierDeps {
  pool: pg.Pool;
  schemas: SchemaCache;
  perms: PermissionService;
  /** Set to listen for journal events; without it the notifier only runs when asked (tests) or on its timer. */
  databaseUrl?: string;
}

export class Notifier {
  private readonly deps: NotifierDeps;
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> = Promise.resolve();
  private again = false;
  private busy = false;
  private closed = false;

  constructor(deps: NotifierDeps) {
    this.deps = deps;
  }

  async start(): Promise<void> {
    if (this.deps.databaseUrl) {
      this.listener = new pg.Client({ connectionString: this.deps.databaseUrl });
      await this.listener.connect();
      this.listener.on("notification", () => this.schedule());
      this.listener.on("error", () => {
        // Connection lost: the timer keeps notifications flowing until the process restarts.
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
        await this.runOnce().catch((e: unknown) => console.error("notifier failed", e));
      } while (this.again && !this.closed);
      this.busy = false;
    })();
  }

  /** Processes every journal event after the cursor; returns the number of notifications written. */
  async runOnce(): Promise<number> {
    let total = 0;
    for (;;) {
      const r = await this.batch();
      total += r.written;
      if (!r.more) return total;
    }
  }

  private async batch(): Promise<{ written: number; more: boolean }> {
    const c = await this.deps.pool.connect();
    try {
      await c.query("BEGIN");
      const cur = await c.query("SELECT seq FROM notifier_cursor FOR UPDATE SKIP LOCKED");
      if (!cur.rowCount) {
        await c.query("ROLLBACK");
        return { written: 0, more: false };
      }
      const from = Number(cur.rows[0].seq);
      // The committed counter: every event up to it is committed (ADR-0007).
      const upto = Number((await c.query("SELECT seq FROM journal_counter")).rows[0].seq);
      const r = await c.query(
        `SELECT seq, actor_id, entity_type, entity_id, op, project_id, changes FROM events
         WHERE seq > $1 AND seq <= $2 AND entity_type NOT LIKE '\\_%' AND op <> 'schema' ORDER BY seq LIMIT ${BATCH}`,
        [from, upto],
      );
      const events: JournalEvent[] = r.rows.map((x) => ({
        seq: Number(x.seq),
        actorId: x.actor_id === null ? null : Number(x.actor_id),
        type: x.entity_type,
        id: Number(x.entity_id),
        op: x.op,
        projectId: x.project_id === null ? null : Number(x.project_id),
        changes: x.changes,
      }));
      const more = r.rowCount === BATCH;
      const next = more ? events[events.length - 1]!.seq : upto;
      const rows = events.length ? await this.notificationsFor(c, events) : [];
      if (rows.length) {
        await c.query(
          `INSERT INTO notifications (user_id, seq, reasons, categories, entity_type, entity_id, project_id)
           SELECT x.user_id, x.seq, x.reasons, x.categories, x.entity_type, x.entity_id, x.project_id
           FROM jsonb_to_recordset($1::jsonb) AS x(user_id bigint, seq bigint, reasons text[], categories text[], entity_type text, entity_id bigint, project_id bigint)
           ON CONFLICT (user_id, seq) DO NOTHING`,
          [JSON.stringify(rows)],
        );
        await announce(c, [...new Set(rows.map((x) => x.user_id))]);
      }
      if (next !== from) await c.query("UPDATE notifier_cursor SET seq = $1", [next]);
      await c.query("COMMIT");
      return { written: rows.length, more };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  private async notificationsFor(c: pg.ClientBase, events: JournalEvent[]) {
    const schema = await this.deps.schemas.get();
    const rules = (await listRules(c, true)).filter((r) => schema.types.get(r.entityType)?.fields.has(r.field));
    const candidates = new Map<string, Candidate>();
    const add = (userId: number, event: JournalEvent, reason: string, field?: string) => {
      if (userId === event.actorId) return; // nobody is told about their own change
      const key = `${userId}:${event.seq}`;
      let cand = candidates.get(key);
      if (!cand) candidates.set(key, (cand = { userId, event, reasons: new Set(), fields: new Set() }));
      cand.reasons.add(reason);
      if (field) cand.fields.add(field);
    };

    // People (person records) linked to users, and @logins, resolved once for the batch.
    const linkWork: Array<{ event: JournalEvent; rule: NotificationRule; refs: Ref[]; field: string }> = [];
    const mentionWork: Array<{ event: JournalEvent; rule: NotificationRule; logins: string[] }> = [];
    const watchWork: Array<{ event: JournalEvent; rule: NotificationRule }> = [];
    for (const event of events) {
      if (event.op !== "create" && event.op !== "update") continue;
      for (const rule of rules) {
        if (rule.entityType !== event.type || !(rule.field in event.changes)) continue;
        const [before, after] = event.changes[rule.field] as [unknown, unknown];
        if (rule.kind === "link_added") {
          const old = new Set(refs(before).map(refKey));
          const added = refs(after).filter((x) => !old.has(refKey(x)));
          if (added.length) linkWork.push({ event, rule, refs: added, field: rule.field });
        } else if (rule.kind === "mention") {
          const old = new Set(mentions(before));
          const added = mentions(after).filter((x) => !old.has(x));
          if (added.length) mentionWork.push({ event, rule, logins: added });
        } else if (event.op === "update" && (!rule.values || rule.values.some((v) => JSON.stringify(v) === JSON.stringify(after)))) {
          watchWork.push({ event, rule });
        }
      }
    }

    // watch_field: the people currently in the record's notify fields.
    const current = await this.loadRecords(c, schema, watchWork.map((w) => ({ type: w.event.type, id: w.event.id })));
    for (const w of watchWork) {
      const rec = current.get(`${w.event.type}:${w.event.id}`);
      if (rec) linkWork.push({ event: w.event, rule: w.rule, refs: w.rule.notify.flatMap((f) => refs(rec[f])), field: w.rule.field });
    }
    const people = await usersByPerson(c, linkWork.flatMap((w) => w.refs));
    for (const w of linkWork) for (const ref of w.refs) for (const u of people.get(refKey(ref)) ?? []) add(u, w.event, w.rule.key, w.field);
    const logins = await usersByLogin(c, mentionWork.flatMap((w) => w.logins));
    for (const w of mentionWork) for (const l of w.logins) if (logins.has(l)) add(logins.get(l)!, w.event, w.rule.key, w.rule.field);

    // Followers hear about every change to the record they follow.
    const followed = await c.query(
      `SELECT f.user_id, f.entity_type, f.entity_id, f.since_seq FROM follows f
       JOIN unnest($1::text[], $2::bigint[]) AS x(t, i) ON f.entity_type = x.t AND f.entity_id = x.i`,
      [events.map((e) => e.type), events.map((e) => e.id)],
    );
    const followers = new Map<string, Array<{ user: number; since: number }>>();
    for (const f of followed.rows) {
      const k = `${f.entity_type}:${f.entity_id}`;
      followers.set(k, [...(followers.get(k) ?? []), { user: Number(f.user_id), since: Number(f.since_seq) }]);
    }
    for (const event of events) for (const f of followers.get(`${event.type}:${event.id}`) ?? []) if (event.seq > f.since) add(f.user, event, FOLLOW_REASON);
    if (!candidates.size) return [];

    // Mutes, then what each recipient may see: the record, and the fields the notification is about.
    const userIds = [...new Set([...candidates.values()].map((x) => x.userId))];
    const muted = new Set((await c.query("SELECT user_id, rule_key FROM notification_mutes WHERE user_id = ANY($1::bigint[])", [userIds])).rows.map((m) => `${m.user_id}:${m.rule_key}`));
    const users = new Map((await c.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = ANY($1::bigint[]) AND u.active`, [userIds])).rows.map((u) => [Number(u.id), rowToUser(u)]));
    const out: Array<{ user_id: number; seq: number; reasons: string[]; categories: string[]; entity_type: string; entity_id: number; project_id: number | null }> = [];
    // The Inbox filter of each reason, fixed now (ADR-0062): a rule changed later does not move old notifications.
    const kindOf = new Map(rules.map((r) => [r.key, r.kind]));
    const categoriesOf = (reasons: string[]) => [...new Set(reasons.map((r) => (r === FOLLOW_REASON ? ("following" as const) : inboxCategory(kindOf.get(r)))).filter((x): x is NonNullable<typeof x> => x !== null))].sort();
    const byUser = new Map<number, Candidate[]>();
    for (const cand of candidates.values()) byUser.set(cand.userId, [...(byUser.get(cand.userId) ?? []), cand]);
    for (const [userId, list] of byUser) {
      const user = users.get(userId);
      if (!user) continue;
      const access = await this.deps.perms.accessFor(user, schema);
      const visible = await visibleIds(c, access, list.map((x) => x.event));
      for (const cand of list) {
        const e = cand.event;
        const reasons = [...cand.reasons].filter((r) => !muted.has(`${userId}:${r}`));
        if (!reasons.length || !visible.has(`${e.type}:${e.id}`)) continue;
        const fields = access.schema.types.get(e.type)!.fields;
        if ([...cand.fields].some((f) => !fields.has(f))) continue;
        // A follower is not told about a change to fields they cannot see.
        if (cand.fields.size === 0 && e.op === "update" && !Object.keys(e.changes).some((f) => fields.has(f))) continue;
        out.push({ user_id: userId, seq: e.seq, reasons: reasons.sort(), categories: categoriesOf(reasons), entity_type: e.type, entity_id: e.id, project_id: e.projectId });
      }
    }
    return out;
  }

  private async loadRecords(c: pg.ClientBase, schema: LoadedSchema, items: Ref[]): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>();
    const byType = new Map<string, Set<number>>();
    for (const { type, id } of items) byType.set(type, (byType.get(type) ?? new Set()).add(id));
    for (const [type, ids] of byType) {
      const meta = schema.types.get(type);
      if (!meta) continue;
      const r = await c.query(`SELECT ${selectColumns(meta)} FROM "${meta.table}" WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`, [[...ids]]);
      for (const row of r.rows) {
        const rec = rowToRecord(meta, row);
        out.set(`${type}:${rec.id}`, rec.fields);
      }
    }
    return out;
  }
}

function refs(value: unknown): Ref[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.filter((x): x is Ref => !!x && typeof x === "object" && typeof (x as Ref).type === "string" && typeof (x as Ref).id === "number");
}

const refKey = (r: Ref) => `${r.type}:${r.id}`;

function mentions(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return [...new Set([...value.matchAll(MENTION)].map((m) => m[1]!.toLowerCase().replace(/[.\-]+$/, "")))];
}

async function usersByPerson(c: pg.ClientBase, list: Ref[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!list.length) return out;
  const r = await c.query(
    `SELECT u.id, u.person_type, u.person_id FROM users u JOIN unnest($1::text[], $2::bigint[]) AS x(t, i) ON u.person_type = x.t AND u.person_id = x.i
     WHERE u.active`,
    [list.map((x) => x.type), list.map((x) => x.id)],
  );
  for (const u of r.rows) {
    const k = `${u.person_type}:${u.person_id}`;
    const ids = out.get(k) ?? [];
    if (!ids.includes(Number(u.id))) ids.push(Number(u.id));
    out.set(k, ids);
  }
  return out;
}

async function usersByLogin(c: pg.ClientBase, logins: string[]): Promise<Map<string, number>> {
  if (!logins.length) return new Map();
  const r = await c.query("SELECT id, login FROM users WHERE active AND login = ANY($1::text[])", [[...new Set(logins)]]);
  return new Map(r.rows.map((u) => [u.login as string, Number(u.id)]));
}

/** Records of these events the user may see now (deleted ones included, so followers hear about deletes). */
async function visibleIds(c: pg.ClientBase, access: Access, events: JournalEvent[]): Promise<Set<string>> {
  const byType = new Map<string, Set<number>>();
  for (const e of events) if (access.schema.types.has(e.type)) byType.set(e.type, (byType.get(e.type) ?? new Set()).add(e.id));
  const out = new Set<string>();
  for (const [type, ids] of byType) {
    const list = [...ids];
    const r = await queryRecords(c, access.schema, { type, filter: { field: "id", op: "in", value: list }, includeDeleted: true, limit: list.length }, access);
    for (const rec of r.records) out.add(`${type}:${rec.id}`);
  }
  return out;
}
