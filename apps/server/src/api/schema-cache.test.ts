import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { SchemaCache } from "./schema-cache.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("schema loading under concurrent schema changes", { skip: skipWithoutDb }, () => {
  let db: TestDb;

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "task", label: "Task" });
  });
  after(async () => {
    await db.drop();
  });

  test("a load reads meta_version and the schema tables from one snapshot", async () => {
    // A pool whose connection commits a schema change right after the load has read meta_version: the change must not
    // reach the rows of a load that reports the older version (a cache keyed by the version would keep it for good).
    let changed = false;
    const writer = new MetaService(db.pool);
    const pool = {
      connect: async () => {
        const client = await db.pool.connect();
        const query = client.query.bind(client) as (sql: string) => Promise<pg.QueryResult>;
        return Object.assign(Object.create(client) as pg.PoolClient, {
          query: async (sql: string) => {
            const result = await query(sql);
            if (!changed && sql === "SELECT version FROM meta_version") {
              changed = true;
              await writer.createField(null, "task", { key: "late", label: "Late", type: "text" });
            }
            return result;
          },
          release: () => client.release(),
        });
      },
    } as unknown as pg.Pool;
    const torn = await new MetaService(pool).load();
    assert.ok(changed, "the change ran in the middle of the load");
    const fresh = await new MetaService(db.pool).load();
    assert.ok(fresh.types.get("task")!.fields.has("late"));
    assert.ok(torn.version < fresh.version, "the load kept the version it started with");
    assert.equal(torn.types.get("task")!.fields.has("late"), false, "and the rows of that version");
  });
});

describe("SchemaCache", () => {
  /** A MetaService whose loads finish when the test says, each with the version current when it started. */
  const harness = () => {
    let version = 1;
    const loads: Array<{ version: number; finish: () => void }> = [];
    const meta = {
      load: () => {
        const v = version;
        return new Promise<LoadedSchema>((resolve) => loads.push({ version: v, finish: () => resolve({ version: v } as LoadedSchema) }));
      },
    } as unknown as MetaService;
    const pool = { query: async () => ({ rows: [{ version }] }) } as unknown as pg.Pool;
    return { cache: new SchemaCache(pool, meta), loads, bump: () => void version++ };
  };
  const tick = () => new Promise((r) => setImmediate(r));

  test("reload never returns a load that began before it", async () => {
    const h = harness();
    const first = h.cache.get();
    await tick();
    assert.equal(h.loads.length, 1);
    // The schema changes while that load runs; the event's reload must not take the older load's result.
    h.bump();
    const reloaded = h.cache.reload();
    h.loads[0]!.finish();
    assert.equal((await first).version, 1);
    await tick();
    assert.equal(h.loads.length, 2, "a new load after the running one");
    h.loads[1]!.finish();
    assert.equal((await reloaded).version, 2);
    assert.equal((await h.cache.get()).version, 2, "and the cache keeps the newer schema");
  });

  test("readers after one change share one load that is new enough", async () => {
    const h = harness();
    const a = h.cache.get();
    const b = h.cache.get();
    await tick();
    assert.equal(h.loads.length, 1);
    h.loads[0]!.finish();
    assert.equal((await a).version, 1);
    assert.equal((await b).version, 1);
    // A reader that needs a newer version than the running load starts its own.
    h.bump();
    const c = h.cache.get();
    await tick();
    assert.equal(h.loads.length, 2);
    h.loads[1]!.finish();
    assert.equal((await c).version, 2);
  });
});
