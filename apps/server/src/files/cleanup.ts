// Removing files that a permanent delete left without any reference (ADR-0078). The purge writes candidates to
// `file_cleanup` in its own transaction; this works the list in the worker (a pg-boss job after each purge, and the
// periodic sweep). A file is removed only when, under a lock on its row, no record (live, in the Trash, of a retired
// type or field), review still or Deck release references it. Its row goes at once; its stored objects go through
// `storage_trash`, which the sweep empties through the storage adapters once signed links have expired.

import type pg from "pg";
import { inTransaction } from "../journal.ts";
import { trashLater } from "./files.ts";

/** Every file and image field of every entity table, retired ones included, as SQL reading its file id as text. */
async function fileRefColumns(
  db: pg.ClientBase | pg.Pool,
): Promise<Map<string, string[]>> {
  const r = await db.query(
    `SELECT et.table_name, f.key, f.storage, f.column_name FROM fields f JOIN entity_types et ON et.key = f.entity_type
      WHERE f.type IN ('file', 'image') AND to_regclass(quote_ident(et.table_name)) IS NOT NULL ORDER BY 1, 2`,
  );
  const out = new Map<string, string[]>();
  for (const row of r.rows) {
    const expr =
      row.storage === "column" && row.column_name
        ? `(t."${String(row.column_name).replace(/"/g, '""')}"->>'id')`
        : `(t.data->'${String(row.key).replace(/'/g, "''")}'->>'id')`;
    out.set(row.table_name, [...(out.get(row.table_name) ?? []), expr]);
  }
  return out;
}

/** The file ids the records `ids` of `table` hold, in any file or image field, retired ones included. */
export async function fileIdsIn(
  db: pg.ClientBase | pg.Pool,
  table: string,
  ids: readonly number[],
): Promise<Set<number>> {
  const found = new Set<number>();
  const exprs = (await fileRefColumns(db)).get(table);
  if (!exprs?.length || !ids.length) return found;
  const r = await db.query(
    `SELECT DISTINCT x.fid FROM "${table.replace(/"/g, '""')}" t CROSS JOIN LATERAL (VALUES ${exprs.map((e) => `(${e})`).join(", ")}) AS x(fid) WHERE t.id = ANY($1::bigint[]) AND x.fid ~ '^[0-9]{1,15}$'`,
    [ids],
  );
  for (const row of r.rows) found.add(Number(row.fid));
  return found;
}

/** The file ids of `ids` that something still references. */
export async function referencedFiles(
  db: pg.ClientBase | pg.Pool,
  ids: readonly number[],
): Promise<Set<number>> {
  const found = new Set<number>();
  if (!ids.length) return found;
  const text = ids.map(String);
  for (const [table, exprs] of await fileRefColumns(db)) {
    const r = await db.query(
      `SELECT DISTINCT x.fid FROM "${table.replace(/"/g, '""')}" t CROSS JOIN LATERAL (VALUES ${exprs.map((e) => `(${e})`).join(", ")}) AS x(fid) WHERE x.fid = ANY($1::text[])`,
      [text],
    );
    for (const row of r.rows) found.add(Number(row.fid));
  }
  for (const sql of [
    "SELECT DISTINCT file_id FROM review_shots WHERE file_id = ANY($1::bigint[])",
    "SELECT file_id FROM deck_release_files WHERE file_id = ANY($1::bigint[])",
  ]) {
    for (const row of (await db.query(sql, [ids])).rows)
      found.add(Number(row.file_id));
  }
  return found;
}

/**
 * Works the cleanup list, `batch` files per transaction, until it is empty or only files still processing are left
 * (tried again by a later run, once processing is over).
 * Returns how many files were removed and how many were kept because something references them.
 */
export async function cleanupFiles(
  pool: pg.Pool,
  batch = 200,
): Promise<{ removed: number; kept: number }> {
  let removed = 0;
  let kept = 0;
  for (;;) {
    const step = await inTransaction(pool, async (c) => {
      // Files still processing are left out up front, so a long run of them (or one stuck) cannot hold up the rest.
      const queued = (
        await c.query(
          `SELECT q.file_id FROM file_cleanup q LEFT JOIN files f ON f.id = q.file_id WHERE f.status IS DISTINCT FROM 'processing'
            ORDER BY q.queued_at, q.file_id LIMIT $1 FOR UPDATE OF q SKIP LOCKED`,
          [batch],
        )
      ).rows.map((r) => Number(r.file_id));
      if (!queued.length) return null;
      // The write path holds FOR KEY SHARE on a file it attaches until it commits: this waits for such a write, and
      // the reference check below then sees its row.
      const files = (
        await c.query(
          "SELECT id, storage, key, status, original_deleted_at FROM files WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE",
          [queued],
        )
      ).rows;
      const busy = new Set(
        files.filter((f) => f.status === "processing").map((f) => Number(f.id)),
      );
      const candidates = files
        .map((f) => Number(f.id))
        .filter((id) => !busy.has(id));
      const used = await referencedFiles(c, candidates);
      const gone = candidates.filter((id) => !used.has(id));
      if (gone.length) {
        const renditions = (
          await c.query(
            "SELECT r.key, f.storage FROM renditions r JOIN files f ON f.id = r.file_id WHERE r.file_id = ANY($1::bigint[])",
            [gone],
          )
        ).rows;
        for (const f of files)
          if (gone.includes(Number(f.id)) && !f.original_deleted_at)
            await trashLater(c, f.storage, f.key);
        for (const x of renditions) await trashLater(c, x.storage, x.key);
        await c.query("DELETE FROM files WHERE id = ANY($1::bigint[])", [gone]);
      }
      // Done with everything but files still being processed (tried again by the next run). Ids with no file row
      // (removed meanwhile) leave the list too.
      await c.query(
        "DELETE FROM file_cleanup WHERE file_id = ANY($1::bigint[]) AND NOT (file_id = ANY($2::bigint[]))",
        [queued, [...busy]],
      );
      return {
        removed: gone.length,
        kept: candidates.length - gone.length,
        progressed: queued.length > busy.size,
      };
    });
    if (!step) break;
    removed += step.removed;
    kept += step.kept;
    if (!step.progressed) break;
  }
  return { removed, kept };
}
