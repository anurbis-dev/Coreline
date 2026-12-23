// The cost follower (ADR-0088): keeps each time log's stored cost (and bill) equal to its duration × the rate that
// holds on its date. It follows the journal from a cursor row locked with FOR UPDATE SKIP LOCKED (as the rollup
// follower does, ADR-0058), turns relevant events into logs to recompute (`money_pending`), and writes the logs whose
// values differ as ordinary journaled updates by the server (actor null, source "cost").

import pg from "pg";
import { costMinor, fromMinor, isEntityRef, rateUnits, toMinor, type EntityRef } from "@coreline/shared";
import type { SchemaCache } from "../api/schema-cache.ts";
import { fieldValueExpr, linkExpressions } from "../filter/compile.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { prepare, QueryError } from "../data/query.ts";
import { applyBatch, ConflictError, WriteError, type WriteOp } from "../data/write.ts";
import { loadSettings } from "../settings.ts";
import type { TimeLogsModel } from "../tasks/model.ts";
import { checkMoneyModel, normalizeMoney, walkPath, type MoneyModel, type PathHop } from "./model.ts";
import { RATE_EVENT } from "./rates.ts";

const CURSOR_BATCH = 2000;
/** Logs recomputed per round; each round writes in chunks of WRITE_CHUNK, one transaction each. */
const DRAIN_BATCH = 2000;
const WRITE_CHUNK = 500;
const POLL_MS = 5_000;
export const COST_SOURCE = "cost";

/** A usable model with its time log part, or why costing is off. */
export interface Costing {
  model: MoneyModel;
  logs: TimeLogsModel;
  /** Each rate path's hops from the time log type. */
  paths: Array<{ path: string; hops: PathHop[] }>;
  decimals: { cost: number; bill: number };
}

export function costingOf(schema: LoadedSchema, settings: { "money.model": MoneyModel | null; "tasks.model": { timeLogs?: TimeLogsModel | null } | null }): Costing | { off: string } {
  const raw = settings["money.model"];
  if (!raw) return { off: "money.model is not set" };
  const tasks = settings["tasks.model"] as Parameters<typeof checkMoneyModel>[2];
  const problem = checkMoneyModel(schema, raw, tasks);
  if (problem) return { off: `money.model: ${problem}` };
  const model = normalizeMoney(raw);
  const logs = tasks!.timeLogs!;
  const type = schema.types.get(logs.type)!;
  const paths = model.rateFrom.map((path) => ({ path, hops: (walkPath(schema.types, logs.type, path) as { hops: PathHop[] }).hops }));
  const dec = (key: string | null) => (key ? (type.fields.get(key)!.def.decimals ?? 2) : 2);
  return { model, logs, paths, decimals: { cost: dec(model.cost), bill: dec(model.bill) } };
}

interface LogRow {
  id: number;
  version: number;
  date: string | null;
  seconds: string | null;
  cost: string | null;
  bill: string | null;
  refs: Array<EntityRef | null>;
}

interface RateRow {
  from: string;
  unit: "hour" | "day";
  cost: string;
  bill: string | null;
}

