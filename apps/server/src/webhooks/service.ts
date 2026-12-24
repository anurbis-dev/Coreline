// Outgoing webhooks as metadata (ADR-0091): create, edit, enable, disable, rotate the secret, delete. Administrators
// only (the routes check). Every change writes a `_webhook` journal event, never with the secret.

import type pg from "pg";
import { appendEvents, notifyEvents } from "../journal.ts";
import { KEY_RE, type LoadedSchema } from "../meta/meta.ts";
import type { AuthService, User } from "../auth/auth.ts";
import type { PermissionService } from "../auth/permissions.ts";
import { checkDefinition, HookDefinitionError, type HookDefinition } from "./hooks.ts";
import { urlProblem, type AllowList } from "./net.ts";
import { newSecret, openSecret, sealSecret, secretKey } from "./secrets.ts";

export class WebhookError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const WEBHOOK_EVENT = "_webhook";
/** How long the secret before a rotation still signs deliveries, so receivers can switch (ADR-0091). */
export const ROTATION_HOURS = 24;

export const DISABLED_REASONS = ["manual", "failing", "gone", "backlog", "run_as"] as const;
export type DisabledReason = (typeof DISABLED_REASONS)[number];

/** What the list says about a hook, most pressing first (ADR-0091 "Admin screen"). */
export type HookState = "disabled" | "secret_unreadable" | "broken" | "failing" | "active";

export interface HookRecord {
  id: number;
  key: string;
  name: string;
  description: string;
  url: string;
  runAs: { id: number; login: string; name: string; admin: boolean; active: boolean } | null;
  definition: HookDefinition;
  enabled: boolean;
  disabledReason: DisabledReason | null;
  state: HookState;
  /** Why the hook cannot run under the current schema or service user; null when it can. */
  broken: string | null;
  /** The secret can no longer be read (SESSION_SECRET changed): rotate it. */
  secretUnreadable: boolean;
  /** While a rotation is under way, the old secret still signs until this time. */
  rotation: { until: string } | null;
  failingSince: string | null;
  consecutiveFailures: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface HookInput {
  key: string;
  name: string;
  description?: string;
  url: string;
  run_as: number;
  definition: unknown;
  enabled?: boolean;
}

export interface HookPatch {
  version: number;
  name?: string;
  description?: string;
  url?: string;
  run_as?: number;
  definition?: unknown;
}

interface HookRow {
  id: string;
  key: string;
  name: string;
  description: string;
  url: string;
  run_as: string | null;
  definition: HookDefinition;
  enabled: boolean;
  disabled_reason: DisabledReason | null;
  secret: Buffer;
  previous_secret: Buffer | null;
  previous_until: string | Date | null;
  failing_since: string | Date | null;
  consecutive_failures: number;
  version: number;
  created_at: string | Date;
  updated_at: string | Date;
}

const iso = (t: string | Date): string => new Date(t).toISOString();

export interface WebhookServiceDeps {
  pool: pg.Pool;
  auth: Pick<AuthService, "getUser">;
  perms: Pick<PermissionService, "accessFor">;
  /** The server's SESSION_SECRET; webhooks need it to keep their secrets (ADR-0091). Empty: creating answers 503. */
  sessionSecret: string;
  /** The operator's allowlist of private targets (WEBHOOK_ALLOW_PRIVATE). */
  allow: AllowList;
}

export class WebhookService {
  private readonly deps: WebhookServiceDeps;
  private readonly sealKey: Buffer | null;

  constructor(deps: WebhookServiceDeps) {
    this.deps = deps;
    this.sealKey = deps.sessionSecret ? secretKey(deps.sessionSecret) : null;
  }

  private key(): Buffer {
    if (!this.sealKey) throw new WebhookError(503, "webhooks need SESSION_SECRET to keep their secrets; the server was started without it");
    return this.sealKey;
  }

