// Keeps the loaded schema in memory and reloads it when meta_version moves (another server or an admin changed it).

import type pg from "pg";
import type { LoadedSchema, MetaService } from "../meta/meta.ts";

export class SchemaCache {
  private readonly pool: pg.Pool;
  private readonly meta: MetaService;
  private current: LoadedSchema | null = null;
  private loading: Promise<LoadedSchema> | null = null;

  constructor(pool: pg.Pool, meta: MetaService) {
    this.pool = pool;
    this.meta = meta;
  }

  /** Returns a schema no older than the database's meta_version at call time. */
  async get(): Promise<LoadedSchema> {
    const v = Number((await this.pool.query("SELECT version FROM meta_version")).rows[0].version);
    if (this.current && this.current.version >= v) return this.current;
    // Many readers after one change share one load, if that load is recent enough for them.
    if (this.loading) {
      const joined = await this.loading;
      if (joined.version >= v) return joined;
    }
    return this.reload();
  }

  /**
   * Loads the schema again. A load already running may have begun before the change this call is about, so it is never
   * reused: the new load starts after it, and the last load started is the one kept.
   */
  async reload(): Promise<LoadedSchema> {
    const before = this.loading;
    const mine: Promise<LoadedSchema> = (async () => {
      await before?.catch(() => {});
      const schema = await this.meta.load();
      this.current = schema;
      return schema;
    })().finally(() => {
      if (this.loading === mine) this.loading = null;
    });
    this.loading = mine;
    return mine;
  }
}