/** The logs as costing reads them: date, duration, current values, and the record at the end of each rate path. */
async function readLogs(db: pg.ClientBase | pg.Pool, schema: LoadedSchema, k: Costing, ids: number[]): Promise<LogRow[]> {
  const type = schema.types.get(k.logs.type)!;
  const def = (key: string) => type.fields.get(key)!.def;
  const value = (key: string) => fieldValueExpr(schema.storage, "t", type.key, def(key)).expr;
  const selects = [
    "t.id",
    "t.version",
    `to_char((${value(k.logs.date)})::date, 'YYYY-MM-DD') AS d`,
    `(${value(k.logs.duration)})::numeric::text AS s`,
    `(${value(k.model.cost)})::numeric::text AS c`,
    k.model.bill ? `(${value(k.model.bill)})::numeric::text AS b` : "NULL AS b",
  ];
  const joins: string[] = [];
  k.paths.forEach(({ hops }, pi) => {
    let alias = "t";
    hops.forEach((h, hi) => {
      const linkDef = schema.types.get(h.owner)!.fields.get(h.field)!.def;
      const link = linkExpressions(schema.storage, alias, h.owner, linkDef);
      // A hop named with a type (`entity:shot`) keeps only links to it.
      const typed = link.type && h.targets.length === 1 && (linkDef.targets?.length ?? 0) > 1 ? `${link.type} = '${h.targets[0]}'` : null;
      if (hi === hops.length - 1) {
        selects.push(typed ? `CASE WHEN ${typed} THEN ${link.id} END AS p${pi}_id` : `${link.id} AS p${pi}_id`, `${link.type ?? `'${h.targets[0]}'`} AS p${pi}_type`);
        return;
      }
      const next = `j${pi}_${hi}`;
      const target = schema.types.get(h.targets[0]!)!;
      // Through records in the Trash too: trashing a person who left must not rewrite their past costs.
      joins.push(`LEFT JOIN "${target.table}" ${next} ON ${next}.id = ${link.id}${link.type ? ` AND ${link.type} = '${h.targets[0]}'` : ""}`);
      alias = next;
    });
  });
  const r = await db.query(`SELECT ${selects.join(", ")} FROM "${type.table}" t ${joins.join(" ")} WHERE t.id = ANY($1::bigint[]) AND t.deleted_at IS NULL`, [ids]);
  return r.rows.map((row) => ({
    id: Number(row.id),
    version: Number(row.version),
    date: row.d,
    seconds: row.s,
    cost: row.c,
    bill: row.b,
    refs: k.paths.map((_, pi) => (row[`p${pi}_id`] === null || row[`p${pi}_type`] === null ? null : { type: row[`p${pi}_type`] as string, id: Number(row[`p${pi}_id`]) })),
  }));
}

/** The rates of these subjects, newest first per subject. */
async function readRates(db: pg.ClientBase | pg.Pool, subjects: EntityRef[]): Promise<Map<string, RateRow[]>> {
  const out = new Map<string, RateRow[]>();
  if (!subjects.length) return out;
  const r = await db.query(
    `SELECT subject_type, subject_id, to_char(effective_from, 'YYYY-MM-DD') AS f, unit, cost::text AS cost, bill::text AS bill FROM rates
     WHERE (subject_type, subject_id) IN (SELECT * FROM unnest($1::text[], $2::bigint[])) ORDER BY effective_from DESC`,
    [subjects.map((s) => s.type), subjects.map((s) => s.id)],
  );
  for (const row of r.rows) {
    const key = `${row.subject_type}:${row.subject_id}`;
    const list = out.get(key) ?? [];
    list.push({ from: row.f, unit: row.unit, cost: row.cost, bill: row.bill });
    out.set(key, list);
  }
  return out;
}

/** The rate a log gets: the first rate path whose record has a rate on the log's date. */
export function rateFor(refs: ReadonlyArray<EntityRef | null>, date: string | null, rates: ReadonlyMap<string, RateRow[]>): RateRow | null {
  if (!date) return null;
  for (const ref of refs) {
    if (!ref) continue;
    const hit = rates.get(`${ref.type}:${ref.id}`)?.find((r) => r.from <= date);
    if (hit) return hit;
  }
  return null;
}