  /** The service user's checked definition, or the reason it cannot be used. */
  private async check(schema: LoadedSchema, runAs: User | null, definition: unknown): Promise<HookDefinition> {
    if (!runAs) throw new WebhookError(400, "the service user does not exist", { errors: [{ at: "/run_as", message: "no such user" }] });
    if (!runAs.active) throw new WebhookError(400, `the service user "${runAs.login}" is deactivated`, { errors: [{ at: "/run_as", message: "deactivated" }] });
    try {
      return checkDefinition(await this.deps.perms.accessFor(runAs, schema), definition);
    } catch (e) {
      if (e instanceof HookDefinitionError) throw new WebhookError(400, `the webhook does not fit what its service user may see: ${e.message}`, { errors: e.errors });
      throw e;
    }
  }

  private checkUrl(url: string): void {
    const problem = urlProblem(url, this.deps.allow);
    if (problem) throw new WebhookError(400, `the URL is refused: ${problem}`, { errors: [{ at: "/url", message: problem }] });
  }

  /** Why a stored hook cannot run now (its service user or the schema changed), or null. */
  private async brokenOf(schema: LoadedSchema, row: HookRow, runAs: User | null): Promise<string | null> {
    if (row.run_as === null || !runAs) return "the service user was deleted";
    if (!runAs.active) return `the service user "${runAs.login}" is deactivated`;
    try {
      checkDefinition(await this.deps.perms.accessFor(runAs, schema), row.definition);
      return null;
    } catch (e) {
      if (e instanceof HookDefinitionError) return e.message;
      throw e;
    }
  }

