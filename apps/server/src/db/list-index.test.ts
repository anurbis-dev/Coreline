// ADR-0080: list field indexes are written without a GIN pending list, on new fields and, by migration 0034, on
// existing ones.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { MIGRATIONS_DIR } from "./migrate.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "./testing.ts";
import { MetaService } from "../meta/meta.ts";

describe("list field indexes (ADR-0080)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "upstream", label: "Upstream", type: "multi_entity", filterable: true, settings: { targets: ["task"] } });
  });
  after(() => db.drop());

  const options = async (index: string) => (await db.pool.query("SELECT reloptions FROM pg_class WHERE relname = $1", [index])).rows[0]?.reloptions as string[] | null;

  test("a promoted list field's index is created with fastupdate off", async () => {
    assert.deepEqual(await options("e_task_f_upstream"), ["fastupdate=off"]);
  });

  test("migration 0034 turns fastupdate off on existing entity list indexes and merges what is pending", async () => {
    // An index as servers built them before 0034, and a control outside the entity tables that the migration leaves.
    await db.pool.query("ALTER INDEX e_task_f_upstream SET (fastupdate = on)");
    await db.pool.query("CREATE TABLE not_entity (v jsonb)");
    await db.pool.query("CREATE INDEX not_entity_v ON not_entity USING gin (v jsonb_path_ops)");
    await db.pool.query(`INSERT INTO e_project (id, data) VALUES (1, '{"name":"P1"}')`);
    await db.pool.query(`INSERT INTO e_task (project_id, created_at, updated_at, f_upstream, data)
      SELECT 1, now(), now(), jsonb_build_array(jsonb_build_object('type', 'task', 'id', i)), '{}' FROM generate_series(1, 500) i`);
    await db.pool.query(`INSERT INTO not_entity SELECT jsonb_build_array(jsonb_build_object('type', 'task', 'id', i)) FROM generate_series(1, 500) i`);
    const name = (await readdir(MIGRATIONS_DIR)).find((f) => f.startsWith("0034_"))!;
    await db.pool.query(await readFile(join(MIGRATIONS_DIR, name), "utf8"));
    assert.deepEqual(await options("e_task_f_upstream"), ["fastupdate=off"]);
    assert.equal(await options("not_entity_v"), null);
    const pending = async (index: string) => Number((await db.pool.query("SELECT gin_clean_pending_list($1::regclass) AS n", [index])).rows[0].n);
    assert.equal(await pending("e_task_f_upstream"), 0, "the migration merged the pending entries");
    assert.ok((await pending("not_entity_v")) > 0, "rows do go to a pending list when fastupdate is on");
    // Reads find the merged rows.
    const r = await db.pool.query(`SELECT count(*)::int AS n FROM e_task WHERE f_upstream @> '[{"type":"task","id":7}]' AND deleted_at IS NULL`);
    assert.equal(r.rows[0].n, 1);
  });
});
