// Activity feed (ADR-0021): journal events of a project, a type, or a record, newest first, as the reader may see
// them: events of hidden types or records are left out, and changes are stripped to visible fields.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { queryRecords, QueryError } from "./query.ts";
import { relatedRecords } from "./related.ts";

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
}

const BATCH = 200;
const MAX_BATCHES = 10;

export async function activity(
  pool: pg.Pool,
  access: Access,
  input: { project?: number; type?: string; id?: number; related?: boolean; before?: number; limit?: number },
): Promise<{ events: ActivityEvent[]; nextBefore: number | null; truncated?: boolean }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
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
  const out: ActivityEvent[] = [];
  let before = input.before ?? null;
  let exhausted = false;
  for (let b = 0; b < MAX_BATCHES && out.length < limit; b++) {
    const r = records
      ? // A join on the listed records, so the planner uses the (entity_type, entity_id, seq) index per record.
        await pool.query(
          `SELECT e.seq, e.tx_seq, e.created_at, e.op, e.entity_type, e.entity_id, e.project_id, e.changes, u.id AS uid, u.login, u.name
           FROM unnest($2::text[], $3::bigint[]) AS x(t, i)
           JOIN events e ON e.entity_type = x.t AND e.entity_id = x.i
           LEFT JOIN users u ON u.id = e.actor_id
           WHERE ($1::bigint IS NULL OR e.seq < $1) AND ($4::bigint IS NULL OR e.project_id = $4)
           ORDER BY e.seq DESC LIMIT ${BATCH}`,
          [before, records.types, records.ids, input.project ?? null],
        )
      : await pool.query(
          `SELECT e.seq, e.tx_seq, e.created_at, e.op, e.entity_type, e.entity_id, e.project_id, e.changes, u.id AS uid, u.login, u.name
           FROM events e LEFT JOIN users u ON u.id = e.actor_id
           WHERE e.entity_type NOT LIKE '\\_%'
             AND ($1::bigint IS NULL OR e.project_id = $1) AND ($2::text IS NULL OR e.entity_type = $2) AND ($3::bigint IS NULL OR e.entity_id = $3)
             AND ($4::bigint IS NULL OR e.seq < $4)
           ORDER BY e.seq DESC LIMIT ${BATCH}`,
          [input.project ?? null, input.type ?? null, input.id ?? null, before],
        );
    if (!r.rowCount) {
      exhausted = true;
      break;
    }
    // Which of these records the reader may see now, and how they are named.
    const byType = new Map<string, Set<number>>();
    for (const row of r.rows) if (access.schema.types.has(row.entity_type)) byType.set(row.entity_type, (byType.get(row.entity_type) ?? new Set()).add(Number(row.entity_id)));
    const visible = new Map<string, string | null>();
    for (const [type, ids] of byType) {
      const t = access.schema.types.get(type)!;
      const list = [...ids];
      const res = await queryRecords(pool, access.schema, { type, filter: { field: "id", op: "in", value: list }, includeDeleted: true, limit: list.length }, access);
      for (const rec of res.records) visible.set(`${type}:${rec.id}`, t.displayField ? ((rec.fields[t.displayField] as string | null) ?? null) : null);
    }
    for (const row of r.rows) {
      before = Number(row.seq);
      const key = `${row.entity_type}:${row.entity_id}`;
      if (!visible.has(key)) continue;
      const fields = access.schema.types.get(row.entity_type)!.fields;
      const changes = Object.fromEntries(Object.entries(row.changes as Record<string, unknown>).filter(([k]) => fields.has(k)));
      // An update that only touched hidden fields is left out: even its existence says something.
      if (row.op === "update" && !Object.keys(changes).length) continue;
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
      });
      if (out.length >= limit) break;
    }
    if (out.length >= limit) break;
    if (r.rowCount < BATCH) {
      exhausted = true;
      break;
    }
  }
  // Where to continue: right after the last event looked at (also when a long run of hidden events was skipped).
  return { events: out, nextBefore: exhausted ? null : before, ...(records ? { truncated: records.truncated } : {}) };
}
