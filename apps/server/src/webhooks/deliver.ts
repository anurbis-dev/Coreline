// The webhook sender (ADR-0091): takes a hook's due deliveries in journal order, one per record at a time (head of
// line), builds each payload at send time as the service user may read it, signs it and posts it under the network
// rules; records the attempt, schedules a retry with backoff, and turns the hook off when its receiver keeps failing
// or says the hook is gone. Also the test send, the sweep that finds due work, expiry and pruning.

import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { SchemaCache } from "../api/schema-cache.ts";
import type { PermissionService } from "../auth/permissions.ts";
import { queryRecords, QueryError } from "../data/query.ts";
import { seesPurged } from "../data/trash-purge.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { LIMITS, postJson, type SendOptions, type SendResult } from "./http.ts";
import type { AllowList } from "./net.ts";
import { autoDisable, hookContext, usersById, type HookContext, type LiveHookRow } from "./runtime.ts";
import { openSecret, secretKey, signature } from "./secrets.ts";

/** Waits after each failed attempt (8 attempts in all: about 0, 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h). */
export const RETRY_DELAYS_S = [60, 300, 1800, 7200, 21600, 43200, 86400] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_S.length + 1;
/** A hook whose attempts have all failed this long, with at least FAILING_ATTEMPTS of them, is turned off. */
export const FAILING_HOURS = 24;
export const FAILING_ATTEMPTS = 10;
export const RETRY_AFTER_CAP_S = 3600;
export const EXPIRE_DAYS = 7;
/** Pending deliveries past which a hook is turned off (`backlog`). */
export const BACKLOG_LIMIT = 50_000;
export const KEEP_DAYS = 14;
export const LOG_ATTEMPTS = 10;
/** Deliveries one hook has in flight at once (each of another record). */
export const IN_FLIGHT = 4;
/** How long a claimed delivery is held from other senders: well past one request's time limit. */
const LEASE_S = 60;
const CLAIM = 20;

const jitter = (seconds: number, random = Math.random) => Math.round(seconds * (0.9 + 0.2 * random()));

/** When to try again after a failed attempt `attempts` (1-based), or null when it was the last. */
export function retryDelay(attempts: number, result: Pick<SendResult, "status" | "retryAfter">, random = Math.random): number | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  if ((result.status === 429 || result.status === 503) && result.retryAfter !== undefined) return Math.min(Math.max(result.retryAfter, 1), RETRY_AFTER_CAP_S);
  return jitter(RETRY_DELAYS_S[attempts - 1]!, random);
}

interface DeliveryRow {
  id: string;
  hook_id: string;
  seq: string | null;
  entity_type: string | null;
  entity_id: string | null;
  op: string;
  attempts: number;
}

export interface LogEntry {
  at: string;
  ms: number;
  status?: number;
  error?: string;
  /** The error in words, or why the delivery was skipped. */
  detail?: string;
  /** The first 2 KB of the response body. */
  body?: string;
}

/** The secrets a delivery is signed with now: the current one, and the one before a rotation for its 24 hours. */
export function signingSecrets(key: Buffer, row: Pick<LiveHookRow, "secret" | "previous_secret" | "previous_until">, now = Date.now()): string[] | null {
  const current = openSecret(key, row.secret);
  if (current === null) return null;
  const out = [current];
  if (row.previous_secret && row.previous_until && new Date(row.previous_until).getTime() > now) {
    const old = openSecret(key, row.previous_secret);
    if (old !== null) out.push(old);
  }
  return out;
}

/** The request headers of one delivery. */
export function deliveryHeaders(secrets: readonly string[], deliveryId: string, event: string, body: string, now = Date.now()): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "User-Agent": "Coreline-Webhooks/1",
    "Coreline-Delivery": deliveryId,
    "Coreline-Event": event,
    "Coreline-Signature": signature(secrets, Math.floor(now / 1000), body),
  };
}

type Ready = Extract<HookContext, { ok: true }>;
/** A hook a sender run works on; `stopped` once the hook was turned off during the run. */
interface Live {
  ctx: Ready;
  secrets: string[];
  schema: LoadedSchema;
  stopped: boolean;
}

/**
 * The payload of a delivery as the service user may read it now (ADR-0091 "Payload"), or why nothing is left to send:
 * the type is hidden from the service user now, or the record is and none of the event's changes are visible.
 */
