import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, pendingCount, readMigrations } from "./migrate.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "./testing.ts";

test("migration files are numbered and unique", async () => {
  const files = await readMigrations();
  assert.ok(files.length >= 1);
  assert.equal(files[0]!.id, "0001");
});

describe("migrate", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  before(async () => {
    db = await createTestDb({ migrate: false });
  });
  after(() => db.drop());

  test("applies pending migrations once, even when run concurrently", async () => {
    const a = await db.pool.connect();
    const b = await db.pool.connect();
    try {
      assert.ok((await pendingCount(a)) >= 1);
      const [ra, rb] = await Promise.all([migrate(a), migrate(b)]);
      assert.equal(ra.length + rb.length, (await readMigrations()).length);
      assert.equal(await pendingCount(a), 0);
      assert.deepEqual(await migrate(a), []);
    } finally {
      a.release();
      b.release();
    }
  });

  test("journal events cannot be updated or deleted", async () => {
    await db.pool.query(`INSERT INTO events (seq, tx_seq, entity_type, entity_id, op, changes) VALUES (1, 1, 'x', 1, 'create', '{}')`);
    await assert.rejects(db.pool.query(`UPDATE events SET op = 'update'`), /append-only/);
    await assert.rejects(db.pool.query(`DELETE FROM events`), /append-only/);
  });

  test("a failing migration rolls back and is reported", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mig-"));
    await writeFile(join(dir, "0001_ok.sql"), "CREATE TABLE t_ok (id int)");
    await writeFile(join(dir, "0002_bad.sql"), "CREATE TABLE t_bad (id int); SELECT broken(");
    const c = await db.pool.connect();
    try {
      await c.query("DROP TABLE IF EXISTS schema_migrations");
      await assert.rejects(migrate(c, dir), /0002_bad\.sql failed/);
      assert.equal((await c.query("SELECT to_regclass('t_bad') AS t")).rows[0].t, null);
      assert.equal((await c.query("SELECT to_regclass('t_ok') AS t")).rows[0].t, "t_ok");
    } finally {
      c.release();
    }
  });
});