/** The updates that make these logs' cost and bill right; logs already right are left out. */
export async function costUpdates(db: pg.ClientBase | pg.Pool, schema: LoadedSchema, k: Costing, ids: number[]): Promise<Array<WriteOp & { id: number }>> {
  if (!ids.length) return [];
  const logs = await readLogs(db, schema, k, ids);
  const subjects = new Map<string, EntityRef>();
  for (const l of logs) for (const ref of l.refs) if (ref) subjects.set(`${ref.type}:${ref.id}`, ref);
  const rates = await readRates(db, [...subjects.values()]);
  const ops: Array<WriteOp & { id: number }> = [];
  for (const l of logs) {
    const rate = rateFor(l.refs, l.date, rates);
    const seconds = l.seconds === null ? null : Number(l.seconds);
    const amount = (r: string | null, decimals: number): number | null => {
      if (!rate || r === null || seconds === null || !Number.isFinite(seconds)) return null;
      const units = rateUnits(r);
      return units === null ? null : fromMinor(costMinor({ seconds, rate: units, unit: rate.unit, hoursPerDay: k.model.hoursPerDay, decimals }), decimals);
    };
    const fields: Record<string, unknown> = {};
    const cost = amount(rate?.cost ?? null, k.decimals.cost);
    if (!same(l.cost, cost, k.decimals.cost)) fields[k.model.cost] = cost;
    if (k.model.bill) {
      const bill = amount(rate?.bill ?? null, k.decimals.bill);
      if (!same(l.bill, bill, k.decimals.bill)) fields[k.model.bill] = bill;
    }
    if (Object.keys(fields).length) ops.push({ op: "update", type: k.logs.type, id: l.id, version: l.version, fields });
  }
  return ops;
}

function same(stored: string | null, next: number | null, decimals: number): boolean {
  if (stored === null || next === null) return stored === null && next === null;
  return toMinor(stored, decimals) === toMinor(next, decimals);
}

export interface CostFollowerDeps {
  pool: pg.Pool;
  schemas: SchemaCache;
  databaseUrl?: string;
}

interface EventRow {
  seq: string;
  entity_type: string;
  entity_id: string;
  op: string;
  changes: Record<string, unknown> | null;
}

/** Follows the journal and keeps stored costs right (ADR-0088). */
export class CostFollower {
  private readonly deps: CostFollowerDeps;
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> = Promise.resolve();
  private busy = false;
  private again = false;
  private closed = false;
  private lastProblem: string | null = null;

  constructor(deps: CostFollowerDeps) {
    this.deps = deps;
  }

  async start(): Promise<void> {
    if (this.deps.databaseUrl) {
      this.listener = new pg.Client({ connectionString: this.deps.databaseUrl });
      await this.listener.connect();
      this.listener.on("notification", () => this.schedule());
      this.listener.on("error", () => {
        // Connection lost: the timer keeps costs flowing until the process restarts.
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
        await this.runOnce().catch((e: unknown) => console.error("costs failed", e));
      } while (this.again && !this.closed);
      this.busy = false;
    })();
  }

  /** Follows the journal and drains the pending logs; returns the number of logs written. */
  async runOnce(): Promise<number> {
    let total = 0;
    for (let round = 0; round < 50 && !this.closed; round++) {
      const r = await this.batch();
      total += r.written;
      if (!r.more) return total;
    }
    return total;
  }

