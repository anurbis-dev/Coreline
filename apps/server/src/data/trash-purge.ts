// Permanent delete from the Trash (ADR-0076, ADR-0078): administrators only, one transaction, a `purge` event per
// record (past events stay), records that went to the Trash with an item purged with it, and the files they held
// queued for the cleanup job. Retention purges old entries the same way, as the system.

import type pg from "pg";
import { PermissionError, type Access } from "../auth/permissions.ts";
import { EventBuffer, inTransaction, type NewEvent } from "../journal.ts";
import { PROJECT_TYPE, type LoadedSchema } from "../meta/meta.ts";
import { BulkError, MAX_BULK } from "./bulk.ts";
import { rowToRecord, selectColumns } from "./records.ts";
import { viaKey } from "./trash-cascade.ts";
import { MAX_CASCADED_BATCH } from "./write.ts";
import { fileIdsIn } from "../files/cleanup.ts";

export interface PurgeItem {
  type: string;
  id: number;
}

export interface PurgeResult {
  /** The journal transaction of the `purge` events (cannot be undone). */
  tx: number | null;
  /** Records deleted, those that went with an item included. */
  purged: number;
  /** Files queued for the cleanup job (removed only when nothing else references them). */
  files: number;
}

/** Sends the cleanup job after the commit; absent in tests and tools that run the cleanup themselves. */
export interface CleanupQueue {
  enqueueCleanup(): Promise<void>;
}

/**
 * Deletes records in the Trash for good. `access` must be an administrator's; `system` purges as the server
 * (retention), with no actor. Throws BulkError (400, 404, 409) or PermissionError (403); nothing is deleted then.
 */
