// Activity feed (ADR-0021): journal events of a project, a type, or a record, newest first, as the reader may see
// them: events of hidden types or records are left out, and changes are stripped to visible fields.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { queryRecords, QueryError } from "./query.ts";
import { relatedRecords } from "./related.ts";
import { seesPurged } from "./trash-purge.ts";
import { loadSettings } from "../settings.ts";
import { PROJECT_TYPE } from "../meta/meta.ts";
import { noteTypeOf } from "./feeds.ts";
import { clauseOf, clauseSql, NOTE_PART, parseShow, relatedPart, ruleFor, type Clause } from "./feed-rules.ts";

export interface ActivityEvent {
  seq: number;
  tx: number;
  at: string;
  op: string;
  type: string;
  id: number;
  /** The record's display field value, as the reader sees it now. */
  display: string | null;
  project: number | null;
  actor: { id: number; login: string; name: string } | null;
  changes: Record<string, unknown>;
  /**
   * Written by an automation rule on behalf of `actor` (ADR-0087). The rule is named to administrators only: rule
   * names are configuration and may mention fields a reader cannot see.
   */
  automation?: { rule: { key: string; name: string } | null };
}

const BATCH = 200;
const MAX_BATCHES = 10;
/** Journal rows one batch looks at, at most (ADR-0079): rules that match rarely cannot make a call scan far. */
const WINDOW = 2000;

/** The feed rules of one call, resolved (ADR-0079): which clause an event falls under, and its SQL. */
interface Rules {
  of(type: string, id: number): Clause | null;
  sql(params: unknown[]): string;
  notes: boolean;
  /** Nothing can show: the call answers without reading the journal. */
  empty: boolean;
}

/** The project a record belongs to (a project is its own), or null. */
async function projectOf(pool: pg.Pool, access: Access, type: string, id: number): Promise<number | null> {
  if (type === PROJECT_TYPE) return id;
  const t = access.schema.types.get(type);
  if (!t?.projectScoped) return null;
  const r = await pool.query(`SELECT project_id FROM "${t.table}" WHERE id = $1`, [id]);
  return r.rows[0]?.project_id == null ? null : Number(r.rows[0].project_id);
}

/**
 * Resolves the feed rules for a call: a record feed uses its type's rule (own part for the record, related parts for
 * the rest); a project or type feed uses each event's own type's rule.
 */
async function feedRules(pool: pg.Pool, access: Access, input: { project?: number; type?: string; id?: number; show?: string }, records: { types: string[] } | null): Promise<Rules> {
  const settings = await loadSettings(pool);
  const setting = settings["activity.feeds"];
  const noteType = noteTypeOf(settings);
  const show = parseShow(input.show);
  const schema = access.schema;
  // A record feed (with or without its related records) uses the record's rule, in the record's project.
  if (input.type && input.id) {
    const anchor = { type: input.type, id: input.id };
    const rule = ruleFor(setting, anchor.type, input.project ?? (await projectOf(pool, access, anchor.type, anchor.id)));
    const notes = rule.notes !== false && show.has("notes");
    const own = clauseOf(schema.types.get(anchor.type)!, rule, show);
    const byType = new Map<string, Clause | null>();
    for (const t of new Set(records?.types ?? [])) {
      const meta = schema.types.get(t);
      if (!meta) continue;
      const part = t === noteType ? (notes ? NOTE_PART : null) : relatedPart(rule, t);
      byType.set(t, part ? clauseOf(meta, part, show, t === noteType) : null);
    }
    return {
      notes,
      empty: !own && [...byType.values()].every((c) => c === null),
      of: (type, id) => (type === anchor.type && id === anchor.id ? own : (byType.get(type) ?? null)),
      sql: (params) => {
        const or: string[] = [];
        if (own) {
          params.push(anchor.type, anchor.id);
          or.push(`(e.entity_type = $${params.length - 1} AND e.entity_id = $${params.length} AND ${clauseSql(own, params)})`);
        }
        for (const [t, c] of byType) {
          if (!c) continue;
          params.push(t);
          const at = params.length;
          const notAnchor = t === anchor.type ? (params.push(anchor.id), ` AND e.entity_id <> $${params.length}`) : "";
          or.push(`(e.entity_type = $${at}${notAnchor} AND ${clauseSql(c, params)})`);
        }
        return or.length ? `(${or.join(" OR ")})` : "FALSE";
      },
    };
  }
  // A project or type feed: every event under its own type's rule, in the feed's project.
  const project = input.project ?? null;
  const byType = new Map<string, Clause | null>();
  for (const meta of schema.types.values()) {
    if (input.type && meta.key !== input.type) continue;
    const rule = ruleFor(setting, meta.key, project);
    byType.set(meta.key, meta.key === noteType && !input.type ? (show.has("notes") ? clauseOf(meta, rule, show, true) : null) : clauseOf(meta, rule, show));
  }
  return {
    notes: show.has("notes"),
    empty: [...byType.values()].every((c) => c === null),
    of: (type) => byType.get(type) ?? null,
    sql: (params) => {
      const or: string[] = [];
      for (const [t, c] of byType) {
        if (!c) continue;
        params.push(t);
        or.push(`(e.entity_type = $${params.length} AND ${clauseSql(c, params)})`);
      }
      return or.length ? `(${or.join(" OR ")})` : "FALSE";
    },
  };
}

