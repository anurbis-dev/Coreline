// Journal writes (ADR-0007). appendEvents must be the last statement before COMMIT:
// the counter row lock it takes is held until commit, so commit order equals seq order.

import type pg from "pg";

export type EventOp = "create" | "update" | "delete" | "restore" | "schema" | "purge";

export interface NewEvent {
  entityType: string;
  entityId: number;
  op: EventOp;
  projectId: number | null;
  /** { field: [before, after] } */
  changes: Record<string, unknown>;
  /** Why the event was written, when it is not a plain change (ADR-0079): `cascade` for changes another change caused. */
  source?: string;
  /** The automation rule whose action wrote the event (source `automation`, ADR-0087). */
  ruleId?: number;
}

/** Inserts events with consecutive seq numbers; returns the first and last seq. */
export async function appendEvents(client: pg.ClientBase, actorId: number | null, events: readonly NewEvent[]): Promise<{ first: number; last: number }> {
  if (events.length === 0) throw new Error("appendEvents needs at least one event");
  const res = await client.query("UPDATE journal_counter SET seq = seq + $1 RETURNING seq", [events.length]);
  const last = Number(res.rows[0].seq);
  const first = last - events.length + 1;
  await client.query(
    `INSERT INTO events (seq, tx_seq, actor_id, entity_type, entity_id, op, project_id, changes, source, rule_id)
     SELECT $1::bigint + i - 1, $1, $2, e.entity_type, e.entity_id, e.op, e.project_id, e.changes, e.source, e.rule_id
     FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS x(e_json, i),
          jsonb_to_record(e_json) AS e(entity_type text, entity_id bigint, op text, project_id bigint, changes jsonb, source text, rule_id bigint)`,
    [
      first,
      actorId,
      JSON.stringify(
        events.map((e) => ({ entity_type: e.entityType, entity_id: e.entityId, op: e.op, project_id: e.projectId, changes: e.changes, source: e.source ?? null, rule_id: e.ruleId ?? null })),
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

/**
 * Events of one transaction collected from several writers (records, a review, its mirrored notes, ADR-0042) and
 * appended together as the transaction's last step. `after` runs with the event's seq once it is known (a review
 * stamps its rows with it).
 */
export class EventBuffer {
  readonly events: NewEvent[] = [];
  private readonly afters: Array<(seqOf: (i: number) => number) => Promise<void>> = [];

  add(event: NewEvent, after?: (seq: number) => Promise<void>): void {
    const i = this.events.push(event) - 1;
    if (after) this.afters.push((seqOf) => after(seqOf(i)));
  }

  /** Appends the events, runs the `after` steps, and wakes listeners; null when there is nothing to append. */
  async flush(client: pg.ClientBase, actorId: number | null): Promise<{ first: number; last: number } | null> {
    if (this.events.length === 0) return null;
    const seq = await appendEvents(client, actorId, this.events);
    for (const a of this.afters) await a((i) => seq.first + i);
    await notifyEvents(client, seq.last);
    return seq;
  }
}