export async function purgeTrash(
  pool: pg.Pool,
  schema: LoadedSchema,
  who: { access: Access } | { system: true },
  items: readonly PurgeItem[],
  options: { queue?: CleanupQueue | null } = {},
): Promise<PurgeResult> {
  const actorId = "access" in who ? who.access.user.id : null;
  if ("access" in who && !who.access.admin)
    throw new PermissionError(
      "only administrators may delete records permanently",
    );
  if (items.length > MAX_BULK)
    throw new BulkError(
      400,
      `at most ${MAX_BULK} records at once; this request has ${items.length}`,
    );
  const byType = new Map<string, Set<number>>();
  for (const it of items) {
    if (!schema.types.has(it.type))
      throw new BulkError(400, `unknown entity type "${it.type}"`);
    if (!Number.isSafeInteger(it.id) || it.id < 1)
      throw new BulkError(400, `invalid id ${it.id}`);
    byType.set(it.type, (byType.get(it.type) ?? new Set()).add(it.id));
  }
  if (!byType.size) return { tx: null, purged: 0, files: 0 };

  const result = await inTransaction(pool, async (c) => {
    // The items, locked, each in the Trash.
    for (const [type, ids] of byType) {
      const table = schema.types.get(type)!.table;
      const r = await c.query(
        `SELECT id, deleted_at IS NOT NULL AS trashed FROM "${table}" WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
        [[...ids]],
      );
      const found = new Map(
        r.rows.map((x) => [Number(x.id), x.trashed as boolean]),
      );
      for (const id of ids) {
        if (!found.has(id))
          throw new BulkError(404, `${type} ${id} does not exist`);
        if (!found.get(id))
          throw new BulkError(
            400,
            `${type} ${id} is not in the Trash; move it to the Trash first`,
          );
      }
    }
    // What went with them (a shot's tasks, tasks of tasks), in every type, whatever the tasks model says now.
    const all = new Map<string, Set<number>>(
      [...byType].map(([t, ids]) => [t, new Set(ids)]),
    );
    let frontier = [...byType].flatMap(([type, ids]) =>
      [...ids].map((id) => viaKey({ type, id })),
    );
    let total = items.length;
    while (frontier.length) {
      const next: string[] = [];
      for (const t of schema.types.values()) {
        const r = await c.query(
          `SELECT id FROM "${t.table}" WHERE deleted_via = ANY($1::text[]) AND deleted_at IS NOT NULL ORDER BY id FOR UPDATE`,
          [frontier],
        );
        const seen = all.get(t.key) ?? new Set<number>();
        for (const row of r.rows) {
          const id = Number(row.id);
          if (seen.has(id)) continue;
          seen.add(id);
          next.push(viaKey({ type: t.key, id }));
        }
        if (seen.size) all.set(t.key, seen);
      }
      total += next.length;
      if (total > MAX_CASCADED_BATCH)
        throw new BulkError(
          400,
          `at most ${MAX_CASCADED_BATCH} records at once, those that went with them included`,
        );
      frontier = next;
    }
    // A project is purged only when no record lives in it any more, live or in the Trash, other than those purged now.
    const projects = all.get(PROJECT_TYPE);
    if (projects?.size) {
      for (const t of schema.types.values()) {
        if (!t.projectScoped) continue;
        const leaving = [...(all.get(t.key) ?? [])];
        const r = await c.query(
          `SELECT project_id, count(*)::int AS n FROM "${t.table}" WHERE project_id = ANY($1::bigint[]) AND NOT (id = ANY($2::bigint[])) GROUP BY 1 LIMIT 1`,
          [[...projects], leaving],
        );
        const row = r.rows[0];
        if (row)
          throw new BulkError(
            409,
            `project ${row.project_id} still holds ${row.n} ${row.n === 1 ? t.label : t.labelPlural} (live or in the Trash); delete or move them first`,
          );
      }
    }
    // Read each record (its name and files), delete it, and journal it.
    const buffer = new EventBuffer();
    const files = new Set<number>();
    let purged = 0;
    for (const [type, set] of all) {
      const meta = schema.types.get(type)!;
      const ids = [...set].sort((a, b) => a - b);
      for (let i = 0; i < ids.length; i += 1000) {
        const chunk = ids.slice(i, i + 1000);
        // Files in every file or image field, retired ones too: once the row is gone nothing would find them.
        for (const f of await fileIdsIn(c, meta.table, chunk)) files.add(f);
        const rows = (
          await c.query(
            `DELETE FROM "${meta.table}" t WHERE t.id = ANY($1::bigint[]) RETURNING ${selectColumns(meta, "t")}`,
            [chunk],
          )
        ).rows;
        for (const row of rows) {
          const rec = rowToRecord(meta, row);
          const changes: Record<string, unknown> = meta.displayField
            ? {
                [meta.displayField]: [
                  rec.fields[meta.displayField] ?? null,
                  null,
                ],
              }
            : {};
          const event: NewEvent = {
            entityType: type,
            entityId: rec.id,
            op: "purge",
            projectId: rec.projectId,
            changes,
          };
          buffer.add(event);
          purged++;
        }
      }
    }
    if (files.size)
      await c.query(
        "INSERT INTO file_cleanup (file_id) SELECT unnest($1::bigint[]) ON CONFLICT DO NOTHING",
        [[...files]],
      );
    const seq = await buffer.flush(c, actorId);
    return { tx: seq?.first ?? null, purged, files: files.size };
  });
  if (result.files && options.queue)
    await options.queue.enqueueCleanup().catch(() => {});
  return result;
}

/** At most this many entries are purged per transaction by retention. */
const RETENTION_BATCH = 1000;

/**
 * Purges records trashed directly more than `days` days ago, as the system (ADR-0078). Projects that still hold
 * records are skipped. Returns how many records were purged, those that went along included.
 */
export async function purgeExpired(
  pool: pg.Pool,
  schema: LoadedSchema,
  days: number,
  options: { queue?: CleanupQueue | null } = {},
): Promise<number> {
  if (!Number.isSafeInteger(days) || days <= 0) return 0;
  let purged = 0;
  // Projects last, so their records (purged first when they are old too) no longer hold them.
  const types = [...schema.types.values()].sort(
    (a, b) => Number(a.key === PROJECT_TYPE) - Number(b.key === PROJECT_TYPE),
  );
  for (const t of types) {
    let after = 0;
    for (;;) {
      const r = await pool.query(
        `SELECT id FROM "${t.table}" WHERE deleted_at < now() - make_interval(days => $1) AND deleted_via IS NULL AND id > $2 ORDER BY id LIMIT ${RETENTION_BATCH}`,
        [days, after],
      );
      if (!r.rowCount) break;
      let ids = r.rows.map((x) => Number(x.id));
      after = ids[ids.length - 1]!;
      if (t.key === PROJECT_TYPE) ids = await emptyProjects(pool, schema, ids);
      if (ids.length)
        purged += await purgeBatch(pool, schema, t.key, ids, options);
      if (r.rowCount < RETENTION_BATCH) break;
    }
  }
  return purged;
}

/**
 * One retention batch. When the batch as a whole is refused (an entry restored meanwhile, or too much went with
 * the entries), each entry is tried alone and the ones still refused are logged and skipped, so one entry never
 * stops the rest, today or on later days.
 */
async function purgeBatch(
  pool: pg.Pool,
  schema: LoadedSchema,
  type: string,
  ids: number[],
  options: { queue?: CleanupQueue | null },
): Promise<number> {
  try {
    return (
      await purgeTrash(
        pool,
        schema,
        { system: true },
        ids.map((id) => ({ type, id })),
        options,
      )
    ).purged;
  } catch (e) {
    if (!(e instanceof BulkError)) throw e;
  }
  let purged = 0;
  for (const id of ids) {
    try {
      purged += (
        await purgeTrash(
          pool,
          schema,
          { system: true },
          [{ type, id }],
          options,
        )
      ).purged;
    } catch (e) {
      if (!(e instanceof BulkError)) throw e;
      // Gone or restored meanwhile: nothing to say. Anything else is kept and said, and tried again tomorrow.
      const moot =
        e.status === 404 ||
        (e.status === 400 && e.message.includes("is not in the Trash"));
      if (!moot)
        console.warn(`trash retention: kept ${type} ${id}: ${e.message}`);
    }
  }
  return purged;
}

/** Whether `access` may learn about a purged record of `type`: only with unconditional view of the type, since the
 * row (and so any row condition: own projects, assigned to me) cannot be checked any more. */
export function seesPurged(access: Access, type: string): boolean {
  return access.schema.types.has(type) && access.rows(type, "view") === null;
}

/** The projects of `ids` that hold no record of a project-scoped type, live or in the Trash. */
async function emptyProjects(
  pool: pg.Pool,
  schema: LoadedSchema,
  ids: number[],
): Promise<number[]> {
  const held = new Set<number>();
  for (const t of schema.types.values()) {
    if (!t.projectScoped) continue;
    for (const row of (
      await pool.query(
        `SELECT DISTINCT project_id FROM "${t.table}" WHERE project_id = ANY($1::bigint[])`,
        [ids],
      )
    ).rows)
      held.add(Number(row.project_id));
  }
  return ids.filter((id) => !held.has(id));
}

/** The last `purge` event of a record, for a page that opens it after it is gone. */
export async function purgedRecord(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  type: string,
  id: number,
): Promise<{ at: string; name: unknown } | null> {
  if (!seesPurged(access, type)) return null;
  const r = await pool.query(
    "SELECT created_at, changes FROM events WHERE entity_type = $1 AND entity_id = $2 AND op = 'purge' ORDER BY seq DESC LIMIT 1",
    [type, id],
  );
  const row = r.rows[0];
  if (!row) return null;
  const meta = schema.types.get(type);
  const view = access.schema.types.get(type);
  // The name only for a reader who may see the type and its display field.
  const visible = meta?.displayField && view?.fields.has(meta.displayField);
  const name = visible
    ? (((row.changes ?? {}) as Record<string, [unknown, unknown]>)[
        meta.displayField!
      ]?.[0] ?? null)
    : null;
  return { at: new Date(row.created_at).toISOString(), name };
}
