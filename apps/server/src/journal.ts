// Journal writes (ADR-0007). appendEvents must be the last statement before COMMIT:
// the counter row lock it takes is held until commit, so commit order equals seq order.

import type pg from "pg";

export type EventOp = "create" | "update" | "delete" | "restore" | "schema";

export interface NewEvent {
  entityType: string;
  entityId: number;
  op: EventOp;
  projectId: number | null;
  /** { field: [before, after] } */
  changes: Record<string, unknown>;
}

/** Inserts events with consecutive seq numbers; returns the first and last seq. */
export async function appendEvents(client: pg.ClientBase, actorId: number | null, events: readonly NewEvent[]): Promise<{ first: number; last: number }> {
  if (events.length === 0) throw new Error("appendEvents needs at least one event");
  const res = await client.query("UPDATE journal_counter SET seq = seq + $1 RETURNING seq", [events.length]);
  const last = Number(res.rows[0].seq);
  const first = last - events.length + 1;
  await client.query(
    `INSERT INTO events (seq, tx_seq, actor_id, entity_type, entity_id, op, project_id, changes)
     SELECT $1::bigint + i - 1, $1, $2, e.entity_type, e.entity_id, e.op, e.project_id, e.changes
     FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS x(e_json, i),
          jsonb_to_record(e_json) AS e(entity_type text, entity_id bigint, op text, project_id bigint, changes jsonb)`,
    [
      first,
      actorId,
      JSON.stringify(
        events.map((e) => ({ entity_type: e.entityType, entity_id: e.entityId, op: e.op, project_id: e.projectId, changes: e.changes })),
      ),
    ],
  );
  return { first, last };
}

/** Wakes realtime listeners after commit (M3). */
export async function notifyEvents(client: pg.ClientBase, lastSeq: number): Promise<void> {
  await client.query("SELECT pg_notify('events', $1)", [String(lastSeq)]);
}

export async function inTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
