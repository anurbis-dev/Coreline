// Status rollups (ADR-0058): a status or choice field suggested from the records that link to its record ("all tasks
// final → final"). A rule is a field setting (`settings.rollup`), so it is data. The suggestion is read-time and
// permission-aware; with `auto`, a follower of the journal writes it, as the server, through the journaled path.

import pg from "pg";
import { isEntityRef, type FieldDef } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { SchemaCache } from "../api/schema-cache.ts";
import { fieldValueExpr, linkExpressions } from "../filter/compile.ts";
import type { EntityTypeMeta, LoadedSchema } from "../meta/meta.ts";
import { prepare } from "../data/query.ts";
import { applyBatch, ConflictError, WriteError, type WriteOp } from "../data/write.ts";

export { isRollupShape, type RollupRule } from "./rollup-rule.ts";
import { isRollupShape, type RollupRule } from "./rollup-rule.ts";

/** What is wrong with a rule for this field on this schema, or null. */
export function rollupProblem(schema: LoadedSchema, parentType: string, parent: FieldDef, r: RollupRule): string | null {
  if (parent.type !== "status" && parent.type !== "enum") return "rollups apply to status and choice fields";
  // Query fields (ADR-0070) are computed: a rollup can neither suggest a value for one nor read one.
  if (parent.computed) return "a query field is computed; it takes no rollup";
  const child = schema.types.get(r.type);
  if (!child) return `unknown entity type "${r.type}"`;
  const via = child.fields.get(r.via);
  if (!via || (via.def.type !== "entity" && via.def.type !== "multi_entity") || !via.def.targets?.includes(parentType)) return `"${r.type}.${r.via}" is not a link to "${parentType}"`;
  if (via.def.computed) return `"${r.type}.${r.via}" is a computed link; rollups go through stored links`;
  const field = child.fields.get(r.field);
  if (!field || (field.def.type !== "status" && field.def.type !== "enum")) return `"${r.type}.${r.field}" is not a status or choice field`;
  if (field.def.computed) return `"${r.type}.${r.field}" is a computed field; rollups read stored fields`;
  for (const rule of r.rules) for (const v of [...(rule.all ?? []), ...(rule.any ?? [])]) if (!field.def.values?.includes(v)) return `"${v}" is not a value of "${r.type}.${r.field}"`;
  for (const v of [...r.rules.map((x) => x.then), ...(r.else ? [r.else] : [])]) if (!parent.values?.includes(v)) return `"${v}" is not a value of "${parentType}.${parent.key}"`;
  return null;
}

/** The suggestion for one record's linked values (counts per value, "" for empty), or null with nothing linked. */
export function suggest(r: RollupRule, counts: ReadonlyMap<string, number>): string | null {
  const present = [...counts].filter(([, n]) => n > 0);
  if (!present.length) return null;
  for (const rule of r.rules) {
    if (rule.all && present.every(([v]) => rule.all!.includes(v))) return rule.then;
    if (rule.any && present.some(([v]) => rule.any!.includes(v))) return rule.then;
  }
  return r.else ?? null;
}

/** The rollup rule of a field, if it has a valid one on this schema. */
export function ruleOf(schema: LoadedSchema, type: string, field: string): RollupRule | null {
  const f = schema.types.get(type)?.fields.get(field);
  const r = f?.settings.rollup;
  return f && isRollupShape(r) && rollupProblem(schema, type, f.def, r) === null ? r : null;
}

/**
 * Counts of the rule's field among the records linking to each parent: through the reader's permissions with an
 * access, every live record without one (the follower, whose written value is shared).
 */
export async function linkedCounts(db: pg.Pool | pg.ClientBase, schema: LoadedSchema, parentType: string, r: RollupRule, ids: number[], access?: Access): Promise<Map<number, Map<string, number>>> {
  const out = new Map<number, Map<string, number>>(ids.map((id) => [id, new Map()]));
  if (!ids.length) return out;
  const child = schema.types.get(r.type)!;
  const via = child.fields.get(r.via)!.def;
  const field = child.fields.get(r.field)!.def;
  const base = prepare(schema, { type: r.type }, access);
  const params = [...base.params, ids, parentType];
  const idsParam = `$${base.params.length + 1}::bigint[]`;
  const typeParam = `$${base.params.length + 2}::text`;
  let from = `"${child.table}" t`;
  let parent: string;
  let linkWhere: string;
  if (via.type === "entity") {
    const link = linkExpressions(schema.storage, "t", r.type, via);
    parent = link.id;
    linkWhere = `${link.id} = ANY(${idsParam})${link.type ? ` AND ${link.type} = ${typeParam}` : ` AND ${typeParam} IS NOT NULL`}`;
  } else {
    const list = fieldValueExpr(schema.storage, "t", r.type, via).expr;
    from += ` CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) AS e(link)`;
    parent = `(e.link->>'id')::bigint`;
    linkWhere = `${parent} = ANY(${idsParam}) AND (e.link->>'type') = ${typeParam}`;
  }
  const value = fieldValueExpr(schema.storage, "t", r.type, field).expr;
  const res = await db.query(`SELECT ${parent} AS p, ${value} AS v, count(*)::int AS n FROM ${from} WHERE ${[...base.where, linkWhere].join(" AND ")} GROUP BY 1, 2`, params);
  for (const row of res.rows) out.get(Number(row.p))?.set(row.v === null ? "" : String(row.v), row.n);
  return out;
}

