// The notifier (ADR-0023) follows the journal and writes notifications from the studio rules and personal follows.
// Its cursor row is locked while a batch is processed, so several server processes never notify twice; a process
// that finds the row locked leaves the work to the one holding it.

import pg from "pg";
import type { PermissionService, Access } from "../auth/permissions.ts";
import { rowToUser, USER_COLUMNS } from "../auth/auth.ts";
import type { SchemaCache } from "../api/schema-cache.ts";
import { prepare } from "../data/query.ts";
import { rowToRecord, selectColumns } from "../data/records.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { parseRecipientPath, type RecipientPath } from "@coreline/shared";
import { announce, FOLLOW_REASON, inboxCategory, listRules, type NotificationRule } from "./notifications.ts";

const BATCH = 1000;
const POLL_MS = 30_000;
/** Records a recipient path reaches per hop for one event (ADR-0109); the rest is dropped and logged. */
export const MAX_REACH = 2000;
/** Rows one reverse-hop or forward-hop query reads per notifier batch (ADR-0109). */
export const MAX_HOP_ROWS = 20_000;
const HOP_PAGE = 1000;
/** `@login` in text; a trailing dot or dash belongs to the sentence, not the login. */
const MENTION = /(?:^|[^\w@.])@([a-z0-9][a-z0-9._-]{0,63})/gi;

export interface JournalEvent {
  seq: number;
  actorId: number | null;
  type: string;
  id: number;
  op: string;
  projectId: number | null;
  changes: Record<string, [unknown, unknown] | unknown>;
}

export interface Candidate {
  userId: number;
  event: JournalEvent;
  /**
   * Each reason (rule key or "follow") with the ways it reached the recipient: a reason is kept when the recipient may
   * see every field of at least one way (an empty way: the record is enough).
   */
  reasons: Map<string, string[][]>;
}

/** Who a rule would tell for a record, before permissions and mutes are applied (for the preview). */
export interface CollectOptions {
  /** Tell the actor too, and ignore watch_field values (the preview asks "who would be told"). */
  preview?: boolean;
  /** Include followers (default true). */
  follows?: boolean;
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
    const rules = usableRules(schema, await listRules(c, true));
    const { candidates } = await collectCandidates(c, schema, rules, events);
    return recipientsFor(c, schema, this.deps.perms, rules, candidates);
  }

}

/** Enabled rules whose type and field the schema still has. */
export function usableRules(schema: LoadedSchema, rules: NotificationRule[]): NotificationRule[] {
  return rules.filter((r) => {
    const type = schema.types.get(r.entityType);
    return !!type && (r.field === null || type.fields.has(r.field));
  });
}

/**
 * The people each event reaches, with their reasons and the fields each reason needs them to see, before
 * permissions and mutes. Also says which rules had a path cut at MAX_REACH or MAX_HOP_ROWS.
 */
