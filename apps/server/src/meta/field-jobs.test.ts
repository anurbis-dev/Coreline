import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaError, MetaService, type LoadedSchema } from "./meta.ts";
import { FieldJobs } from "./field-jobs.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch, StaleSchemaError, type WriteOp } from "../data/write.ts";
import { queryRecords } from "../data/query.ts";
import type { StoredRecord } from "../data/records.ts";

describe("moving fields between JSONB and columns", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let jobs: FieldJobs;
  const P = { type: "project", id: 1 };
  const FIELDS = ["bid", "due", "started", "done", "kind", "link", "pair", "people", "tags"];

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    jobs = new FieldJobs(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number" });
    await meta.createField(null, "task", { key: "due", label: "Due", type: "date" });
    await meta.createField(null, "task", { key: "started", label: "Started", type: "datetime" });
    await meta.createField(null, "task", { key: "done", label: "Done", type: "checkbox" });
    await meta.createField(null, "task", { key: "kind", label: "Kind", type: "enum", settings: { values: [{ key: "a", label: "A" }, { key: "b", label: "B" }] } });
    await meta.createField(null, "task", { key: "link", label: "Link", type: "entity", settings: { targets: ["shot"] } });
    await meta.createField(null, "task", { key: "pair", label: "Pair", type: "entity", settings: { targets: ["shot", "asset"] } });
    await meta.createField(null, "task", { key: "people", label: "People", type: "multi_entity", settings: { targets: ["person"] } });
    await meta.createField(null, "task", { key: "tags", label: "Tags", type: "tags" });
    const s = await meta.load();
    await applyBatch(db.pool, s, null, [
      { op: "create", type: "project", fields: { name: "P" } },
      { op: "create", type: "person", fields: {} },
      { op: "create", type: "shot", fields: { project: P } },
      { op: "create", type: "asset", fields: { project: P } },
    ]);
    const ops: WriteOp[] = Array.from({ length: 250 }, (_, i) => ({
      op: "create",
      type: "task",
      fields:
        i % 10 === 0
          ? { project: P, name: `empty ${i}` }
          : {
              project: P,
              name: `t${i}`,
              bid: i / 4,
              due: `2026-0${(i % 9) + 1}-1${i % 9}`,
              started: `2026-10-${String((i % 28) + 1).padStart(2, "0")}T10:00:00${i % 5 === 0 ? "" : ".123"}Z`,
              done: i % 3 === 0,
              kind: i % 2 ? "a" : "b",
              link: { type: "shot", id: 1 },
              pair: i % 2 ? { type: "shot", id: 1 } : { type: "asset", id: 1 },
              people: [{ type: "person", id: 1 }],
              tags: [`t${i % 4}`],
            },
    }));
    await applyBatch(db.pool, s, null, ops);
  });
  after(() => db.drop());

  const snapshot = async (schema: LoadedSchema): Promise<Map<number, Record<string, unknown>>> => {
    const res = await queryRecords(db.pool, schema, { type: "task", limit: 1000 });
    return new Map(res.records.map((r: StoredRecord) => [r.id, Object.fromEntries(FIELDS.map((f) => [f, r.fields[f]]))]));
  };

  test("promote every field type while writes continue, then demote back, values unchanged", async () => {
    let schema = await meta.load();
    const original = await snapshot(schema);

    // Promote all fields; interleave writes during the copy phase so the switch must catch them up.
    for (const key of FIELDS) {
      const id = await jobs.request("task", key, true);
      assert.equal(await jobs.step(id, 60), "copying");
      schema = await meta.load();
      const t = (await queryRecords(db.pool, schema, { type: "task", filter: { field: "name", op: "is", value: "t7" } })).records[0]!;
      const value = key === "bid" ? 99 : t.fields[key];
      await applyBatch(db.pool, schema, null, [{ op: "update", type: "task", id: t.id, version: t.version, fields: { [key]: value } }]);
      original.get(t.id)![key] = value;
      const created = await applyBatch(db.pool, schema, null, [{ op: "create", type: "task", fields: { project: P, name: `late ${key}`, bid: 5, tags: ["late"] } }]);
      original.set(created.records[0]!.id, Object.fromEntries(FIELDS.map((f) => [f, created.records[0]!.fields[f]])));
      await jobs.run(id, 60);
      const job = await jobs.get(id);
      assert.equal(job.state, "done", job.error ?? "");
      await assert.rejects(applyBatch(db.pool, schema, null, [{ op: "create", type: "task", fields: { project: P, name: "stale" } }]), StaleSchemaError);
    }

    schema = await meta.load();
    for (const key of FIELDS) assert.equal(schema.types.get("task")!.fields.get(key)!.storage.kind, "column", key);
    assert.deepEqual(await snapshot(schema), original);
    const leftover = await db.pool.query(`SELECT count(*) AS n FROM e_task WHERE data ?| $1`, [FIELDS]);
    assert.equal(Number(leftover.rows[0].n), 0, "JSONB keys are cleaned up");
    const idx = await db.pool.query(`SELECT count(*) AS n FROM pg_indexes WHERE tablename = 'e_task' AND indexname LIKE 'e_task_f_%'`);
    assert.equal(Number(idx.rows[0].n), FIELDS.length);
    const filtered = await queryRecords(db.pool, schema, { type: "task", filter: { field: "pair", op: "is", value: { type: "asset", id: 1 } }, limit: 1000 });
    assert.equal(filtered.records.length, [...original.values()].filter((v) => (v.pair as { type?: string } | null)?.type === "asset").length);

    for (const key of FIELDS) {
      const id = await jobs.request("task", key, false);
      await jobs.run(id, 70);
      const job = await jobs.get(id);
      assert.equal(job.state, "done", job.error ?? "");
    }
    schema = await meta.load();
    for (const key of FIELDS) assert.equal(schema.types.get("task")!.fields.get(key)!.storage.kind, "json", key);
    assert.deepEqual(await snapshot(schema), original);
    const cols = await db.pool.query(`SELECT count(*) AS n FROM information_schema.columns WHERE table_name = 'e_task' AND column_name LIKE 'f\\_%'`);
    assert.equal(Number(cols.rows[0].n), 0, "columns are dropped after demotion");
  });

  test("rejects invalid requests", async () => {
    await assert.rejects(jobs.request("task", "nope", true), MetaError);
    await assert.rejects(jobs.request("task", "bid", false), /already not filterable/);
    await meta.createField(null, "task", { key: "notes", label: "Notes", type: "longtext" });
    await assert.rejects(jobs.request("task", "notes", true), /cannot be filterable/);
    const id = await jobs.request("task", "name", true);
    await assert.rejects(jobs.request("task", "name", true), /running job/);
    await jobs.run(id);
  });
});