  private async toRecord(schema: LoadedSchema, row: HookRow): Promise<HookRecord> {
    const runAs = row.run_as === null ? null : await this.deps.auth.getUser(Number(row.run_as));
    const broken = await this.brokenOf(schema, row, runAs);
    const secretUnreadable = !this.sealKey || openSecret(this.sealKey, row.secret) === null;
    const rotating = row.previous_until && new Date(row.previous_until).getTime() > Date.now() ? iso(row.previous_until) : null;
    const state: HookState = !row.enabled ? "disabled" : secretUnreadable ? "secret_unreadable" : broken ? "broken" : row.failing_since ? "failing" : "active";
    return {
      id: Number(row.id),
      key: row.key,
      name: row.name,
      description: row.description,
      url: row.url,
      runAs: runAs ? { id: runAs.id, login: runAs.login, name: runAs.name, admin: runAs.isAdmin, active: runAs.active } : null,
      definition: row.definition,
      enabled: row.enabled,
      disabledReason: row.disabled_reason,
      state,
      broken,
      secretUnreadable,
      rotation: rotating ? { until: rotating } : null,
      failingSince: row.failing_since ? iso(row.failing_since) : null,
      consecutiveFailures: row.consecutive_failures,
      version: row.version,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  async list(schema: LoadedSchema): Promise<HookRecord[]> {
    const r = await this.deps.pool.query("SELECT * FROM webhooks WHERE deleted_at IS NULL ORDER BY name, id");
    return Promise.all(r.rows.map((row: HookRow) => this.toRecord(schema, row)));
  }

  async get(schema: LoadedSchema, key: string): Promise<HookRecord> {
    return this.toRecord(schema, await this.row(this.deps.pool, key));
  }

  private async row(db: pg.Pool | pg.ClientBase, key: string, lock = false): Promise<HookRow> {
    const r = await db.query(`SELECT * FROM webhooks WHERE key = $1 AND deleted_at IS NULL${lock ? " FOR UPDATE" : ""}`, [key]);
    if (!r.rowCount) throw new WebhookError(404, `no webhook "${key}"`);
    return r.rows[0] as HookRow;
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

  private async journal(c: pg.ClientBase, actorId: number, id: number, op: "create" | "update" | "delete", changes: Record<string, unknown>): Promise<void> {
    const { last } = await appendEvents(c, actorId, [{ entityType: WEBHOOK_EVENT, entityId: id, op, projectId: null, changes }]);
    await notifyEvents(c, last);
  }

  /** Creates a hook; the answer holds its secret, the only time it is shown. */
  async create(schema: LoadedSchema, actorId: number, input: HookInput): Promise<{ hook: HookRecord; secret: string }> {
    if (!KEY_RE.test(input.key)) throw new WebhookError(400, "a webhook key is lowercase letters, digits and _, starting with a letter, at most 40 characters");
    // "/api/webhooks/deliveries/..." reads the delivery log: a hook of that key could not be reached there.
    if (input.key === "deliveries") throw new WebhookError(400, 'the key "deliveries" is reserved');
    const key = this.key();
    const url = input.url.trim();
    this.checkUrl(url);
    const definition = await this.check(schema, await this.deps.auth.getUser(input.run_as), input.definition);
    const secret = newSecret();
    const row = await this.tx(async (c) => {
      const taken = await c.query("SELECT deleted_at FROM webhooks WHERE key = $1", [input.key]);
      if (taken.rowCount) throw new WebhookError(409, taken.rows[0].deleted_at ? `the key "${input.key}" belonged to a deleted webhook; choose another` : `a webhook with the key "${input.key}" exists`);
      const enabled = input.enabled ?? true;
      const r = await c.query(
        `INSERT INTO webhooks (key, name, description, url, run_as, definition, enabled, disabled_reason, secret, created_seq, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, (SELECT seq FROM journal_counter), $10, $10) RETURNING *`,
        [input.key, input.name, input.description ?? "", url, input.run_as, JSON.stringify(definition), enabled, enabled ? null : "manual", sealSecret(key, secret), actorId],
      );
      const row = r.rows[0] as HookRow;
      await this.journal(c, actorId, Number(row.id), "create", {
        key: [null, row.key],
        name: [null, row.name],
        url: [null, row.url],
        run_as: [null, Number(row.run_as)],
        enabled: [null, row.enabled],
        definition: [null, definition],
      });
      return row;
    });
    return { hook: await this.toRecord(schema, row), secret };
  }

  async update(schema: LoadedSchema, actorId: number, hookKey: string, patch: HookPatch): Promise<HookRecord> {
    if (patch.url !== undefined) this.checkUrl(patch.url.trim());
    const row = await this.tx(async (c) => {
      const before = await this.row(c, hookKey, true);
      if (before.version !== patch.version) throw new WebhookError(409, `the webhook changed meanwhile (now version ${before.version})`, { current: await this.toRecord(schema, before) });
      const runAs = patch.run_as ?? (before.run_as === null ? null : Number(before.run_as));
      let definition = before.definition;
      // The definition is checked whenever it or the service user changes: a new user may see less.
      if (patch.definition !== undefined || patch.run_as !== undefined)
        definition = await this.check(schema, runAs === null ? null : await this.deps.auth.getUser(runAs), patch.definition ?? before.definition);
      const next = {
        name: patch.name ?? before.name,
        description: patch.description ?? before.description,
        url: patch.url?.trim() ?? before.url,
      };
      const r = await c.query(
        `UPDATE webhooks SET name = $2, description = $3, url = $4, run_as = $5, definition = $6, version = version + 1, updated_by = $7, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [before.id, next.name, next.description, next.url, runAs, JSON.stringify(definition), actorId],
      );
      const after = r.rows[0] as HookRow;
      const changes: Record<string, unknown> = {};
      for (const k of ["name", "description", "url"] as const) if (before[k] !== after[k]) changes[k] = [before[k], after[k]];
      if (before.run_as !== after.run_as) changes.run_as = [before.run_as === null ? null : Number(before.run_as), after.run_as === null ? null : Number(after.run_as)];
      if (JSON.stringify(before.definition) !== JSON.stringify(after.definition)) changes.definition = [before.definition, after.definition];
      if (Object.keys(changes).length) await this.journal(c, actorId, Number(after.id), "update", { key: hookKey, ...changes });
      return after;
    });
    return this.toRecord(schema, row);
  }

  /**
   * Enables a hook (clearing its failure state, so it gets a fresh start) or disables it by hand. A broken hook, or one
   * whose secret cannot be read, is not enabled: it would send nothing or send unsigned.
   */
  async setEnabled(schema: LoadedSchema, actorId: number, hookKey: string, enabled: boolean): Promise<HookRecord> {
    const row = await this.tx(async (c) => {
      const before = await this.row(c, hookKey, true);
      if (enabled) {
        const runAs = before.run_as === null ? null : await this.deps.auth.getUser(Number(before.run_as));
        const broken = await this.brokenOf(schema, before, runAs);
        if (broken) throw new WebhookError(400, `the webhook cannot be enabled: ${broken}`);
        if (openSecret(this.key(), before.secret) === null) throw new WebhookError(400, "the webhook's secret can no longer be read (SESSION_SECRET changed); rotate it first");
      }
      if (before.enabled === enabled && (enabled || before.disabled_reason === "manual")) return before;
      const r = await c.query(
        `UPDATE webhooks SET enabled = $2, disabled_reason = $3, failing_since = CASE WHEN $2 THEN NULL ELSE failing_since END,
           consecutive_failures = CASE WHEN $2 THEN 0 ELSE consecutive_failures END, version = version + 1, updated_by = $4, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [before.id, enabled, enabled ? null : "manual", actorId],
      );
      const after = r.rows[0] as HookRow;
      await this.journal(c, actorId, Number(after.id), "update", {
        key: hookKey,
        enabled: [before.enabled, after.enabled],
        ...(before.disabled_reason !== after.disabled_reason ? { disabled_reason: [before.disabled_reason, after.disabled_reason] } : {}),
      });
      return after;
    });
    return this.toRecord(schema, row);
  }

  /**
   * A new secret; the old one keeps signing for ROTATION_HOURS (two signatures per delivery), unless it could not be
   * read anyway. The answer holds the new secret, the only time it is shown.
   */
  async rotate(schema: LoadedSchema, actorId: number, hookKey: string): Promise<{ hook: HookRecord; secret: string }> {
    const key = this.key();
    const secret = newSecret();
    const row = await this.tx(async (c) => {
      const before = await this.row(c, hookKey, true);
      const keepOld = openSecret(key, before.secret) !== null;
      const r = await c.query(
        `UPDATE webhooks SET secret = $2, previous_secret = $3, previous_until = CASE WHEN $3::bytea IS NULL THEN NULL ELSE now() + make_interval(hours => $4) END,
           version = version + 1, updated_by = $5, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [before.id, sealSecret(key, secret), keepOld ? before.secret : null, ROTATION_HOURS, actorId],
      );
      await this.journal(c, actorId, Number(before.id), "update", { key: hookKey, secret: "rotated" });
      return r.rows[0] as HookRow;
    });
    return { hook: await this.toRecord(schema, row), secret };
  }

  /** Deletes a hook (its key stays taken); its pending deliveries are cancelled, its log stays until pruned. */
  async remove(actorId: number, hookKey: string): Promise<void> {
    await this.tx(async (c) => {
      const r = await c.query(
        `UPDATE webhooks SET deleted_at = now(), enabled = false, disabled_reason = 'manual', version = version + 1, updated_by = $2, updated_at = now()
         WHERE key = $1 AND deleted_at IS NULL RETURNING id`,
        [hookKey, actorId],
      );
      if (!r.rowCount) throw new WebhookError(404, `no webhook "${hookKey}"`);
      const id = Number(r.rows[0].id);
      await c.query("UPDATE webhook_deliveries SET state = 'cancelled', next_attempt_at = NULL, updated_at = now() WHERE hook_id = $1 AND state = 'pending'", [id]);
      await this.journal(c, actorId, id, "delete", { key: hookKey, deleted: [false, true] });
    });
  }
}
