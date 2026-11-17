// The journal audit view (ADR-0009 "Audit"): every journal event, newest first, filtered by actor, record, project,
// operation, and time. Administrators only for now, so events and changes are returned as stored, system events
// (`_schema`, `_settings`, `_pipeline`, `_member`, `_view`, `_follow`) included, and retired types and fields too.

import type pg from "pg";

export interface JournalEntry {
  seq: number;
  tx: number;
  at: string;
  actor: { id: number; login: string; name: string } | null;
  entityType: string;
  entityId: number;
  op: string;
  projectId: number | null;
  /** As stored: { field: [before, after] } for records, free-form for system events. */
  changes: Record<string, unknown>;
}

export interface JournalFilter {
  before?: number;
  limit?: number;
  actor?: number;
  type?: string;
  id?: number;
  project?: number;
  op?: string;
  /** ISO timestamps on the event time: `from` inclusive, `to` exclusive. */
  from?: string;
  to?: string;
}

export const JOURNAL_DEFAULT_LIMIT = 100;
export const JOURNAL_MAX_LIMIT = 500;

/**
 * One page of the journal. Every filter is a plain condition on an indexed column: seq (primary key), actor
 * (events_actor_seq), type and id (events_entity), project (events_project_seq), time (events_created_at). Only `to`
 * without `from` reads the newer events backwards on the primary key, and `op` alone scans for rare operations.
 * `next` is the `before` value of the following page, or null on the last one.
 */
export async function journalPage(pool: pg.Pool, input: JournalFilter): Promise<{ events: JournalEntry[]; next: number | null }> {
  const limit = Math.min(Math.max(input.limit ?? JOURNAL_DEFAULT_LIMIT, 1), JOURNAL_MAX_LIMIT);
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (input.before !== undefined) add("e.seq < ?", input.before);
  if (input.actor !== undefined) add("e.actor_id = ?", input.actor);
  if (input.type !== undefined) add("e.entity_type = ?", input.type);
  if (input.id !== undefined) add("e.entity_id = ?", input.id);
  if (input.project !== undefined) add("e.project_id = ?", input.project);
  if (input.op !== undefined) add("e.op = ?", input.op);
  if (input.from !== undefined) add("e.created_at >= ?::timestamptz", input.from);
  if (input.to !== undefined) add("e.created_at < ?::timestamptz", input.to);
  params.push(limit + 1);
  const r = await pool.query(
    `SELECT e.seq, e.tx_seq, e.created_at, e.entity_type, e.entity_id, e.op, e.project_id, e.changes, u.id AS uid, u.login, u.name
     FROM events e LEFT JOIN users u ON u.id = e.actor_id
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY e.seq DESC LIMIT $${params.length}`,
    params,
  );
  const rows = r.rows.slice(0, limit);
  const events: JournalEntry[] = rows.map((row) => ({
    seq: Number(row.seq),
    tx: Number(row.tx_seq),
    at: new Date(row.created_at).toISOString(),
    actor: row.uid === null ? null : { id: Number(row.uid), login: row.login, name: row.name },
    entityType: row.entity_type,
    entityId: Number(row.entity_id),
    op: row.op,
    projectId: row.project_id === null ? null : Number(row.project_id),
    changes: row.changes ?? {},
  }));
  return { events, next: r.rows.length > limit ? events[events.length - 1]!.seq : null };
}
