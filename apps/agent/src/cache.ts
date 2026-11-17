// Local cache of the agent (ADR-0011): records, view id lists, and the last applied journal position, in SQLite.

import { DatabaseSync } from "node:sqlite";

export interface CachedRecord {
  type: string;
  id: number;
  version: number;
  fields: Record<string, unknown>;
}

export class AgentCache {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS records (type TEXT NOT NULL, id INTEGER NOT NULL, version INTEGER NOT NULL, fields TEXT NOT NULL, PRIMARY KEY (type, id));
      CREATE TABLE IF NOT EXISTS views (name TEXT PRIMARY KEY, type TEXT NOT NULL, ids TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  close(): void {
    this.db.close();
  }

  getRecord(type: string, id: number): CachedRecord | null {
    const row = this.db.prepare("SELECT type, id, version, fields FROM records WHERE type = ? AND id = ?").get(type, id) as
      | { type: string; id: number; version: number; fields: string }
      | undefined;
    return row ? { type: row.type, id: row.id, version: row.version, fields: JSON.parse(row.fields) } : null;
  }

  /** Stores records; an older version never replaces a newer one. */
  putRecords(records: readonly CachedRecord[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO records (type, id, version, fields) VALUES (?, ?, ?, ?)
       ON CONFLICT (type, id) DO UPDATE SET version = excluded.version, fields = excluded.fields WHERE excluded.version >= records.version`,
    );
    this.db.exec("BEGIN");
    try {
      for (const r of records) stmt.run(r.type, r.id, r.version, JSON.stringify(r.fields));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Ids of `ids` that have no cached record. */
  missing(type: string, ids: readonly number[]): number[] {
    const stmt = this.db.prepare("SELECT 1 FROM records WHERE type = ? AND id = ?");
    return ids.filter((id) => !stmt.get(type, id));
  }

  /** Stores a view's ids and the journal position they reflect. */
  setView(name: string, type: string, ids: readonly number[], seq: number): void {
    this.db
      .prepare("INSERT INTO views (name, type, ids, seq) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET type = excluded.type, ids = excluded.ids, seq = excluded.seq")
      .run(name, type, JSON.stringify(ids), seq);
  }

  getView(name: string): { type: string; ids: number[]; seq: number } | null {
    const row = this.db.prepare("SELECT type, ids, seq FROM views WHERE name = ?").get(name) as { type: string; ids: string; seq: number } | undefined;
    return row ? { type: row.type, ids: JSON.parse(row.ids), seq: row.seq } : null;
  }

  /** The named views now reflect the journal up to `seq`. */
  advanceViews(names: readonly string[], seq: number): void {
    const stmt = this.db.prepare("UPDATE views SET seq = ? WHERE name = ? AND seq < ?");
    for (const name of names) stmt.run(seq, name, seq);
  }

  dropView(name: string): void {
    this.db.prepare("DELETE FROM views WHERE name = ?").run(name);
  }

  /**
   * Makes the cache belong to `owner` (ADR-0033). A cache of another owner, or one with data and no owner, is emptied,
   * whatever path it has: an explicit `cachePath` is shared by every user of the config. True when the owner
   * changed, so the caller also drops the active task.
   */
  claim(owner: string): boolean {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'owner'").get() as { value: string } | undefined;
    if (row?.value === owner) return false;
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM records; DELETE FROM views; DELETE FROM meta;");
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('owner', ?)").run(owner);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /** A saved JSON value, such as the last software configuration of a project (ADR-0033). */
  getSaved<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(`saved:${key}`) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }

  putSaved(key: string, value: unknown): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(`saved:${key}`, JSON.stringify(value));
  }

  get seq(): number | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'seq'").get() as { value: string } | undefined;
    return row ? Number(row.value) : null;
  }

  set seq(value: number) {
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('seq', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(value));
  }
}
