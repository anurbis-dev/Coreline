// The webhook dispatcher (ADR-0091): a journal follower in the worker that turns events into deliveries. Its cursor
// row (`webhook_cursor`) is locked FOR UPDATE SKIP LOCKED while a batch runs, so several processes never fan out the
// same events; the deliveries and the cursor commit together, so a crash re-reads the batch and never loses or doubles
// a delivery. The write path is untouched: the only signal it gives is the `pg_notify('events')` it always sent.

import pg from "pg";
import type { PermissionService } from "../auth/permissions.ts";
import type { SchemaCache } from "../api/schema-cache.ts";
import { prepare } from "../data/query.ts";
import { inTransaction } from "../journal.ts";
import { seesPurged } from "../data/trash-purge.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { autoDisable, hookContext, usersById, type HookContext, type LiveHookRow } from "./runtime.ts";

const BATCH = 500;
const POLL_MS = 5_000;

interface EventRow {
  seq: string;
  entity_type: string;
  entity_id: string;
  op: string;
  project_id: string | null;
  changes: Record<string, unknown> | null;
}

type Ready = Extract<HookContext, { ok: true }>;

export interface DispatcherDeps {
  pool: pg.Pool;
  schemas: SchemaCache;
  perms: Pick<PermissionService, "accessFor">;
  /** Set to listen for journal events; without it the dispatcher runs on its timer or when asked (tests). */
  databaseUrl?: string;
  /** Called after commit with the hooks that got deliveries: starts their senders. */
  wake?: (hookIds: number[]) => Promise<void> | void;
}

/** Whether an event is one a hook asks for, before its filter and the service user's rows are looked at. */
export function eventMatches(hook: Ready, schema: LoadedSchema, e: EventRow): boolean {
  const d = hook.definition;
  if (Number(e.seq) <= Number(hook.row.created_seq)) return false;
  if (!d.types.includes(e.entity_type) || !(d.ops as string[]).includes(e.op)) return false;
  // Studio-wide types always match a project list; records of project types only in the listed projects.
  if (d.projects && schema.types.get(e.entity_type)?.projectScoped && (e.project_id === null || !d.projects.includes(Number(e.project_id)))) return false;
  if (e.op === "update") {
    const view = hook.access.schema.types.get(e.entity_type);
    const changed = Object.keys(e.changes ?? {});
    // An update that touched only fields hidden from the service user does not match (the activity feed's rule).
    if (!view || !changed.some((k) => view.fields.has(k))) return false;
    if (d.fields && !changed.some((k) => d.fields!.includes(k))) return false;
  }
  return true;
}

export class WebhookDispatcher {
  private readonly deps: DispatcherDeps;
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> = Promise.resolve();
  private busy = false;
  private again = false;
  private closed = false;

  constructor(deps: DispatcherDeps) {
    this.deps = deps;
  }

  async start(): Promise<void> {
    if (this.deps.databaseUrl) {
      this.listener = new pg.Client({ connectionString: this.deps.databaseUrl });
      await this.listener.connect();
      this.listener.on("notification", () => this.schedule());
      this.listener.on("error", () => {
        // Connection lost: the timer keeps deliveries flowing until the process restarts.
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
        await this.runOnce().catch((e: unknown) => console.error("webhook dispatch failed", e));
      } while (this.again && !this.closed);
      this.busy = false;
    })();
  }

  /** Fans out everything after the cursor; answers the number of deliveries created. */
  async runOnce(): Promise<number> {
    let total = 0;
    for (let round = 0; round < 200 && !this.closed; round++) {
      const r = await this.batch();
      total += r.created;
      if (r.woken.length) await Promise.resolve(this.deps.wake?.(r.woken)).catch((e: unknown) => console.error("webhook wake failed", e));
      if (!r.more) break;
    }
    return total;
  }

