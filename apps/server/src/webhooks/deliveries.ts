// The delivery log of outgoing webhooks over the API (ADR-0091), administrators only (the routes check): list a hook's
// deliveries, read one with every attempt and the request body, redeliver one, and send a test.

import type pg from "pg";
import { testSend, type LogEntry } from "./deliver.ts";
import type { SendOptions, SendResult } from "./http.ts";
import type { LiveHookRow } from "./runtime.ts";
import { secretKey } from "./secrets.ts";
import { WebhookError } from "./service.ts";

export const DELIVERY_STATES = ["pending", "delivered", "failed", "expired", "skipped", "cancelled"] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

export interface DeliverySummary {
  id: string;
  hook: string;
  seq: number | null;
  type: string | null;
  recordId: number | null;
  op: string;
  state: DeliveryState;
  attempts: number;
  nextAttemptAt: string | null;
  /** The last attempt, if any. */
  last: LogEntry | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryDetail extends DeliverySummary {
  /** The last attempts, oldest first. */
  log: LogEntry[];
  /** The last request body sent, already stripped for the hook's service user. */
  request: string | null;
}

export interface DeliveriesDeps {
  pool: pg.Pool;
  sessionSecret: string;
  allow: AllowListLike;
  /** Starts the hook's sender now (the worker's queue); without it the worker's minute sweep finds the delivery. */
  wake?: (hookId: number) => Promise<void>;
  /** For tests: a resolver in place of the system's. */
  net?: Omit<SendOptions, "allow">;
}

type AllowListLike = SendOptions["allow"];

const iso = (t: string | Date | null): string | null => (t === null ? null : new Date(t).toISOString());
const PAGE = 50;

function summary(row: Record<string, any>): DeliverySummary {
  const log = (row.log ?? []) as LogEntry[];
  return {
    id: row.id,
    hook: row.hook_key,
    seq: row.seq === null ? null : Number(row.seq),
    type: row.entity_type,
    recordId: row.entity_id === null ? null : Number(row.entity_id),
    op: row.op,
    state: row.state,
    attempts: row.attempts,
    nextAttemptAt: iso(row.next_attempt_at),
    last: log[log.length - 1] ?? null,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

/**
 * An opaque position in a hook's log, newest first: created_at (as PostgreSQL writes it, microseconds kept) and id;
 * one dispatcher batch shares its created_at.
 */
const encodeCursor = (row: { at_text: string; id: string }) => Buffer.from(`${row.at_text}|${row.id}`).toString("base64url");
function decodeCursor(text: string): [string, string] {
  const [at, id] = Buffer.from(text, "base64url").toString("utf8").split("|");
  if (!at || !id || !/^\d{4}-\d\d-\d\d[ T][\d:.]+([+-]\d\d(:?\d\d)?|Z)?$/.test(at) || !/^[0-9a-f-]{36}$/.test(id)) throw new WebhookError(400, "before is not a position this list gave");
  return [at, id];
}

export class WebhookDeliveries {
  private readonly deps: DeliveriesDeps;

  constructor(deps: DeliveriesDeps) {
    this.deps = deps;
  }

  private async hook(key: string): Promise<LiveHookRow & { deleted_at: string | null }> {
    const r = await this.deps.pool.query("SELECT * FROM webhooks WHERE key = $1 AND deleted_at IS NULL", [key]);
    if (!r.rowCount) throw new WebhookError(404, `no webhook "${key}"`);
    return r.rows[0];
  }

  /** A hook's deliveries, newest first, optionally of one state; `nextBefore` continues the list. */
  async list(key: string, input: { state?: DeliveryState; before?: string; limit?: number }): Promise<{ deliveries: DeliverySummary[]; nextBefore: string | null }> {
    const hook = await this.hook(key);
    const limit = Math.min(Math.max(input.limit ?? PAGE, 1), 200);
    const [at, id] = input.before ? decodeCursor(input.before) : [null, null];
    const r = await this.deps.pool.query(
      `SELECT d.id, d.seq, d.entity_type, d.entity_id, d.op, d.state, d.attempts, d.next_attempt_at, d.log, d.created_at, d.updated_at, $2::text AS hook_key, d.created_at::text AS at_text
       FROM webhook_deliveries d
       WHERE d.hook_id = $1 AND ($3::text IS NULL OR d.state = $3) AND ($4::timestamptz IS NULL OR (d.created_at, d.id) < ($4::timestamptz, $5::uuid))
       ORDER BY d.created_at DESC, d.id DESC LIMIT ${limit + 1}`,
      [hook.id, hook.key, input.state ?? null, at, id],
    );
    const rows = r.rows.slice(0, limit);
    return { deliveries: rows.map(summary), nextBefore: r.rows.length > limit ? encodeCursor(rows[rows.length - 1]) : null };
  }

  async get(id: string): Promise<DeliveryDetail> {
    const r = await this.deps.pool.query(
      `SELECT d.*, h.key AS hook_key FROM webhook_deliveries d JOIN webhooks h ON h.id = d.hook_id WHERE d.id = $1`,
      [id],
    );
    if (!r.rowCount) throw new WebhookError(404, `no delivery "${id}"`);
    const row = r.rows[0];
    return { ...summary(row), log: row.log ?? [], request: row.request };
  }

  /**
   * Sends a delivery again: it becomes pending with a fresh attempt count and keeps its id (receivers deduplicate on
   * it). The payload is built anew at send time, as every attempt is. Its `created_at` starts again, so it tops the log
   * and the 7-day expiry and 14-day pruning count from the redelivery. A test send is not redelivered: send a new one.
   */
  async redeliver(id: string): Promise<DeliveryDetail> {
    const r = await this.deps.pool.query(
      `SELECT d.state, d.op, h.id AS hook_id, h.deleted_at FROM webhook_deliveries d JOIN webhooks h ON h.id = d.hook_id WHERE d.id = $1`,
      [id],
    );
    if (!r.rowCount) throw new WebhookError(404, `no delivery "${id}"`);
    const row = r.rows[0];
    if (row.deleted_at) throw new WebhookError(400, "the webhook was deleted");
    if (row.op === "ping") throw new WebhookError(400, "a test send is not redelivered; send a new test");
    if (row.state === "pending") throw new WebhookError(409, "the delivery is already waiting to be sent");
    await this.deps.pool.query(
      "UPDATE webhook_deliveries SET state = 'pending', attempts = 0, next_attempt_at = now(), created_at = now(), updated_at = now() WHERE id = $1 AND state <> 'pending'",
      [id],
    );
    await this.deps.wake?.(Number(row.hook_id)).catch((e: unknown) => console.error("webhook wake failed", e));
    return this.get(id);
  }

  /** A test send to the hook's URL, answered as it came (status, time, first 2 KB of the body, or the error). */
  async test(key: string, actor: { id: number; login: string; name: string }): Promise<{ delivery: string; result: SendResult }> {
    if (!this.deps.sessionSecret) throw new WebhookError(503, "webhooks need SESSION_SECRET to sign; the server was started without it");
    const hook = await this.hook(key);
    const out = await testSend(this.deps.pool, secretKey(this.deps.sessionSecret), hook, actor, { allow: this.deps.allow, ...this.deps.net });
    if ("unreadable" in out) throw new WebhookError(400, "the webhook's secret can no longer be read (SESSION_SECRET changed); rotate it first");
    return out;
  }
}
