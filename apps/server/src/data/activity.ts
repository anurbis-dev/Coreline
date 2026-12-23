// Activity feed (ADR-0021): journal events of a project, a type, or a record, newest first, as the reader may see
// them: events of hidden types or records are left out, and changes are stripped to visible fields.

import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { queryRecords, QueryError } from "./query.ts";
import { relatedRecords } from "./related.ts";
import { seesPurged } from "./trash-purge.ts";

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
  input: {
    project?: number;
    type?: string;
    id?: number;
    related?: boolean;
    before?: number;
    limit?: number;
    /** Only events by this user, of this kind, in [from, to), or that changed this field of `type` (ADR-0068). */
    actor?: number;
    op?: "create" | "update" | "delete" | "restore" | "purge";
    from?: string;
    to?: string;
    field?: string;
  },
): Promise<{
  events: ActivityEvent[];
  nextBefore: number | null;
  truncated?: boolean;
}> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  // A field's history (ADR-0068): a field of the type that the reader may see; its changes are the only ones returned.
  const field = input.field ?? null;
  if (
    field !== null &&
    (!input.type || !access.schema.types.get(input.type)?.fields.has(field))
  )
    throw new QueryError(
      `unknown field "${field}"${input.type ? ` on "${input.type}"` : ": give its type"}`,
    );
  // Filters shared by both reads, from parameter n on: actor, op, from, to, field (a key of the event's changes).
  const extra = (n: number) =>
    `AND ($${n}::bigint IS NULL OR e.actor_id = $${n}) AND ($${n + 1}::text IS NULL OR e.op = $${n + 1})
     AND ($${n + 2}::timestamptz IS NULL OR e.created_at >= $${n + 2}) AND ($${n + 3}::timestamptz IS NULL OR e.created_at < $${n + 3})
     AND ($${n + 4}::text IS NULL OR e.changes ? $${n + 4})`;
  const extraParams = [
    input.actor ?? null,
    input.op ?? null,
    input.from ?? null,
    input.to ?? null,
    field,
  ];
  // With `related`, the record's own events and those of the records linking to it (ADR-0062), as one feed.
  let records: { types: string[]; ids: number[]; truncated: boolean } | null =
    null;
  if (input.related) {
    if (!input.type || !input.id)
      throw new QueryError("related needs type and id");
    // Deleted records count: a deleted version's history, and a deleted shot's own page, stay readable.
    const rel = await relatedRecords(pool, access, {
      type: input.type,
      id: input.id,
      includeDeleted: true,
    });
    if (!rel) return { events: [], nextBefore: null, truncated: false };
    const all = [{ type: input.type, id: input.id }, ...rel.records];
    records = {
      types: all.map((r) => r.type),
      ids: all.map((r) => r.id),
      truncated: rel.truncated,
    };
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
           WHERE ($1::bigint IS NULL OR e.seq < $1) AND ($4::bigint IS NULL OR e.project_id = $4) ${extra(5)}
           ORDER BY e.seq DESC LIMIT ${BATCH}`,
          [
            before,
            records.types,
            records.ids,
            input.project ?? null,
            ...extraParams,
          ],
        )
      : await pool.query(
          `SELECT e.seq, e.tx_seq, e.created_at, e.op, e.entity_type, e.entity_id, e.project_id, e.changes, u.id AS uid, u.login, u.name
           FROM events e LEFT JOIN users u ON u.id = e.actor_id
           WHERE e.entity_type NOT LIKE '\\_%'
             AND ($1::bigint IS NULL OR e.project_id = $1) AND ($2::text IS NULL OR e.entity_type = $2) AND ($3::bigint IS NULL OR e.entity_id = $3)
             AND ($4::bigint IS NULL OR e.seq < $4) ${extra(5)}
           ORDER BY e.seq DESC LIMIT ${BATCH}`,
          [
            input.project ?? null,
            input.type ?? null,
            input.id ?? null,
            before,
            ...extraParams,
          ],
        );
    if (!r.rowCount) {
      exhausted = true;
      break;
    }
    // Which of these records the reader may see now, and how they are named.
    const byType = new Map<string, Set<number>>();
    for (const row of r.rows)
      if (access.schema.types.has(row.entity_type))
        byType.set(
          row.entity_type,
          (byType.get(row.entity_type) ?? new Set()).add(Number(row.entity_id)),
        );
    const visible = new Map<string, string | null>();
    for (const [type, ids] of byType) {
      const t = access.schema.types.get(type)!;
      const list = [...ids];
      const res = await queryRecords(
        pool,
        access.schema,
        {
          type,
          filter: { field: "id", op: "in", value: list },
          includeDeleted: true,
          limit: list.length,
        },
        access,
      );
      for (const rec of res.records)
        visible.set(
          `${type}:${rec.id}`,
          t.displayField
            ? ((rec.fields[t.displayField] as string | null) ?? null)
            : null,
        );
      // Records deleted permanently keep their history (ADR-0078): shown to readers with unconditional view of the
      // type, named by the value their purge event kept (the display field only when the reader may see it).
      const gone = list.filter((id) => !visible.has(`${type}:${id}`));
      if (gone.length && seesPurged(access, type)) {
        const p = await pool.query(
          "SELECT DISTINCT ON (entity_id) entity_id, changes FROM events WHERE entity_type = $1 AND entity_id = ANY($2::bigint[]) AND op = 'purge' ORDER BY entity_id, seq DESC",
          [type, gone],
        );
        for (const row of p.rows) {
          const name =
            t.displayField && t.fields.has(t.displayField)
              ? ((row.changes as Record<string, [unknown, unknown]>)[
                  t.displayField
                ]?.[0] ?? null)
              : null;
          visible.set(
            `${type}:${row.entity_id}`,
            typeof name === "string"
              ? name
              : name == null
                ? null
                : String(name),
          );
        }
      }
    }
    for (const row of r.rows) {
      before = Number(row.seq);
      const key = `${row.entity_type}:${row.entity_id}`;
      if (!visible.has(key)) continue;
      const fields = access.schema.types.get(row.entity_type)!.fields;
      const changes = Object.fromEntries(
        Object.entries(row.changes as Record<string, unknown>).filter(
          ([k]) => fields.has(k) && (field === null || k === field),
        ),
      );
      // An update that only touched hidden fields is left out: even its existence says something. With a field, any
      // event that names it only where the reader may not see it is left out too (a related type's hidden field of
      // the same key), so not even "it had a value" shows (rule 3).
      if (
        (row.op === "update" || field !== null) &&
        !Object.keys(changes).length
      )
        continue;
      out.push({
        seq: Number(row.seq),
        tx: Number(row.tx_seq),
        at: String(row.created_at),
        op: row.op,
        type: row.entity_type,
        id: Number(row.entity_id),
        display: visible.get(key) ?? null,
        project: row.project_id === null ? null : Number(row.project_id),
        actor: row.uid
          ? { id: Number(row.uid), login: row.login, name: row.name }
          : null,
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
  return {
    events: out,
    nextBefore: exhausted ? null : before,
    ...(records ? { truncated: records.truncated } : {}),
  };
}