export async function buildPayload(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, hook: Ready, d: DeliveryRow, now = new Date()): Promise<{ body: string; event: string } | { skip: string }> {
  const access = hook.access;
  const e = (
    await db.query(
      `SELECT e.seq, e.tx_seq, e.created_at, e.op, e.entity_type, e.entity_id, e.project_id, e.changes, e.source, u.id AS uid, u.login, u.name, ar.key AS rule_key, ar.name AS rule_name
       FROM events e LEFT JOIN users u ON u.id = e.actor_id LEFT JOIN automation_rules ar ON ar.id = e.rule_id WHERE e.seq = $1`,
      [d.seq],
    )
  ).rows[0];
  if (!e) return { skip: "the journal event is missing" };
  const view = access.schema.types.get(e.entity_type);
  if (!view) return { skip: "the service user can no longer see this entity type" };
  const changes = Object.fromEntries(Object.entries((e.changes ?? {}) as Record<string, unknown>).filter(([k]) => view.fields.has(k)));
  let record: Record<string, unknown> | null = null;
  let trashed = false;
  let visible: boolean;
  if (e.op === "purge") visible = seesPurged(access, e.entity_type);
  else {
    let found = null;
    try {
      found = (await queryRecords(db, schema, { type: e.entity_type, filter: { field: "id", op: "is", value: Number(e.entity_id) }, includeDeleted: true, limit: 1 }, access)).records[0] ?? null;
    } catch (err) {
      if (!(err instanceof QueryError)) throw err;
    }
    visible = found !== null;
    // Deleted permanently since: as visible as purged records of the type are to the service user (ADR-0081).
    if (!found && seesPurged(access, e.entity_type)) {
      const table = schema.types.get(e.entity_type)?.table;
      visible = Boolean(table) && !(await db.query(`SELECT 1 FROM "${table}" WHERE id = $1`, [Number(e.entity_id)])).rowCount;
    }
    if (found && hook.definition.include_record) record = { ...found.fields, id: found.id, version: found.version };
    trashed = Boolean(found?.deleted && record);
  }
  if (!visible && !Object.keys(changes).length) return { skip: "the service user can no longer see this record or any of the changes" };
  const event = {
    seq: Number(e.seq),
    tx: Number(e.tx_seq),
    at: new Date(e.created_at).toISOString(),
    op: e.op as string,
    type: e.entity_type as string,
    id: Number(e.entity_id),
    project: e.project_id === null ? null : Number(e.project_id),
    actor: e.uid ? { id: Number(e.uid), login: e.login as string, name: e.name as string } : null,
    automation: e.source === "automation",
    // The rule is configuration and may mention fields: named to an administrator service user only (ADR-0087).
    ...(e.source === "automation" && access.admin && e.rule_key ? { rule: { key: e.rule_key as string, name: e.rule_name as string } } : {}),
    changes,
  };
  const base = { delivery: d.id, hook: hook.row.key, sent_at: now.toISOString(), event };
  // `record_in_trash`: the record is in the Trash now (a retry of an update made before it was deleted).
  let body = JSON.stringify({ ...base, record, ...(trashed ? { record_in_trash: true } : {}) });
  // Over the limit: without the record (the receiver fetches it), then without the values of the changes.
  if (Buffer.byteLength(body) > LIMITS.requestBytes) body = JSON.stringify({ ...base, record: null, truncated: true });
  if (Buffer.byteLength(body) > LIMITS.requestBytes) body = JSON.stringify({ ...base, event: { ...event, changes: Object.fromEntries(Object.keys(changes).map((k) => [k, null])) }, record: null, truncated: true });
  return { body, event: `${e.entity_type}.${e.op}` };
}

const logEntry = (r: SendResult, at: Date): LogEntry => ({
  at: at.toISOString(),
  ms: r.ms,
  ...(r.status !== undefined ? { status: r.status } : {}),
  ...(r.error ? { error: r.error } : {}),
  ...(r.detail ? { detail: r.detail } : {}),
  ...(r.body ? { body: r.body } : {}),
});

/** The delivery log keeps the last LOG_ATTEMPTS entries. */
const APPEND_LOG = `(SELECT coalesce(jsonb_agg(x ORDER BY o), '[]'::jsonb) FROM (
   SELECT x, o FROM jsonb_array_elements(log || $LOG::jsonb) WITH ORDINALITY a(x, o) ORDER BY o DESC LIMIT ${LOG_ATTEMPTS}) s)`;
const appendLog = (n: number) => APPEND_LOG.replace("$LOG", `$${n}`);

export interface SenderDeps {
  pool: pg.Pool;
  schemas: SchemaCache;
  perms: Pick<PermissionService, "accessFor">;
  sessionSecret: string;
  allow: AllowList;
  /** For tests: a resolver in place of the system's, and shorter limits. */
  net?: Omit<SendOptions, "allow">;
  /** Called when a hook got a delivery's time measured: first attempt after the event's commit, in ms. */
  measure?: (hookId: number, ms: number) => void;
}

export class WebhookSender {
  private readonly deps: SenderDeps;
  private readonly key: Buffer | null;

  constructor(deps: SenderDeps) {
    this.deps = deps;
    this.key = deps.sessionSecret ? secretKey(deps.sessionSecret) : null;
  }

