// Forward-only system migrations (ADR-0007): SQL files applied in order, one transaction each.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const LOCK_ID = 7_007_001;
const FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;

export interface MigrationFile {
  id: string;
  name: string;
  sql: string;
}

export async function readMigrations(dir = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    const m = FILE_RE.exec(name);
    if (!m) throw new Error(`migration file name must look like 0001_name.sql: ${name}`);
    files.push({ id: m[1]!, name, sql: await readFile(join(dir, name), "utf8") });
  }
  const ids = files.map((f) => f.id);
  if (new Set(ids).size !== ids.length) throw new Error("two migration files share a number");
  return files;
}

/** Applies pending migrations; returns the names applied. Safe to call from several servers at once. */
export async function migrate(client: pg.ClientBase, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = await readMigrations(dir);
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id text PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query("SELECT id FROM schema_migrations")).rows.map((r) => r.id as string));
    const applied: string[] = [];
    for (const f of files) {
      if (done.has(f.id)) continue;
      await client.query("BEGIN");
      try {
        await client.query(f.sql);
        await client.query("INSERT INTO schema_migrations (id, name) VALUES ($1, $2)", [f.id, f.name]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${f.name} failed: ${(e as Error).message}`);
      }
      applied.push(f.name);
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
  }
}

/** Number of migrations not yet applied; used by install.sh to decide whether a backup is needed. */
export async function pendingCount(client: pg.ClientBase, dir = MIGRATIONS_DIR): Promise<number> {
  const files = await readMigrations(dir);
  const exists = (await client.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS ok")).rows[0].ok as boolean;
  if (!exists) return files.length;
  const done = new Set((await client.query("SELECT id FROM schema_migrations")).rows.map((r) => r.id as string));
  return files.filter((f) => !done.has(f.id)).length;
}