  private async batch(): Promise<{ written: number; more: boolean }> {
    const c = await this.deps.pool.connect();
    try {
      await c.query("BEGIN");
      const cur = await c.query("SELECT seq, problem FROM money_cursor FOR UPDATE SKIP LOCKED");
      if (!cur.rowCount) {
        await c.query("ROLLBACK");
        return { written: 0, more: false };
      }
      const from = Number(cur.rows[0].seq);
      const upto = Number((await c.query("SELECT seq FROM journal_counter")).rows[0].seq);
      const schema = await this.deps.schemas.get();
      const settings = await loadSettings(c);
      const k = costingOf(schema, settings);
      let next = upto;
      let more = false;
      let queueProblem: string | null = null;
      if (upto > from) {
        const watched = "off" in k ? [] : watchedTypes(k);
        const r = await c.query(
          `SELECT seq, entity_type, entity_id, op, changes FROM events WHERE seq > $1 AND seq <= $2 AND entity_type = ANY($3) ORDER BY seq LIMIT ${CURSOR_BATCH}`,
          [from, upto, [...watched, RATE_EVENT, "_settings"]],
        );
        more = r.rowCount === CURSOR_BATCH;
        if (more) next = Number(r.rows[r.rows.length - 1].seq);
        try {
          await this.queue(c, schema, k, r.rows as EventRow[]);
        } catch (e) {
          // A filter the model cannot express must not stop the follower for good: said, and the events passed.
          if (!(e instanceof QueryError)) throw e;
          queueProblem = `events up to ${next} not costed: ${e.message}`;
        }
      }
      let written = 0;
      // Without a drain, the last problem stays: an idle run must not hide why a log was skipped.
      let problem: string | null = "off" in k ? k.off : (queueProblem ?? (cur.rows[0].problem as string | null));
      if (!("off" in k)) {
        const pending = (await c.query(`SELECT log_id FROM money_pending ORDER BY log_id LIMIT ${DRAIN_BATCH}`)).rows.map((x) => Number(x.log_id));
        if (pending.length) {
          const result = await this.write(c, schema, k, pending);
          written = result.written;
          problem = queueProblem ?? result.problem;
          await c.query("DELETE FROM money_pending WHERE log_id = ANY($1::bigint[])", [pending]);
          if (pending.length === DRAIN_BATCH) more = true;
        }
      }
      if (problem !== this.lastProblem && problem) console.warn(`costs: ${problem}`);
      this.lastProblem = problem;
      await c.query("UPDATE money_cursor SET seq = $1, problem = $2, run_at = now()", [next, problem]);
      await c.query("COMMIT");
      return { written, more: more || next < upto };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Turns events into logs to recompute. With costing off, nothing is queued; a model change later queues every log. */
  private async queue(c: pg.ClientBase, schema: LoadedSchema, k: Costing | { off: string }, events: EventRow[]): Promise<void> {
    if (!events.length) return;
    const settingsChanged = events.some((e) => e.entity_type === "_settings" && e.changes && ("money.model" in e.changes || "tasks.model" in e.changes));
    if ("off" in k) return;
    if (settingsChanged) {
      await queueLogs(c, schema, k, undefined);
      return;
    }
    const own = new Set([k.model.cost, ...(k.model.bill ? [k.model.bill] : [])]);
    const logIds = new Set<number>();
    for (const e of events) {
      if (e.entity_type !== k.logs.type || e.op === "delete" || e.op === "purge") continue;
      // Its own writes come round here: a change of cost and bill alone needs nothing.
      if (e.op === "update" && e.changes && Object.keys(e.changes).every((key) => own.has(key))) continue;
      logIds.add(Number(e.entity_id));
    }
    if (logIds.size) await c.query("INSERT INTO money_pending (log_id) SELECT unnest($1::bigint[]) ON CONFLICT DO NOTHING", [[...logIds]]);
    // A record along a rate path changed its link, or went away or came back: the logs that reach it.
    for (const { path, hops } of k.paths) {
      const segments = path.split(".");
      for (let i = 1; i < hops.length; i++) {
        const hop = hops[i]!;
        const ids = events
          .filter((e) => e.entity_type === hop.owner && e.op === "update" && e.changes && hop.field in e.changes)
          .map((e) => Number(e.entity_id));
        if (!ids.length) continue;
        const prefix = untypedLast(segments.slice(0, i).join("."));
        await queueLogs(c, schema, k, { field: prefix, op: "in", value: [...new Set(ids)].map((id) => ({ type: hop.owner, id })) });
      }
    }
    // A rate changed: the logs whose rate paths reach its subject, from the earlier of its old and new dates.
    for (const e of events) {
      if (e.entity_type !== RATE_EVENT) continue;
      const change = e.changes?.rate;
      if (!Array.isArray(change)) continue;
      const sides = change.filter((x): x is { subject: EntityRef; effectiveFrom: string } => x !== null && typeof x === "object" && isEntityRef((x as { subject?: unknown }).subject));
      if (!sides.length) continue;
      const subject = sides[0]!.subject;
      const since = sides.map((x) => x.effectiveFrom).sort()[0]!;
      const reach = k.paths.filter((p) => p.hops[p.hops.length - 1]!.targets.includes(subject.type)).map((p) => ({ field: untypedLast(p.path), op: "is", value: subject }));
      if (!reach.length) continue;
      await queueLogs(c, schema, k, { and: [{ field: k.logs.date, op: "gte", value: since }, reach.length === 1 ? reach[0] : { or: reach }] });
    }
  }

  /** Writes these logs' costs where they differ. A conflict reads the log again; a refused write is skipped and said. */
  private async write(c: pg.ClientBase, schema: LoadedSchema, k: Costing, ids: number[]): Promise<{ written: number; problem: string | null }> {
    let written = 0;
    let problem: string | null = null;
    const ops = await costUpdates(c, schema, k, ids);
    for (let i = 0; i < ops.length; i += WRITE_CHUNK) {
      const chunk = ops.slice(i, i + WRITE_CHUNK);
      try {
        await applyBatch(this.deps.pool, schema, null, chunk, undefined, { source: COST_SOURCE });
        written += chunk.length;
      } catch (e) {
        if (!(e instanceof ConflictError) && !(e instanceof WriteError)) throw e;
        for (const op of chunk) {
          const r = await this.writeOne(c, schema, k, op);
          written += r.written;
          problem = r.problem ?? problem;
        }
      }
    }
    return { written, problem };
  }

  private async writeOne(c: pg.ClientBase, schema: LoadedSchema, k: Costing, first: WriteOp & { id: number }): Promise<{ written: number; problem: string | null }> {
    let op: (WriteOp & { id: number }) | undefined = first;
    for (let attempt = 0; op && attempt < 3; attempt++) {
      try {
        await applyBatch(this.deps.pool, schema, null, [op], undefined, { source: COST_SOURCE });
        return { written: 1, problem: null };
      } catch (e) {
        if (e instanceof WriteError) return { written: 0, problem: `${k.logs.type} ${op.id} not costed: ${e.message}` };
        if (!(e instanceof ConflictError)) throw e;
        op = (await costUpdates(c, schema, k, [op.id]))[0];
      }
    }
    return { written: 0, problem: null };
  }
}

/** The types whose events can change a cost: the time log type and every type a rate path passes through. */
function watchedTypes(k: Costing): string[] {
  const out = new Set<string>([k.logs.type]);
  for (const { hops } of k.paths) for (const h of hops.slice(1)) out.add(h.owner);
  return [...out];
}

/** A path as the filter language takes it: no type hint on its last segment (the compared reference carries the type). */
function untypedLast(path: string): string {
  const segments = path.split(".");
  segments[segments.length - 1] = segments[segments.length - 1]!.split(":")[0]!;
  return segments.join(".");
}

/** Queues the live logs matching a filter (every live log without one). */
export async function queueLogs(c: pg.ClientBase | pg.Pool, schema: LoadedSchema, k: Costing, filter: unknown): Promise<number> {
  const p = prepare(schema, { type: k.logs.type, ...(filter !== undefined ? { filter } : {}) });
  const r = await c.query(`INSERT INTO money_pending (log_id) SELECT t.id FROM "${p.type.table}" t WHERE ${p.where.join(" AND ")} ON CONFLICT DO NOTHING`, p.params);
  return r.rowCount ?? 0;
}

/** What the follower reports (`GET /api/money/status`). */
export async function costStatus(db: pg.Pool): Promise<{ pending: number; behind: number; runAt: string | null; problem: string | null }> {
  const r = await db.query(
    `SELECT (SELECT count(*)::int FROM money_pending) AS pending, (SELECT seq FROM journal_counter) - m.seq AS behind, m.run_at, m.problem FROM money_cursor m`,
  );
  const row = r.rows[0];
  return { pending: row.pending, behind: Number(row.behind), runAt: row.run_at ? new Date(row.run_at as string | Date).toISOString() : null, problem: row.problem ?? null };
}