  private async context(hookId: number): Promise<Live | null> {
    const row = (await this.deps.pool.query("SELECT * FROM webhooks WHERE id = $1 AND enabled AND deleted_at IS NULL", [hookId])).rows[0] as LiveHookRow | undefined;
    if (!row || !this.key) return null;
    const secrets = signingSecrets(this.key, row);
    // A secret that cannot be read sends nothing rather than sending unsigned.
    if (!secrets) return null;
    const schema = await this.deps.schemas.get();
    const users = await usersById(this.deps.pool, row.run_as === null ? [] : [Number(row.run_as)]);
    const ctx = await hookContext(this.deps.perms, schema, row, row.run_as === null ? undefined : users.get(Number(row.run_as)));
    if (!ctx.ok) {
      if (ctx.reason === "run_as") await this.tx((c) => autoDisable(c, hookId, "run_as", ctx.detail));
      // A broken hook's deliveries wait until the schema or the hook is fixed.
      return null;
    }
    return { ctx, secrets, schema, stopped: false };
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.deps.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /**
   * Sends a hook's due deliveries until none is due or `budgetMs` has passed. Answers how many attempts were made and
   * whether due work is left (the caller starts another run).
   */
  async runHook(hookId: number, budgetMs = 60_000): Promise<{ attempts: number; more: boolean }> {
    const started = Date.now();
    let attempts = 0;
    for (;;) {
      const live = await this.context(hookId);
      if (!live) return { attempts, more: false };
      const claimed = await this.claim(hookId);
      if (!claimed.length) return { attempts, more: false };
      let next = 0;
      const lane = async () => {
        while (next < claimed.length && !live.stopped) {
          const d = claimed[next++]!;
          if (await this.attempt(live, d)) attempts++;
        }
      };
      await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, claimed.length) }, lane));
      if (Date.now() - started > budgetMs) return { attempts, more: true };
    }
  }

  /**
   * Claims the hook's due deliveries in journal order, skipping any whose record has an older delivery of the same
   * hook still pending (head of line per record), and holds them for a lease so another sender leaves them alone.
   */
  private async claim(hookId: number): Promise<DeliveryRow[]> {
    const r = await this.deps.pool.query(
      `UPDATE webhook_deliveries d SET next_attempt_at = now() + make_interval(secs => ${LEASE_S}), updated_at = now()
       WHERE d.id IN (
         SELECT x.id FROM webhook_deliveries x
         WHERE x.hook_id = $1 AND x.state = 'pending' AND x.next_attempt_at <= now()
           AND NOT EXISTS (SELECT 1 FROM webhook_deliveries o WHERE o.hook_id = x.hook_id AND o.state = 'pending'
                             AND o.entity_type = x.entity_type AND o.entity_id = x.entity_id AND o.seq < x.seq)
         ORDER BY x.seq LIMIT ${CLAIM} FOR UPDATE SKIP LOCKED)
       RETURNING d.id, d.hook_id, d.seq, d.entity_type, d.entity_id, d.op, d.attempts`,
      [hookId],
    );
    return (r.rows as DeliveryRow[]).sort((a, b) => Number(a.seq) - Number(b.seq));
  }

  /** One attempt of one delivery; answers whether a request was made. */
  private async attempt(live: Live, d: DeliveryRow): Promise<boolean> {
    const hookId = Number(d.hook_id);
    const at = new Date();
    const built = await buildPayload(this.deps.pool, live.schema, live.ctx, d, at);
    if ("skip" in built) {
      await this.deps.pool.query(
        `UPDATE webhook_deliveries SET state = 'skipped', next_attempt_at = NULL, log = ${appendLog(2)}, updated_at = now() WHERE id = $1 AND state = 'pending'`,
        [d.id, JSON.stringify([{ at: at.toISOString(), ms: 0, error: "skipped", detail: built.skip } satisfies LogEntry])],
      );
      return false;
    }
    const result = await postJson(live.ctx.row.url, built.body, deliveryHeaders(live.secrets, d.id, built.event, built.body, at.getTime()), { allow: this.deps.allow, ...this.deps.net });
    const n = d.attempts + 1;
    const ok = result.status !== undefined && result.status >= 200 && result.status < 300;
    const gone = result.status === 410;
    const delay = ok || gone ? null : retryDelay(n, result);
    const state = ok ? "delivered" : delay === null ? "failed" : "pending";
    await this.tx(async (c) => {
      const u = await c.query(
        `UPDATE webhook_deliveries SET state = $2, attempts = $3, next_attempt_at = CASE WHEN $4::int IS NULL THEN NULL ELSE now() + make_interval(secs => $4::int) END,
           log = ${appendLog(5)}, request = $6, updated_at = now()
         WHERE id = $1 AND state = 'pending' RETURNING (SELECT created_at FROM events WHERE seq = webhook_deliveries.seq) AS committed`,
        [d.id, state, n, delay, JSON.stringify([logEntry(result, at)]), built.body],
      );
      if (n === 1 && u.rows[0]?.committed) this.deps.measure?.(hookId, at.getTime() - new Date(u.rows[0].committed).getTime());
      if (ok) {
        await c.query("UPDATE webhooks SET failing_since = NULL, consecutive_failures = 0 WHERE id = $1 AND (failing_since IS NOT NULL OR consecutive_failures <> 0)", [hookId]);
        return;
      }
      if (gone) {
        await autoDisable(c, hookId, "gone", "the receiver answered 410 Gone");
        live.stopped = true;
        return;
      }
      const h = await c.query(
        `UPDATE webhooks SET consecutive_failures = consecutive_failures + 1, failing_since = coalesce(failing_since, now()) WHERE id = $1
         RETURNING consecutive_failures, failing_since <= now() - make_interval(hours => ${FAILING_HOURS}) AS long`,
        [hookId],
      );
      const f = h.rows[0];
      if (f && f.long && Number(f.consecutive_failures) >= FAILING_ATTEMPTS) {
        await autoDisable(c, hookId, "failing", `every attempt failed for ${FAILING_HOURS} hours (${f.consecutive_failures} attempts)`);
        live.stopped = true;
      }
    });
    return true;
  }

  /**
   * Hooks with due work (the minute sweep starts their senders). First, pending deliveries past EXPIRE_DAYS expire, and
   * a hook with more than BACKLOG_LIMIT pending is turned off (`backlog`: a receiver down for days behind an import).
   * The backlog is counted here, once a minute, rather than in every dispatcher batch, where it would cost a count of
   * every hook's queue per 500 events.
   */
  async dueHooks(): Promise<number[]> {
    await this.deps.pool.query(
      `UPDATE webhook_deliveries SET state = 'expired', next_attempt_at = NULL, updated_at = now()
       WHERE state = 'pending' AND created_at < now() - make_interval(days => ${EXPIRE_DAYS})`,
    );
    const over = await this.deps.pool.query(
      `SELECT d.hook_id FROM webhook_deliveries d JOIN webhooks h ON h.id = d.hook_id AND h.enabled
       WHERE d.state = 'pending' GROUP BY d.hook_id HAVING count(*) > ${BACKLOG_LIMIT}`,
    );
    for (const row of over.rows) await this.tx((c) => autoDisable(c, Number(row.hook_id), "backlog", `more than ${BACKLOG_LIMIT} deliveries were waiting`));
    const r = await this.deps.pool.query(
      `SELECT h.id FROM webhooks h WHERE h.enabled AND h.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.hook_id = h.id AND d.state = 'pending' AND d.next_attempt_at <= now())`,
    );
    return r.rows.map((x) => Number(x.id));
  }

  /** Removes finished deliveries older than KEEP_DAYS (pending ones are never pruned, only expired); answers how many. */
  async prune(): Promise<number> {
    let total = 0;
    for (;;) {
      const r = await this.deps.pool.query(
        `DELETE FROM webhook_deliveries WHERE id IN (
           SELECT id FROM webhook_deliveries WHERE created_at < now() - make_interval(days => ${KEEP_DAYS}) AND state <> 'pending' LIMIT 5000)`,
      );
      total += r.rowCount ?? 0;
      if ((r.rowCount ?? 0) < 5000) return total;
    }
  }
}