export async function collectCandidates(
  c: pg.ClientBase,
  schema: LoadedSchema,
  rules: NotificationRule[],
  events: JournalEvent[],
  options: CollectOptions = {},
): Promise<{ candidates: Map<string, Candidate>; cut: Set<string> }> {
  const candidates = new Map<string, Candidate>();
  const cut = new Set<string>();
  const add = (userId: number, event: JournalEvent, reason: string, fields: string[]) => {
    if (userId === event.actorId && !options.preview) return; // nobody is told about their own change
    const key = `${userId}:${event.seq}`;
    let cand = candidates.get(key);
    if (!cand) candidates.set(key, (cand = { userId, event, reasons: new Map() }));
    const ways = cand.reasons.get(reason) ?? [];
    ways.push(fields);
    cand.reasons.set(reason, ways);
  };

  // People (person records) linked to users, and @logins, resolved once for the batch.
  const linkWork: Array<{ event: JournalEvent; rule: NotificationRule; refs: Ref[]; fields: string[] }> = [];
  const mentionWork: Array<{ event: JournalEvent; rule: NotificationRule; logins: string[] }> = [];
  const recipientWork: Array<{ event: JournalEvent; rule: NotificationRule }> = [];
  for (const event of events) {
    if (event.op !== "create" && event.op !== "update") continue;
    for (const rule of rules) {
      if (rule.entityType !== event.type) continue;
      if (rule.kind === "created") {
        if (event.op === "create") recipientWork.push({ event, rule });
        continue;
      }
      if (rule.field === null || !(rule.field in event.changes)) continue;
      const [before, after] = event.changes[rule.field] as [unknown, unknown];
      if (rule.kind === "link_added") {
        const old = new Set(refs(before).map(refKey));
        const added = refs(after).filter((x) => !old.has(refKey(x)));
        if (added.length) linkWork.push({ event, rule, refs: added, fields: [rule.field] });
      } else if (rule.kind === "mention") {
        const old = new Set(mentions(before));
        const added = mentions(after).filter((x) => !old.has(x));
        if (added.length) mentionWork.push({ event, rule, logins: added });
      } else if (event.op === "update" && (options.preview || !rule.values || rule.values.some((v) => JSON.stringify(v) === JSON.stringify(after)))) {
        recipientWork.push({ event, rule });
      }
    }
  }

  // watch_field and created: the people at the rule's paths now (ADR-0109), and its groups' members.
  const parsed = new Map<string, RecipientPath[]>();
  const pathsOf = (rule: NotificationRule) => {
    let list = parsed.get(rule.key);
    if (!list) {
      list = rule.notify.flatMap((p) => {
        const r = parseRecipientPath(schema.schema, rule.entityType, p);
        return r.ok ? [r.value] : [];
      });
      parsed.set(rule.key, list);
    }
    return list;
  };
  const items = recipientWork.flatMap((w) => pathsOf(w.rule).map((path) => ({ ...w, path })));
  const reached = await resolvePaths(c, schema, items.map((it) => ({ start: { type: it.event.type, id: it.event.id }, path: it.path })));
  for (const [i, it] of items.entries()) {
    const r = reached[i]!;
    if (r.cut) cut.add(it.rule.key);
    // The recipient must see the watched field and the path's first field on the record: the link that makes the
    // record theirs. A path starting with a reverse hop leaves the record through another type's link, not its own.
    const hop = it.path.hops[0];
    const first = hop ? (hop.dir === "out" ? hop.field.key : null) : it.path.people.key;
    linkWork.push({ event: it.event, rule: it.rule, refs: r.refs, fields: [...(it.rule.field ? [it.rule.field] : []), ...(first ? [first] : [])] });
  }
  const groupKeys = [...new Set(recipientWork.flatMap((w) => w.rule.notifyGroups))];
  const members = await groupMembers(c, groupKeys);
  for (const w of recipientWork) for (const g of w.rule.notifyGroups) for (const u of members.get(g) ?? []) add(u, w.event, w.rule.key, w.rule.field ? [w.rule.field] : []);

  const people = await usersByPerson(c, linkWork.flatMap((w) => w.refs));
  for (const w of linkWork) for (const ref of w.refs) for (const u of people.get(refKey(ref)) ?? []) add(u, w.event, w.rule.key, w.fields);
  const logins = await usersByLogin(c, mentionWork.flatMap((w) => w.logins));
  for (const w of mentionWork) for (const l of w.logins) if (logins.has(l)) add(logins.get(l)!, w.event, w.rule.key, [w.rule.field!]);

  if (options.follows !== false) {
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
    for (const event of events) for (const f of followers.get(`${event.type}:${event.id}`) ?? []) if (event.seq > f.since) add(f.user, event, FOLLOW_REASON, []);
  }
  return { candidates, cut };
}

export interface Recipient {
  user_id: number;
  seq: number;
  reasons: string[];
  categories: string[];
  entity_type: string;
  entity_id: number;
  project_id: number | null;
}

