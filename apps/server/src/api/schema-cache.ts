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
    return this.reload();
  }

  async reload(): Promise<LoadedSchema> {
    this.loading ??= this.meta.load().finally(() => {
      this.loading = null;
    });
    this.current = await this.loading;
    return this.current;
  }
}
