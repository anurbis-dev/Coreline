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
  /** What wrote it besides the actor: `automation` (with the rule, ADR-0087), `cascade`, … ; null for the actor's own write. */
  source: string | null;
  rule: { key: string; name: string } | null;
}

export interface JournalFilter {
  /** `next` of the previous page, or a plain seq: events before it. */
  before?: string;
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

/** Bad input the request schema cannot catch (an impossible time, a malformed cursor): 400. */
export class JournalError extends Error {}

export const JOURNAL_DEFAULT_LIMIT = 100;
export const JOURNAL_MAX_LIMIT = 500;

/** A cursor: a plain seq, or "<event time with microseconds>|<seq>" on time-filtered pages. */
const CURSOR_RE = /^(?:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|)?(\d{1,16})$/;

/** PostgreSQL's "out of range" and "invalid datetime" errors, for values that slipped past the checks. */
const BAD_VALUE_CODES = new Set(["22003", "22007", "22008"]);

/**
 * One page of the journal, newest first. Every filter is a condition on an indexed column: seq (primary key), actor
 * (events_actor_seq), type and id (events_entity), project (events_project_seq). With `from` or `to`, pages are
 * ordered by event time, then seq, and read from events_created_seq: ordered by seq alone, PostgreSQL would read
 * every newer event backwards to reach an old window. Time order can differ from seq order by the length of a
 * transaction (an event's time is its transaction's start). `op` alone scans the table for a rare operation (about
 * 70 ms at 2M events), which is fine for an admin page.
 * `next` is the cursor to pass as `before` for the following page, or null on the last one.
 */
export async function journalPage(pool: pg.Pool, input: JournalFilter): Promise<{ events: JournalEntry[]; next: string | null }> {
  const limit = Math.min(Math.max(input.limit ?? JOURNAL_DEFAULT_LIMIT, 1), JOURNAL_MAX_LIMIT);
  const byTime = input.from !== undefined || input.to !== undefined;
  for (const [name, value] of [["from", input.from], ["to", input.to]] as const) {
    // The request schema checks the format; PostgreSQL has no year 0, and Date.parse rejects impossible dates.
    if (value !== undefined && (Number(value.slice(0, 4)) < 1 || Number.isNaN(Date.parse(value)))) throw new JournalError(`${name} is not a valid time`);
  }
  const where: string[] = [];
  const params: unknown[] = [];
  const p = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (input.before !== undefined) {
    const m = CURSOR_RE.exec(input.before);
    const seq = m ? Number(m[2]) : NaN;
    if (!m || !Number.isSafeInteger(seq) || (m[1] && Number.isNaN(Date.parse(m[1])))) throw new JournalError("before is not a cursor from this list");
    if (m[1] && byTime) where.push(`(e.created_at, e.seq) < (${p(m[1])}::timestamptz, ${p(seq)}::bigint)`);
    else where.push(`e.seq < ${p(seq)}`);
  }
  if (input.actor !== undefined) where.push(`e.actor_id = ${p(input.actor)}`);
  if (input.type !== undefined) where.push(`e.entity_type = ${p(input.type)}`);
  if (input.id !== undefined) where.push(`e.entity_id = ${p(input.id)}`);
  if (input.project !== undefined) where.push(`e.project_id = ${p(input.project)}`);
  if (input.op !== undefined) where.push(`e.op = ${p(input.op)}`);
  if (input.from !== undefined) where.push(`e.created_at >= ${p(input.from)}::timestamptz`);
  if (input.to !== undefined) where.push(`e.created_at < ${p(input.to)}::timestamptz`);
  let r: pg.QueryResult;
  try {
    r = await pool.query(
      `SELECT e.seq, e.tx_seq, e.created_at, e.entity_type, e.entity_id, e.op, e.project_id, e.changes, e.source, u.id AS uid, u.login, u.name,
              ar.key AS rule_key, ar.name AS rule_name,
              to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
       FROM events e LEFT JOIN users u ON u.id = e.actor_id LEFT JOIN automation_rules ar ON ar.id = e.rule_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY ${byTime ? "e.created_at DESC, e.seq DESC" : "e.seq DESC"} LIMIT ${p(limit + 1)}`,
      params,
    );
  } catch (e) {
    if (BAD_VALUE_CODES.has((e as { code?: string }).code ?? "")) throw new JournalError((e as Error).message);
    throw e;
  }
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
    source: row.source ?? null,
    rule: row.rule_key ? { key: row.rule_key, name: row.rule_name } : null,
  }));
  const last = rows[rows.length - 1];
  const next = r.rows.length > limit && last ? (byTime ? `${last.cursor_at}|${Number(last.seq)}` : String(Number(last.seq))) : null;
  return { events, next };
}