const CURSOR_BATCH = 2000;
const POLL_MS = 5_000;

export interface RollupFollowerDeps {
  pool: pg.Pool;
  schemas: SchemaCache;
  /** Set to listen for journal events; without it the follower runs on its timer or when asked (tests). */
  databaseUrl?: string;
}

/**
 * Follows the journal and writes `auto` rollups (ADR-0058). Its cursor row is locked while a batch is processed, so
 * several server processes never write twice; a process that finds the row locked leaves the work to the holder.
 */
export class RollupFollower {
  private readonly deps: RollupFollowerDeps;
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> = Promise.resolve();
  private busy = false;
  private again = false;
  private closed = false;

  constructor(deps: RollupFollowerDeps) {
    this.deps = deps;
  }

  async start(): Promise<void> {
    if (this.deps.databaseUrl) {
      this.listener = new pg.Client({ connectionString: this.deps.databaseUrl });
      await this.listener.connect();
      this.listener.on("notification", () => this.schedule());
      this.listener.on("error", () => {
        // Connection lost: the timer keeps rollups flowing until the process restarts.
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
        await this.runOnce().catch((e: unknown) => console.error("rollups failed", e));
      } while (this.again && !this.closed);
      this.busy = false;
    })();
  }

  /** Processes the journal after the cursor; returns the number of records written. Its own writes come round once. */
  async runOnce(): Promise<number> {
    let total = 0;
    for (let round = 0; round < 50; round++) {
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
      const cur = await c.query("SELECT seq FROM rollup_cursor FOR UPDATE SKIP LOCKED");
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
      const schema = await this.deps.schemas.get();
      const rules = autoRules(schema);
      let written = 0;
      let next = upto;
      let more = false;
      if (rules.length) {
        const childTypes = [...new Set(rules.map((x) => x.rule.type))];
        const r = await c.query(
          `SELECT seq, entity_type, entity_id, changes FROM events WHERE seq > $1 AND seq <= $2 AND entity_type = ANY($3) ORDER BY seq LIMIT ${CURSOR_BATCH}`,
          [from, upto, childTypes],
        );
        more = r.rowCount === CURSOR_BATCH;
        if (more) next = Number(r.rows[r.rows.length - 1].seq);
        written = await this.apply(schema, rules, r.rows as Array<{ entity_type: string; entity_id: string; changes: Record<string, unknown> }>);
      }
      // Its own writes are events of the parent types: they come round in a later batch, where they matter only when
      // a parent type is itself the linked type of another rollup (task → shot → sequence).
      await c.query("UPDATE rollup_cursor SET seq = $1", [next]);
      await c.query("COMMIT");
      return { written, more: more || next < upto };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** The parents touched by these events, recomputed and written where the value differs. */
  private async apply(schema: LoadedSchema, rules: AutoRule[], events: Array<{ entity_type: string; entity_id: string; changes: Record<string, unknown> }>): Promise<number> {
    let written = 0;
    for (const { parentType, field, rule } of rules) {
      const relevant = events.filter((e) => e.entity_type === rule.type);
      if (!relevant.length) continue;
      const child = schema.types.get(rule.type)!;
      const parents = new Set<number>();
      // Before: the link a change moved away from. After: the record's current link (also after a delete or restore).
      for (const e of relevant) {
        const change = e.changes?.[rule.via];
        if (Array.isArray(change)) for (const v of [change[0]].flat()) if (isEntityRef(v) && v.type === parentType) parents.add(v.id);
      }
      const current = await currentLinks(this.deps.pool, child, rule.via, relevant.map((e) => Number(e.entity_id)));
      for (const v of current) if (isEntityRef(v) && v.type === parentType) parents.add(v.id);
      if (!parents.size) continue;
      const ids = [...parents];
      const ops = await this.updates(schema, parentType, field, rule, ids);
      for (let i = 0; i < ops.length; i += 200) {
        const chunk = ops.slice(i, i + 200);
        try {
          await applyBatch(this.deps.pool, schema, null, chunk);
          written += chunk.length;
        } catch (e) {
          if (!(e instanceof ConflictError) && !(e instanceof WriteError)) throw e;
          // One parent changed meanwhile, or refuses the value: each alone, so the others are written.
          for (const op of chunk) written += await this.writeOne(schema, parentType, field, rule, op);
        }
      }
    }
    return written;
  }

  /** The updates that make these parents' fields match their suggestions, read at their current versions. */
  private async updates(schema: LoadedSchema, parentType: string, field: string, rule: RollupRule, ids: number[]): Promise<Array<WriteOp & { id: number }>> {
    const counts = await linkedCounts(this.deps.pool, schema, parentType, rule, ids);
    const parentMeta = schema.types.get(parentType)!;
    const rows = await this.deps.pool.query(`SELECT id, version, ${valueSelect(schema, parentMeta, field)} AS v FROM "${parentMeta.table}" t WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`, [ids]);
    const ops: Array<WriteOp & { id: number }> = [];
    for (const row of rows.rows) {
      const value = suggest(rule, counts.get(Number(row.id)) ?? new Map());
      if (value === null || value === (row.v ?? null)) continue;
      ops.push({ op: "update", type: parentType, id: Number(row.id), version: Number(row.version), fields: { [field]: value } });
    }
    return ops;
  }

  /**
   * One parent's update. A version conflict (someone edited the parent meanwhile, any field) reads it again and
   * recomputes, a few times; a refused value (the field switched off in its project, ADR-0031) is logged and skipped,
   * so one record never stops the follower.
   */
  private async writeOne(schema: LoadedSchema, parentType: string, field: string, rule: RollupRule, first: WriteOp & { id: number }): Promise<number> {
    let op: (WriteOp & { id: number }) | undefined = first;
    for (let attempt = 0; op && attempt < 3; attempt++) {
      try {
        await applyBatch(this.deps.pool, schema, null, [op]);
        return 1;
      } catch (e) {
        if (e instanceof WriteError) {
          console.warn(`rollup of ${parentType} ${op.id}.${field} not written: ${e.message}`);
          return 0;
        }
        if (!(e instanceof ConflictError)) throw e;
        op = (await this.updates(schema, parentType, field, rule, [op.id]))[0];
      }
    }
    return 0;
  }
}

interface AutoRule {
  parentType: string;
  field: string;
  rule: RollupRule;
}

const warned = new Set<string>();

/** Every valid rollup rule with `auto` on this schema; one a later schema change broke is skipped, with a warning. */
function autoRules(schema: LoadedSchema): AutoRule[] {
  const out: AutoRule[] = [];
  for (const t of schema.types.values())
    for (const f of t.fields.values()) {
      const r = f.settings.rollup;
      if (!isRollupShape(r) || !r.auto) continue;
      const problem = rollupProblem(schema, t.key, f.def, r);
      if (problem === null) {
        out.push({ parentType: t.key, field: f.def.key, rule: r });
        // Superseded by automation rules (ADR-0087); said once per process and field.
        if (!warned.has(`auto:${t.key}.${f.def.key}`)) {
          warned.add(`auto:${t.key}.${f.def.key}`);
          console.warn(`rollup of ${t.key}.${f.def.key} is written by the older follower; convert it with "coreline automation from-rollup ${t.key} ${f.def.key}" (ADR-0087)`);
        }
      } else if (!warned.has(`${schema.version}:${t.key}.${f.def.key}`)) {
        warned.add(`${schema.version}:${t.key}.${f.def.key}`);
        console.warn(`rollup of ${t.key}.${f.def.key} is off: ${problem}`);
      }
    }
  return out;
}

/** The link values of some records, deleted ones included (a deleted task leaves its shot's rollup to recompute). */
async function currentLinks(db: pg.Pool, type: EntityTypeMeta, via: string, ids: number[]): Promise<unknown[]> {
  const f = type.fields.get(via)!;
  const s = f.storage;
  const select =
    f.def.type === "entity"
      ? s.kind === "column"
        ? `jsonb_build_object('type', ${s.typeColumn ? `"${s.typeColumn}"` : `'${(f.def.targets?.[0] ?? "").replace(/'/g, "")}'`}, 'id', "${s.column}")`
        : `data->'${via}'`
      : s.kind === "column"
        ? `"${s.column}"`
        : `data->'${via}'`;
  const r = await db.query(`SELECT ${select} AS v FROM "${type.table}" WHERE id = ANY($1::bigint[])`, [ids]);
  return r.rows.flatMap((x) => (Array.isArray(x.v) ? x.v : [x.v]));
}

function valueSelect(schema: LoadedSchema, type: EntityTypeMeta, field: string): string {
  return fieldValueExpr(schema.storage, "t", type.key, type.fields.get(field)!.def).expr;
}
