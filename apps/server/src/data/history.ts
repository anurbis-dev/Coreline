// Change history of one record, read from the journal (roadmap M2 "audit from the event journal").
// The reader sees history only for records they may view, and only for fields they may view.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { queryRecords } from "./query.ts";

export interface HistoryEntry {
  seq: number;
  at: string;
  op: string;
  actor: { id: number; login: string; name: string } | null;
  /** { field: [before, after] }, only fields the reader may see */
  changes: Record<string, unknown>;
}

export const MAX_HISTORY = 200;

/** Newest first. Returns null when the record does not exist or the reader may not see it. */
export async function recordHistory(
  pool: pg.Pool,
  schema: LoadedSchema,
  input: { type: string; id: number; limit?: number; beforeSeq?: number },
  access?: Access,
): Promise<HistoryEntry[] | null> {
  const visible = await queryRecords(pool, schema, { type: input.type, filter: { field: "id", op: "is", value: input.id }, includeDeleted: true, limit: 1 }, access);
  if (visible.records.length === 0) return null;
  const fields = (access?.schema ?? schema).types.get(input.type)!.fields;
  const limit = Math.min(Math.max(input.limit ?? 50, 1), MAX_HISTORY);
  const r = await pool.query(
    `SELECT e.seq, e.created_at, e.op, e.changes, u.id AS user_id, u.login, u.name
     FROM events e LEFT JOIN users u ON u.id = e.actor_id
     WHERE e.entity_type = $1 AND e.entity_id = $2 AND ($3::bigint IS NULL OR e.seq < $3)
     ORDER BY e.seq DESC LIMIT $4`,
    [input.type, input.id, input.beforeSeq ?? null, limit],
  );
  const entries: HistoryEntry[] = r.rows.map((row) => ({
    seq: row.seq,
    at: row.created_at,
    op: row.op,
    actor: row.user_id ? { id: row.user_id, login: row.login, name: row.name } : null,
    changes: Object.fromEntries(Object.entries(row.changes as Record<string, unknown>).filter(([k]) => fields.has(k))),
  }));
  // An update that only touched hidden fields is left out: even its existence says something.
  return entries.filter((e) => e.op !== "update" || Object.keys(e.changes).length > 0);
}
