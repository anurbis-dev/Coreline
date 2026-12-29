// Notifications (ADR-0023): studio rules, personal follows and mutes, and reading one's notifications.
// Notifications are written by the notifier (notifier.ts) from the journal; here they are read as the reader may
// see them now: records the reader cannot see are left out, and changes are stripped to visible fields.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { queryRecords } from "../data/query.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { parseRecipientPath } from "@coreline/shared";

export class NotificationError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const RULE_KINDS = ["link_added", "mention", "watch_field", "created"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
/** The reason stored for notifications that come from following a record. */
export const FOLLOW_REASON = "follow";

export interface NotificationRule {
  key: string;
  label: string;
  /**
   * link_added: people added to a link field are told (assignees, note recipients).
   * mention: users named as @login in a text field are told.
   * watch_field: when the field changes, the people at the record's `notify` paths and in `notifyGroups` are told.
   * created: when a record is created, the people at its `notify` paths and in `notifyGroups` are told (ADR-0109).
   */
  kind: RuleKind;
  entityType: string;
  /** The watched, linked or text field; null for created rules. */
  field: string | null;
  /** Recipient paths (ADR-0109): a link field of the record, or a path through links ending in one. */
  notify: string[];
  /** Group keys whose current members are told (ADR-0109). */
  notifyGroups: string[];
  /** watch_field only: tell only when the new value is one of these. */
  values: unknown[] | null;
  enabled: boolean;
}

const LINK_TYPES = new Set(["entity", "multi_entity"]);
const TEXT_TYPES = new Set(["text", "longtext"]);

function rowToRule(r: Record<string, unknown>): NotificationRule {
  return {
    key: r.key as string,
    label: r.label as string,
    kind: r.kind as RuleKind,
    entityType: r.entity_type as string,
    field: (r.field as string | null) ?? null,
    notify: r.notify as string[],
    notifyGroups: (r.notify_groups as string[] | undefined) ?? [],
    values: (r.values as unknown[] | null) ?? null,
    enabled: r.enabled as boolean,
  };
}

export async function listRules(db: pg.Pool | pg.ClientBase, onlyEnabled = false): Promise<NotificationRule[]> {
  const r = await db.query(`SELECT * FROM notification_rules ${onlyEnabled ? "WHERE enabled" : ""} ORDER BY key`);
  return r.rows.map(rowToRule);
}

/** Rule kinds that tell people at paths and in groups (ADR-0109). */
const RECIPIENT_KINDS: ReadonlySet<RuleKind> = new Set(["watch_field", "created"]);

/**
 * Checks a rule against the schema: the type and fields exist and have kinds the rule can use, recipient paths parse
 * (ADR-0109), and its groups exist (`groups`: the studio's group keys). `kept`: the paths and groups the rule already
 * had, accepted as they are, so a rule whose group was deleted or whose path a schema change broke can still be
 * switched off or edited (the notifier skips them).
 */
export function checkRule(
  schema: LoadedSchema,
  rule: Omit<NotificationRule, "key">,
  groups: ReadonlySet<string> = new Set(),
  kept: { notify: ReadonlySet<string>; groups: ReadonlySet<string> } = { notify: new Set(), groups: new Set() },
): void {
  if (!(RULE_KINDS as readonly string[]).includes(rule.kind)) throw new NotificationError(400, `kind must be one of ${RULE_KINDS.join(", ")}`);
  const type = schema.types.get(rule.entityType);
  if (!type) throw new NotificationError(400, `unknown entity type "${rule.entityType}"`);
  if (rule.kind === "created") {
    if (rule.field !== null) throw new NotificationError(400, "created rules watch no field");
    if (rule.values) throw new NotificationError(400, "values are for watch_field rules");
  } else {
    if (rule.field === null) throw new NotificationError(400, `${rule.kind} needs a field`);
    const field = type.fields.get(rule.field);
    if (!field) throw new NotificationError(400, `unknown field "${rule.entityType}.${rule.field}"`);
    if (rule.kind === "link_added" && !LINK_TYPES.has(field.def.type)) throw new NotificationError(400, "link_added needs an entity or multi_entity field");
    if (rule.kind === "mention" && !TEXT_TYPES.has(field.def.type)) throw new NotificationError(400, "mention needs a text or longtext field");
  }
  if (RECIPIENT_KINDS.has(rule.kind)) {
    if (!rule.notify.length && !rule.notifyGroups.length) throw new NotificationError(400, `${rule.kind} needs notify (paths to the people told) or notifyGroups`);
    for (const p of rule.notify) {
      if (kept.notify.has(p)) continue;
      const r = parseRecipientPath(schema.schema, rule.entityType, p);
      if (!r.ok) throw new NotificationError(400, `notify path "${p}": ${r.error}`);
    }
    const unknown = rule.notifyGroups.filter((g) => !groups.has(g) && !kept.groups.has(g));
    if (unknown.length) throw new NotificationError(400, `unknown groups: ${unknown.join(", ")}`);
  } else if (rule.notify.length || rule.notifyGroups.length || rule.values) {
    throw new NotificationError(400, "notify, notifyGroups and values are for watch_field and created rules");
  }
}

async function journal(c: pg.ClientBase, actorId: number | null, entityType: string, entityId: number, changes: Record<string, unknown>): Promise<void> {
  const { last } = await appendEvents(c, actorId, [{ entityType, entityId, op: "update", projectId: null, changes }]);
  await notifyEvents(c, last);
}

export async function saveRule(
  pool: pg.Pool,
  schema: LoadedSchema,
  actorId: number | null,
  key: string,
  input: { label: string; kind: RuleKind; entityType: string; field?: string | null; notify?: string[]; notifyGroups?: string[]; values?: unknown[] | null; enabled?: boolean },
): Promise<NotificationRule> {
  const rule = {
    label: input.label,
    kind: input.kind,
    entityType: input.entityType,
    field: input.field ?? null,
    notify: [...new Set(input.notify ?? [])],
    notifyGroups: [...new Set(input.notifyGroups ?? [])],
    values: input.values ?? null,
    enabled: input.enabled ?? true,
  };
  // "follow" is the reason of followed records; a rule of that name would be taken for them.
  if (key === FOLLOW_REASON) throw new NotificationError(400, `"${FOLLOW_REASON}" is reserved for followed records`);
  const groups = new Set<string>(rule.notifyGroups.length ? (await pool.query("SELECT key FROM groups WHERE key = ANY($1::text[])", [rule.notifyGroups])).rows.map((g) => g.key) : []);
  return inTransaction(pool, async (c) => {
    const before = await c.query("SELECT * FROM notification_rules WHERE key = $1 FOR UPDATE", [key]);
    const old = before.rowCount ? rowToRule(before.rows[0]) : null;
    const same = old && old.entityType === rule.entityType;
    checkRule(schema, rule, groups, { notify: new Set(same ? old.notify : []), groups: new Set(old?.notifyGroups ?? []) });
    const r = await c.query(
      `INSERT INTO notification_rules (key, label, kind, entity_type, field, notify, notify_groups, "values", enabled) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (key) DO UPDATE SET label = EXCLUDED.label, kind = EXCLUDED.kind, entity_type = EXCLUDED.entity_type, field = EXCLUDED.field,
         notify = EXCLUDED.notify, notify_groups = EXCLUDED.notify_groups, "values" = EXCLUDED."values", enabled = EXCLUDED.enabled, updated_at = now()
       RETURNING *`,
      [key, rule.label, rule.kind, rule.entityType, rule.field, rule.notify, rule.notifyGroups, rule.values === null ? null : JSON.stringify(rule.values), rule.enabled],
    );
    const saved = rowToRule(r.rows[0]);
    await journal(c, actorId, "_notification_rule", 0, { [key]: [old, saved] });
    return saved;
  });
}

export async function deleteRule(pool: pg.Pool, actorId: number | null, key: string): Promise<void> {
  await inTransaction(pool, async (c) => {
    const r = await c.query("DELETE FROM notification_rules WHERE key = $1 RETURNING *", [key]);
    if (!r.rowCount) throw new NotificationError(404, `notification rule "${key}" does not exist`);
    await c.query("DELETE FROM notification_mutes WHERE rule_key = $1", [key]);
    await journal(c, actorId, "_notification_rule", 0, { [key]: [rowToRule(r.rows[0]), null] });
  });
}

export async function mutedRules(db: pg.Pool | pg.ClientBase, userId: number): Promise<string[]> {
  return (await db.query("SELECT rule_key FROM notification_mutes WHERE user_id = $1 ORDER BY rule_key", [userId])).rows.map((r) => r.rule_key);
}

/** Replaces the rules a user does not want notifications from ("follow" mutes followed records). */
export async function setMutedRules(pool: pg.Pool, userId: number, keys: string[]): Promise<string[]> {
  const known = new Set([(await listRules(pool)).map((r) => r.key), FOLLOW_REASON].flat());
  const unknown = keys.filter((k) => !known.has(k));
  if (unknown.length) throw new NotificationError(400, `unknown notification rules: ${unknown.join(", ")}`);
  return inTransaction(pool, async (c) => {
    const before = await mutedRules(c, userId);
    await c.query("DELETE FROM notification_mutes WHERE user_id = $1", [userId]);
    await c.query("INSERT INTO notification_mutes (user_id, rule_key) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING", [userId, keys]);
    const after = await mutedRules(c, userId);
    await journal(c, userId, "_notification_mutes", userId, { muted: [before, after] });
    return after;
  });
}

/** Which of these records the reader may see now (deleted ones included), with their display values. */
async function visibleRecords(pool: pg.Pool, access: Access, items: Iterable<{ type: string; id: number }>): Promise<Map<string, string | null>> {
  const byType = new Map<string, Set<number>>();
  for (const { type, id } of items) if (access.schema.types.has(type)) byType.set(type, (byType.get(type) ?? new Set()).add(id));
  const out = new Map<string, string | null>();
  for (const [type, ids] of byType) {
    const t = access.schema.types.get(type)!;
    const list = [...ids];
    const res = await queryRecords(pool, access.schema, { type, filter: { field: "id", op: "in", value: list }, includeDeleted: true, limit: list.length }, access);
    for (const rec of res.records) out.set(`${type}:${rec.id}`, t.displayField ? ((rec.fields[t.displayField] as string | null) ?? null) : null);
  }
  return out;
}

export async function follow(pool: pg.Pool, access: Access, type: string, id: number): Promise<void> {
  if (!(await visibleRecords(pool, access, [{ type, id }])).has(`${type}:${id}`)) throw new NotificationError(404, `${type} ${id} does not exist`);
  await inTransaction(pool, async (c) => {
    const r = await c.query("INSERT INTO follows (user_id, entity_type, entity_id, since_seq) SELECT $1, $2, $3, seq FROM journal_counter ON CONFLICT DO NOTHING", [access.user.id, type, id]);
    if (r.rowCount) await journal(c, access.user.id, "_follow", access.user.id, { follow: [null, { type, id }] });
  });
}

export async function unfollow(pool: pg.Pool, userId: number, type: string, id: number): Promise<void> {
  await inTransaction(pool, async (c) => {
    const r = await c.query("DELETE FROM follows WHERE user_id = $1 AND entity_type = $2 AND entity_id = $3", [userId, type, id]);
    if (!r.rowCount) throw new NotificationError(404, `not following ${type} ${id}`);
    await journal(c, userId, "_follow", userId, { follow: [{ type, id }, null] });
  });
}

export async function listFollows(pool: pg.Pool, access: Access): Promise<Array<{ type: string; id: number; display: string | null }>> {
  const r = await pool.query("SELECT entity_type, entity_id FROM follows WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1000", [access.user.id]);
  const items = r.rows.map((x) => ({ type: x.entity_type as string, id: Number(x.entity_id) }));
  const visible = await visibleRecords(pool, access, items);
  return items.filter((x) => visible.has(`${x.type}:${x.id}`)).map((x) => ({ ...x, display: visible.get(`${x.type}:${x.id}`) ?? null }));
}

export interface Notification {
  id: number;
  seq: number;
  at: string;
  read: boolean;
  /** Rule keys, or "follow". */
  reasons: string[];
  op: string;
  type: string;
  recordId: number;
  display: string | null;
  project: number | null;
  actor: { id: number; login: string; name: string } | null;
  changes: Record<string, unknown>;
  /**
   * Names in the reader's language (ADR-0122), from the reader's access schema: the record type's, and the changed
   * fields' that the reader may see, in the order of the type's fields. Read time, so a rename or a language change
   * reaches every notification.
   */
  typeLabel: string;
  fields: Array<{ key: string; label: string }>;
}

/** Inbox filters (ADR-0062): mentions; links added to me (assigned, addressed, copied); records I follow or watch. */
export const INBOX_REASONS = ["mention", "direct", "following"] as const;
export type InboxReason = (typeof INBOX_REASONS)[number];
const CATEGORY_OF: Record<RuleKind, InboxReason> = { mention: "mention", link_added: "direct", watch_field: "following", created: "following" };

/** The Inbox filter a rule kind's notifications go under; null for an unknown kind. */
export function inboxCategory(kind: RuleKind | undefined): InboxReason | null {
  return kind ? CATEGORY_OF[kind] : null;
}

export async function unreadCount(db: pg.Pool | pg.ClientBase, userId: number): Promise<number> {
  return Number((await db.query("SELECT count(*) AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL", [userId])).rows[0].n);
}

export async function listNotifications(
  pool: pg.Pool,
  access: Access,
  input: { unread?: boolean; before?: number; limit?: number; reason?: InboxReason | "" },
): Promise<{ notifications: Notification[]; unread: number; nextBefore: number | null }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  // The Inbox's filters (ADR-0062), by the categories stored with each notification. The value is one of three fixed
  // words, written into the SQL so the planner picks that filter's partial index.
  const category = input.reason && (INBOX_REASONS as readonly string[]).includes(input.reason) ? input.reason : null;
  const r = await pool.query(
    `SELECT n.id, n.seq, n.reasons, n.entity_type, n.entity_id, n.project_id, n.created_at, n.read_at, e.op, e.changes, u.id AS uid, u.login, u.name
     FROM notifications n JOIN events e ON e.seq = n.seq LEFT JOIN users u ON u.id = e.actor_id
     WHERE n.user_id = $1 AND ($2::boolean IS NOT TRUE OR n.read_at IS NULL) AND ($3::bigint IS NULL OR n.id < $3)
       ${category ? `AND n.categories && '{${category}}'` : ""}
     ORDER BY n.id DESC LIMIT $4`,
    [access.user.id, input.unread ?? false, input.before ?? null, limit],
  );
  const visible = await visibleRecords(pool, access, r.rows.map((x) => ({ type: x.entity_type, id: Number(x.entity_id) })));
  const notifications: Notification[] = [];
  for (const x of r.rows) {
    const key = `${x.entity_type}:${x.entity_id}`;
    // A webhook turned off on its own (ADR-0091): to administrators, with the hook and the reason from its event.
    if (x.entity_type === "_webhook") {
      if (!access.admin) continue;
      const c = (x.changes ?? {}) as Record<string, unknown>;
      const reason = Array.isArray(c.disabled_reason) ? c.disabled_reason[1] : null;
      notifications.push({
        id: Number(x.id),
        seq: Number(x.seq),
        at: String(x.created_at),
        read: x.read_at !== null,
        reasons: x.reasons,
        op: x.op,
        type: x.entity_type,
        recordId: Number(x.entity_id),
        display: typeof c.name === "string" ? c.name : null,
        project: null,
        actor: null,
        changes: { key: c.key ?? null, disabled_reason: reason, detail: c.detail ?? null },
        typeLabel: "",
        fields: [],
      });
      continue;
    }
    if (!visible.has(key)) continue;
    const type = access.schema.types.get(x.entity_type)!;
    const fields = type.fields;
    const changes = Object.fromEntries(Object.entries(x.changes as Record<string, unknown>).filter(([k]) => fields.has(k)));
    notifications.push({
      id: Number(x.id),
      seq: Number(x.seq),
      at: String(x.created_at),
      read: x.read_at !== null,
      reasons: x.reasons,
      op: x.op,
      type: x.entity_type,
      recordId: Number(x.entity_id),
      display: visible.get(key) ?? null,
      project: x.project_id === null ? null : Number(x.project_id),
      actor: x.uid ? { id: Number(x.uid), login: x.login, name: x.name } : null,
      changes,
      typeLabel: type.label,
      fields: [...fields.values()].filter((f) => f.def.key in changes).map((f) => ({ key: f.def.key, label: f.label })),
    });
  }
  return { notifications, unread: await unreadCount(pool, access.user.id), nextBefore: r.rowCount === limit ? Number(r.rows[r.rowCount - 1].id) : null };
}

/** Marks some or all of a user's notifications read; other open sessions get the new unread count. */
export async function markRead(pool: pg.Pool, userId: number, which: { ids?: number[]; all?: boolean }): Promise<number> {
  return inTransaction(pool, async (c) => {
    if (which.all) await c.query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL", [userId]);
    else await c.query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND id = ANY($2::bigint[])", [userId, which.ids ?? []]);
    await announce(c, [userId]);
    return unreadCount(c, userId);
  });
}

/** Tells realtime hubs whose unread count changed (delivered on commit). */
export async function announce(c: pg.ClientBase, userIds: number[]): Promise<void> {
  if (!userIds.length) return;
  const payload = JSON.stringify(userIds);
  // NOTIFY payloads are limited to 8000 bytes: past that, every connection re-reads its count.
  await c.query("SELECT pg_notify('notifications', $1)", [payload.length < 7000 ? payload : "*"]);
}