  private async batch(): Promise<{ created: number; woken: number[]; more: boolean }> {
    let off: Array<{ id: number; detail: string }> = [];
    const c = await this.deps.pool.connect();
    try {
      await c.query("BEGIN");
      const cur = await c.query("SELECT seq FROM webhook_cursor FOR UPDATE SKIP LOCKED");
      if (!cur.rowCount) {
        await c.query("ROLLBACK");
        return { created: 0, woken: [], more: false };
      }
      const from = Number(cur.rows[0].seq);
      const upto = Number((await c.query("SELECT seq FROM journal_counter")).rows[0].seq);
      if (upto <= from) {
        await c.query("ROLLBACK");
        return { created: 0, woken: [], more: false };
      }
      const schema = await this.deps.schemas.get();
      const { hooks, gone } = await this.liveHooks(c, schema);
      off = gone;
      const watched = [...new Set(hooks.flatMap((h) => h.definition.types))];
      let next = upto;
      let more = false;
      const deliveries: Array<{ hook_id: number; seq: number; entity_type: string; entity_id: number; op: string }> = [];
      if (watched.length) {
        const r = await c.query(
          `SELECT seq, entity_type, entity_id, op, project_id, changes FROM events WHERE seq > $1 AND seq <= $2 AND entity_type = ANY($3) ORDER BY seq LIMIT ${BATCH}`,
          [from, upto, watched],
        );
        more = r.rowCount === BATCH;
        if (more) next = Number(r.rows[r.rows.length - 1].seq);
        for (const hook of hooks) {
          // A filter the query layer or PostgreSQL refuses after all: that hook gets nothing from this batch, the
          // others go on (a savepoint keeps the batch's transaction usable).
          await c.query("SAVEPOINT hook_match");
          try {
            deliveries.push(...(await this.matches(c, schema, hook, r.rows as EventRow[])));
            await c.query("RELEASE SAVEPOINT hook_match");
          } catch (e) {
            await c.query("ROLLBACK TO SAVEPOINT hook_match");
            console.warn(`webhook ${hook.row.key}: events up to ${next} not matched: ${(e as Error).message}`);
          }
        }
      }
      const woken = new Set<number>();
      if (deliveries.length) {
        await c.query(
          `INSERT INTO webhook_deliveries (hook_id, seq, entity_type, entity_id, op, next_attempt_at)
           SELECT x.hook_id, x.seq, x.entity_type, x.entity_id, x.op, now()
           FROM jsonb_to_recordset($1::jsonb) AS x(hook_id bigint, seq bigint, entity_type text, entity_id bigint, op text)
           ON CONFLICT (hook_id, seq) WHERE seq IS NOT NULL DO NOTHING`,
          [JSON.stringify(deliveries)],
        );
        for (const d of deliveries) woken.add(d.hook_id);
      }
      await c.query("UPDATE webhook_cursor SET seq = $1", [next]);
      await c.query("COMMIT");
      return { created: deliveries.length, woken: [...woken], more: more || next < upto };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
      // Each in its own short transaction, after the batch: turning a hook off writes the journal, whose counter row
      // must not stay locked while the batch matches its events.
      for (const g of off) await inTransaction(this.deps.pool, (t) => autoDisable(t, g.id, "run_as", g.detail)).catch((e: unknown) => console.error("webhook disable failed", e));
    }
  }

  /** Enabled hooks that can run, and those whose service user is gone or deactivated (turned off after the batch). */
  private async liveHooks(c: pg.ClientBase, schema: LoadedSchema): Promise<{ hooks: Ready[]; gone: Array<{ id: number; detail: string }> }> {
    const rows = (await c.query("SELECT * FROM webhooks WHERE enabled AND deleted_at IS NULL ORDER BY id")).rows as LiveHookRow[];
    const users = await usersById(c, rows.flatMap((r) => (r.run_as === null ? [] : [Number(r.run_as)])));
    const hooks: Ready[] = [];
    const gone: Array<{ id: number; detail: string }> = [];
    for (const row of rows) {
      const ctx = await hookContext(this.deps.perms, schema, row, row.run_as === null ? undefined : users.get(Number(row.run_as)));
      if (ctx.ok) hooks.push(ctx);
      else if (ctx.reason === "run_as") gone.push({ id: Number(row.id), detail: ctx.detail });
    }
    return { hooks, gone };
  }

  /**
   * The events of a batch that become deliveries of one hook: matched on type, op, project and fields here, then per
   * type in one SQL statement with the hook's filter and the service user's row conditions, against the records as
   * they are now (a deleted record as it is in the Trash). A purge has no row: it matches only without a filter, when
   * the service user may see purged records of the type.
   */
  private async matches(c: pg.ClientBase, schema: LoadedSchema, hook: Ready, events: EventRow[]) {
    const byType = new Map<string, EventRow[]>();
    for (const e of events) if (eventMatches(hook, schema, e)) byType.set(e.entity_type, [...(byType.get(e.entity_type) ?? []), e]);
    const out: Array<{ hook_id: number; seq: number; entity_type: string; entity_id: number; op: string }> = [];
    const hookId = Number(hook.row.id);
    for (const [type, list] of byType) {
      const filter = hook.definition.filter?.[type];
      const live = list.filter((e) => e.op !== "purge");
      const purged = list.filter((e) => e.op === "purge");
      const ok = new Set<number>();
      if (live.length) {
        const ids = [...new Set(live.map((e) => Number(e.entity_id)))];
        const p = prepare(schema, { type, includeDeleted: true, ...(filter !== undefined ? { filter } : {}) }, hook.access);
        p.params.push(ids);
        const r = await c.query(`SELECT t.id FROM "${p.type.table}" t WHERE t.id = ANY($${p.params.length}::bigint[])${p.where.length ? ` AND ${p.where.join(" AND ")}` : ""}`, p.params);
        for (const row of r.rows) ok.add(Number(row.id));
      }
      const purgeOk = purged.length > 0 && filter === undefined && seesPurged(hook.access, type);
      for (const e of list) {
        if (e.op === "purge" ? !purgeOk : !ok.has(Number(e.entity_id))) continue;
        out.push({ hook_id: hookId, seq: Number(e.seq), entity_type: type, entity_id: Number(e.entity_id), op: e.op });
      }
    }
    return out;
  }
}