/**
 * A test send (ADR-0091): a `ping` with the same network rules, signature and limits, answered as it came. Logged as
 * a delivery (op `ping`), never retried, never counted toward turning the hook off.
 */
export async function testSend(
  pool: pg.Pool,
  key: Buffer,
  row: LiveHookRow,
  actor: { id: number; login: string; name: string },
  opts: SendOptions,
): Promise<{ delivery: string; result: SendResult } | { unreadable: true }> {
  const secrets = signingSecrets(key, row);
  if (!secrets) return { unreadable: true };
  const id = randomUUID();
  const at = new Date();
  const body = JSON.stringify({
    delivery: id,
    hook: row.key,
    sent_at: at.toISOString(),
    event: { seq: null, tx: null, at: at.toISOString(), op: "ping", type: null, id: null, project: null, actor, automation: false, changes: {} },
    record: null,
  });
  const result = await postJson(row.url, body, deliveryHeaders(secrets, id, "ping", body, at.getTime()), opts);
  const ok = result.status !== undefined && result.status >= 200 && result.status < 300;
  await pool.query(
    `INSERT INTO webhook_deliveries (id, hook_id, op, state, attempts, log, request) VALUES ($1, $2, 'ping', $3, 1, $4, $5)`,
    [id, row.id, ok ? "delivered" : "failed", JSON.stringify([logEntry(result, at)]), body],
  );
  return { delivery: id, result };
}