/** Applies mutes and what each recipient may see: the record, and the fields each reason is about. */
export async function recipientsFor(c: pg.ClientBase, schema: LoadedSchema, perms: PermissionService, rules: NotificationRule[], candidates: Map<string, Candidate>): Promise<Recipient[]> {
  if (!candidates.size) return [];
  const userIds = [...new Set([...candidates.values()].map((x) => x.userId))];
  const muted = new Set((await c.query("SELECT user_id, rule_key FROM notification_mutes WHERE user_id = ANY($1::bigint[])", [userIds])).rows.map((m) => `${m.user_id}:${m.rule_key}`));
  const users = new Map((await c.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = ANY($1::bigint[]) AND u.active`, [userIds])).rows.map((u) => [Number(u.id), rowToUser(u)]));
  const out: Recipient[] = [];
  // The Inbox filter of each reason, fixed now (ADR-0062): a rule changed later does not move old notifications.
  const kindOf = new Map(rules.map((r) => [r.key, r.kind]));
  const categoriesOf = (reasons: string[]) => [...new Set(reasons.map((r) => (r === FOLLOW_REASON ? ("following" as const) : inboxCategory(kindOf.get(r)))).filter((x): x is NonNullable<typeof x> => x !== null))].sort();
  const byUser = new Map<number, Candidate[]>();
  for (const cand of candidates.values()) byUser.set(cand.userId, [...(byUser.get(cand.userId) ?? []), cand]);
  for (const [userId, list] of byUser) {
    const user = users.get(userId);
    if (!user) continue;
    const access = await perms.accessFor(user, schema);
    const visible = await visibleIds(c, schema, access, list.map((x) => x.event));
    for (const cand of list) {
      const e = cand.event;
      if (!visible.has(`${e.type}:${e.id}`)) continue;
      const fields = access.schema.types.get(e.type)!.fields;
      const reasons = [...cand.reasons]
        .filter(([reason, ways]) => {
          if (muted.has(`${userId}:${reason}`)) return false;
          // A follower is not told about a change to fields they cannot see.
          if (reason === FOLLOW_REASON) return e.op !== "update" || Object.keys(e.changes).some((f) => fields.has(f));
          return ways.some((way) => way.every((f) => fields.has(f)));
        })
        .map(([reason]) => reason);
      if (!reasons.length) continue;
      out.push({ user_id: userId, seq: e.seq, reasons: reasons.sort(), categories: categoriesOf(reasons), entity_type: e.type, entity_id: e.id, project_id: e.projectId });
    }
  }
  return out;
}

/**
 * Follows recipient paths (ADR-0109) from their start records, level by level: every path at the same depth with the
 * same segment is one query per batch. Hops are filters compiled by the shared filter compiler (`prepare`), read as
 * the system, over live records only. Returns the people refs each path reaches, and whether it was cut.
 */
export async function resolvePaths(c: pg.ClientBase, schema: LoadedSchema, items: Array<{ start: Ref; path: RecipientPath }>): Promise<Array<{ refs: Ref[]; cut: boolean }>> {
  const frontier: Ref[][] = items.map((it) => [it.start]);
  const out = items.map(() => ({ refs: [] as Ref[], cut: false }));
  const depth = Math.max(0, ...items.map((it) => it.path.hops.length));
  for (let d = 0; d <= depth; d++) {
    // Segments at this depth: forward hops and people fields read the current records; reverse hops find linking ones.
    const groups = new Map<string, { dir: "out" | "in"; from: string; field: string; to: string | null; idx: number[] }>();
    for (const [i, it] of items.entries()) {
      if (d > it.path.hops.length || !frontier[i]!.length) continue;
      const hop = it.path.hops[d];
      const g = hop ? { dir: hop.dir, from: hop.from, field: hop.field.key, to: hop.to } : { dir: "out" as const, from: it.path.owner, field: it.path.people.key, to: null };
      const key = `${g.dir}|${g.from}|${g.field}|${g.to ?? ""}`;
      const entry = groups.get(key) ?? { ...g, idx: [] };
      entry.idx.push(i);
      groups.set(key, entry);
    }
    for (const g of groups.values()) {
      const sources = new Map<string, Ref>();
      for (const i of g.idx) for (const r of frontier[i]!) if (r.type === g.from) sources.set(refKey(r), r);
      // Each source record's next records.
      const next = new Map<string, Ref[]>();
      let truncated = false;
      if (g.dir === "out") {
        const ids = [...sources.values()].map((r) => r.id);
        for (let k = 0; k < ids.length; k += HOP_PAGE) {
          const rows = await readLinks(c, schema, g.from, { field: "id", op: "in", value: ids.slice(k, k + HOP_PAGE) }, g.field, HOP_PAGE);
          for (const row of rows.rows) next.set(`${g.from}:${row.id}`, g.to ? row.refs.filter((r) => r.type === g.to) : row.refs);
        }
      } else {
        const meta = schema.types.get(g.to!)?.fields.get(g.field);
        const list = [...sources.values()];
        for (let k = 0; k < list.length && !truncated; k += HOP_PAGE) {
          const chunk = list.slice(k, k + HOP_PAGE);
          const op = meta?.def.type === "multi_entity" ? "contains_any" : "in";
          const rows = await readLinks(c, schema, g.to!, { field: g.field, op, value: chunk }, g.field, MAX_HOP_ROWS);
          truncated ||= rows.truncated;
          const wanted = new Set(chunk.map(refKey));
          for (const row of rows.rows) for (const r of row.refs) if (wanted.has(refKey(r))) next.set(refKey(r), [...(next.get(refKey(r)) ?? []), { type: g.to!, id: row.id }]);
        }
      }
      for (const i of g.idx) {
        const seen = new Map<string, Ref>();
        for (const r of frontier[i]!) for (const n of next.get(refKey(r)) ?? []) if (seen.size < MAX_REACH || seen.has(refKey(n))) seen.set(refKey(n), n);
        const reach = [...seen.values()];
        const full = frontier[i]!.reduce((n, r) => n + (next.get(refKey(r))?.length ?? 0), 0);
        if (truncated || (full > reach.length && reach.length >= MAX_REACH)) out[i]!.cut = true;
        if (d === items[i]!.path.hops.length) out[i]!.refs = reach;
        frontier[i] = reach;
      }
    }
  }
  for (const [i, r] of out.entries()) if (r.cut) console.warn(`notifier: a recipient path was cut at ${MAX_REACH} records per hop (${items[i]!.path.path})`);
  return out;
}

/** Live records of a type matching a filter, with the refs of one link field; paged by id, at most `cap` rows. */
async function readLinks(c: pg.ClientBase, schema: LoadedSchema, type: string, filter: unknown, field: string, cap: number): Promise<{ rows: Array<{ id: number; refs: Ref[] }>; truncated: boolean }> {
  const meta = schema.types.get(type);
  if (!meta || !meta.fields.has(field)) return { rows: [], truncated: false };
  const rows: Array<{ id: number; refs: Ref[] }> = [];
  let after = 0;
  for (;;) {
    const { where, params } = prepare(schema, { type, filter: { and: [filter, { field: "id", op: "gt", value: after }] } });
    const r = await c.query(`SELECT ${selectColumns(meta, "t")} FROM "${meta.table}" t WHERE ${where.join(" AND ")} ORDER BY t.id LIMIT ${HOP_PAGE}`, params);
    for (const row of r.rows) {
      const rec = rowToRecord(meta, row);
      rows.push({ id: rec.id, refs: refs(rec.fields[field]) });
    }
    if (r.rowCount! < HOP_PAGE) return { rows, truncated: false };
    if (rows.length >= cap) return { rows, truncated: true };
    after = rows[rows.length - 1]!.id;
  }
}

/**
 * Who a rule would tell about a record now, as if it had just been created (created rules) or its field had just
 * been set to its current value (ADR-0109): the actor rule and watch_field values are not applied; permissions and
 * mutes are. Null when the record does not exist (or is in the trash).
 */
export async function previewRule(
  pool: pg.Pool,
  schema: LoadedSchema,
  perms: PermissionService,
  rule: NotificationRule,
  id: number,
): Promise<{ recipients: Array<{ id: number; login: string; name: string; reasons: string[] }>; cut: boolean } | null> {
  const meta = schema.types.get(rule.entityType);
  if (!meta) return null;
  const c = await pool.connect();
  try {
    const { where, params } = prepare(schema, { type: rule.entityType, filter: { field: "id", op: "is", value: id } });
    const r = await c.query(`SELECT ${selectColumns(meta, "t")} FROM "${meta.table}" t WHERE ${where.join(" AND ")}`, params);
    if (!r.rowCount) return null;
    const rec = rowToRecord(meta, r.rows[0]);
    const field = rule.field;
    const event: JournalEvent = {
      seq: 0,
      actorId: null,
      type: rule.entityType,
      id,
      op: rule.kind === "created" ? "create" : "update",
      projectId: rec.projectId,
      changes: field ? { [field]: [null, rec.fields[field] ?? null] } : {},
    };
    const rules = usableRules(schema, [rule]);
    const { candidates, cut } = await collectCandidates(c, schema, rules, [event], { preview: true, follows: false });
    const found = await recipientsFor(c, schema, perms, rules, candidates);
    const users = found.length ? (await c.query("SELECT id, login, name FROM users WHERE id = ANY($1::bigint[]) ORDER BY login", [found.map((x) => x.user_id)])).rows : [];
    const reasons = new Map(found.map((x) => [x.user_id, x.reasons]));
    return { recipients: users.map((u) => ({ id: Number(u.id), login: u.login, name: u.name, reasons: reasons.get(Number(u.id)) ?? [] })), cut: cut.size > 0 };
  } finally {
    c.release();
  }
}

/** Active members of these groups, by group key (membership now, ADR-0109). */
async function groupMembers(c: pg.ClientBase, keys: string[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!keys.length) return out;
  const r = await c.query(
    `SELECT g.key, m.user_id FROM groups g JOIN group_members m ON m.group_id = g.id JOIN users u ON u.id = m.user_id AND u.active WHERE g.key = ANY($1::text[])`,
    [keys],
  );
  for (const row of r.rows) out.set(row.key, [...(out.get(row.key) ?? []), Number(row.user_id)]);
  return out;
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

/**
 * Records of these events the user may see now (deleted ones included, so followers hear about deletes): the
 * reader's row condition compiled as every query compiles it (`prepare`), reading ids only (no field values).
 */
async function visibleIds(c: pg.ClientBase, schema: LoadedSchema, access: Access, events: JournalEvent[]): Promise<Set<string>> {
  const byType = new Map<string, Set<number>>();
  for (const e of events) if (access.schema.types.has(e.type)) byType.set(e.type, (byType.get(e.type) ?? new Set()).add(e.id));
  const out = new Set<string>();
  for (const [type, ids] of byType) {
    const { type: meta, where, params } = prepare(schema, { type, filter: { field: "id", op: "in", value: [...ids] }, includeDeleted: true }, access);
    const r = await c.query(`SELECT t.id FROM "${meta.table}" t WHERE ${where.join(" AND ")}`, params);
    for (const row of r.rows) out.add(`${type}:${row.id}`);
  }
  return out;
}