export async function activity(
  pool: pg.Pool,
  access: Access,
  input: {
    project?: number;
    type?: string;
    id?: number;
    related?: boolean;
    before?: number;
    limit?: number;
    /** Only events by this user, of this kind, in [from, to), or that changed this field of `type` (ADR-0068). */
    actor?: number;
    op?: "create" | "update" | "delete" | "restore";
    from?: string;
    to?: string;
    field?: string;
    /** Apply the feed rules (ADR-0079), narrowed by the reader's quick filter `show` (notes,statuses,changes). */
    feed?: boolean;
    show?: string;
    /** Only events of these entity types (ADR-0103 slice 4); a type the reader may not see matches nothing. */
    types?: string[];
  },
): Promise<{ events: ActivityEvent[]; nextBefore: number | null; truncated?: boolean; notes?: boolean }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  // A field's history (ADR-0068): a field of the type that the reader may see; its changes are the only ones returned.
  const field = input.field ?? null;
  if (field !== null && (!input.type || !access.schema.types.get(input.type)?.fields.has(field))) throw new QueryError(`unknown field "${field}"${input.type ? ` on "${input.type}"` : ": give its type"}`);
  // Filters shared by both reads, from parameter n on: actor, op, from, to, field (a key of the event's changes).
  const extra = (n: number) =>
    `AND ($${n}::bigint IS NULL OR e.actor_id = $${n}) AND ($${n + 1}::text IS NULL OR e.op = $${n + 1})
     AND ($${n + 2}::timestamptz IS NULL OR e.created_at >= $${n + 2}) AND ($${n + 3}::timestamptz IS NULL OR e.created_at < $${n + 3})
     AND ($${n + 4}::text IS NULL OR e.changes ? $${n + 4}) AND ($${n + 5}::text[] IS NULL OR e.entity_type = ANY($${n + 5}::text[]))`;
  const types = input.types ? input.types.filter((t) => access.schema.types.has(t)) : null;
  const extraParams = [input.actor ?? null, input.op ?? null, input.from ?? null, input.to ?? null, field, types];
  // With `related`, the record's own events and those of the records linking to it (ADR-0062), as one feed.
  let records: { types: string[]; ids: number[]; truncated: boolean } | null = null;
  if (input.related) {
    if (!input.type || !input.id) throw new QueryError("related needs type and id");
    // Deleted records count: a deleted version's history, and a deleted shot's own page, stay readable.
    const rel = await relatedRecords(pool, access, { type: input.type, id: input.id, includeDeleted: true });
    if (!rel) return { events: [], nextBefore: null, truncated: false };
    const all = [{ type: input.type, id: input.id }, ...rel.records];
    records = { types: all.map((r) => r.type), ids: all.map((r) => r.id), truncated: rel.truncated };
  }
  const rules = input.feed ? await feedRules(pool, access, input, records) : null;
  if (rules?.empty) return { events: [], nextBefore: null, ...(records ? { truncated: records.truncated } : {}), notes: rules.notes };
  const out: ActivityEvent[] = [];
  let before = input.before ?? null;
  let exhausted = false;
  const columns = "e.seq, e.tx_seq, e.created_at, e.op, e.entity_type, e.entity_id, e.project_id, e.changes, e.source, e.rule_id, e.actor_id";
  for (let b = 0; b < MAX_BATCHES && out.length < limit; b++) {
    // A record feed reads the events of its records (a bounded set, through the per-record index) with the rules in
    // the query: one pass, however rarely they match. A project or type feed reads a window of the newest journal rows
    // before the cursor, then the ones the rules show: a rule that matches rarely cannot make it scan the whole
    // journal, and the window's floor says where the next batch continues.
    const params: unknown[] = [];
    let window: string;
    let size: number;
    if (records) {
      params.push(before, records.types, records.ids, input.project ?? null, ...extraParams);
      const shown = rules ? rules.sql(params) : "TRUE";
      size = BATCH;
      // The newest events of each listed record, read backwards through the (entity_type, entity_id, seq) index and
      // cut at a batch each, then merged: a record with a long history costs a batch, not its whole history.
      window = `SELECT e.* FROM unnest($2::text[], $3::bigint[]) AS x(t, i)
         CROSS JOIN LATERAL (
           SELECT ${columns} FROM events e
           WHERE e.entity_type = x.t AND e.entity_id = x.i
             AND ($1::bigint IS NULL OR e.seq < $1) AND ($4::bigint IS NULL OR e.project_id = $4) ${extra(5)} AND ${shown}
           ORDER BY e.seq DESC LIMIT ${size}) e
         ORDER BY e.seq DESC LIMIT ${size}`;
    } else {
      params.push(input.project ?? null, input.type ?? null, input.id ?? null, before, ...extraParams);
      size = rules ? WINDOW : BATCH;
      window = `SELECT ${columns}
         FROM events e
         WHERE e.entity_type NOT LIKE '\\_%'
           AND ($1::bigint IS NULL OR e.project_id = $1) AND ($2::text IS NULL OR e.entity_type = $2) AND ($3::bigint IS NULL OR e.entity_id = $3)
           AND ($4::bigint IS NULL OR e.seq < $4) ${extra(5)}
         ORDER BY e.seq DESC LIMIT ${size}`;
    }
    const shown = rules && !records ? rules.sql(params) : "TRUE";
    const r = await pool.query(
      `WITH w AS MATERIALIZED (${window})
       SELECT m.floor, m.n, x.*, u.id AS uid, u.login, u.name, ar.key AS rule_key, ar.name AS rule_name
       FROM (SELECT min(seq) AS floor, count(*) AS n FROM w) m
       LEFT JOIN LATERAL (SELECT e.* FROM w e WHERE ${shown} ORDER BY e.seq DESC LIMIT ${BATCH}) x ON TRUE
       LEFT JOIN users u ON u.id = x.actor_id
       LEFT JOIN automation_rules ar ON ar.id = x.rule_id
       ORDER BY x.seq DESC`,
      params,
    );
    const scanned = Number(r.rows[0]?.n ?? 0);
    const rows = r.rows.filter((row) => row.seq !== null);
    if (!scanned) {
      exhausted = true;
      break;
    }
    // Which of these records the reader may see now, and how they are named.
    const byType = new Map<string, Set<number>>();
    for (const row of rows) if (access.schema.types.has(row.entity_type)) byType.set(row.entity_type, (byType.get(row.entity_type) ?? new Set()).add(Number(row.entity_id)));
    const visible = new Map<string, string | null>();
    for (const [type, ids] of byType) {
      const t = access.schema.types.get(type)!;
      const list = [...ids];
      const res = await queryRecords(pool, access.schema, { type, filter: { field: "id", op: "in", value: list }, includeDeleted: true, limit: list.length }, access);
      for (const rec of res.records) visible.set(`${type}:${rec.id}`, t.displayField ? ((rec.fields[t.displayField] as string | null) ?? null) : null);
      // Records deleted permanently keep their history (ADR-0081): shown to readers with unconditional view of the
      // type, named by the value their purge event kept (the display field only when the reader may see it).
      const gone = list.filter((id) => !visible.has(`${type}:${id}`));
      if (gone.length && seesPurged(access, type)) {
        const p = await pool.query(
          "SELECT DISTINCT ON (entity_id) entity_id, changes FROM events WHERE entity_type = $1 AND entity_id = ANY($2::bigint[]) AND op = 'purge' ORDER BY entity_id, seq DESC",
          [type, gone],
        );
        for (const row of p.rows) {
          const name = t.displayField && t.fields.has(t.displayField) ? ((row.changes as Record<string, [unknown, unknown]>)[t.displayField]?.[0] ?? null) : null;
          visible.set(`${type}:${row.entity_id}`, name == null ? null : String(name));
        }
      }
    }
    let stopped = false;
    for (const row of rows) {
      before = Number(row.seq);
      const key = `${row.entity_type}:${row.entity_id}`;
      if (!visible.has(key)) continue;
      const fields = access.schema.types.get(row.entity_type)!.fields;
      // Under rules, an update's changes are cut to the keys its clause shows (a status change without its timestamps).
      const clause = rules ? rules.of(row.entity_type, Number(row.entity_id)) : null;
      const shownKeys = clause && row.op === "update" ? new Set(clause.keys) : null;
      const changes = Object.fromEntries(
        Object.entries(row.changes as Record<string, unknown>).filter(([k]) => fields.has(k) && (field === null || k === field) && (shownKeys === null || shownKeys.has(k))),
      );
      // An update that only touched hidden fields is left out: even its existence says something. With a field, any
      // event that names it only where the reader may not see it is left out too (a related type's hidden field of
      // the same key), so not even "it had a value" shows (rule 3).
      if ((row.op === "update" || field !== null) && !Object.keys(changes).length) continue;
      out.push({
        seq: Number(row.seq),
        tx: Number(row.tx_seq),
        at: String(row.created_at),
        op: row.op,
        type: row.entity_type,
        id: Number(row.entity_id),
        display: visible.get(key) ?? null,
        project: row.project_id === null ? null : Number(row.project_id),
        actor: row.uid ? { id: Number(row.uid), login: row.login, name: row.name } : null,
        changes,
        ...(row.source === "automation" ? { automation: { rule: access.admin && row.rule_key ? { key: row.rule_key as string, name: row.rule_name as string } : null } } : {}),
      });
      if (out.length >= limit) {
        stopped = true;
        break;
      }
    }
    if (stopped) break;
    // Fewer matches than a batch: the whole window was looked at, so the next batch starts below its floor.
    if (rows.length < BATCH) before = Number(r.rows[0].floor);
    if (rows.length < BATCH && scanned < size) {
      exhausted = true;
      break;
    }
  }
  // Where to continue: right after the last event looked at (also when a long run of hidden events was skipped).
  return { events: out, nextBefore: exhausted ? null : before, ...(records ? { truncated: records.truncated } : {}), ...(rules ? { notes: rules.notes } : {}) };
}
