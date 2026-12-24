import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaError, MetaService, schemaTypeVersions } from "./meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("metadata service", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.ensureBuiltins();
    await meta.createStatusList(1, {
      key: "task_status",
      label: "Task status",
      statuses: [
        { key: "wtg", label: "Waiting" },
        { key: "ip", label: "In progress", color: "#3080ff" },
        { key: "fin", label: "Final" },
      ],
    });
    await meta.createEntityType(1, { key: "shot", label: "Shot", labelPlural: "Shots" });
    await meta.createEntityType(1, { key: "asset", label: "Asset" });
    await meta.createEntityType(1, { key: "task", label: "Task" });
    await meta.createField(1, "shot", { key: "code", label: "Code", type: "text", filterable: true, required: true });
    await meta.createField(1, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(1, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "task_status" } });
    await meta.createField(1, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot", "asset"] } });
    await meta.createField(1, "task", { key: "shot", label: "Shot", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(1, "task", { key: "bid", label: "Bid", type: "number", filterable: true });
    await meta.createField(1, "task", { key: "tags", label: "Tags", type: "tags", filterable: true });
    await meta.createField(1, "task", {
      key: "priority",
      label: "Priority",
      type: "enum",
      settings: { values: [{ key: "low", label: "Low" }, { key: "high", label: "High" }] },
    });
  });
  after(() => db.drop());

  test("project type is built in and not project-scoped", async () => {
    const s = await meta.load();
    const project = s.types.get("project")!;
    assert.equal(project.projectScoped, false);
    assert.ok(project.fields.has("name"));
    assert.equal(project.fields.has("project"), false);
  });

  test("loaded schema maps fields to storage", async () => {
    const s = await meta.load();
    const task = s.types.get("task")!;
    assert.deepEqual(task.fields.get("name")!.storage, { kind: "json", key: "name" });
    assert.deepEqual(task.fields.get("status")!.storage, { kind: "column", column: "f_status" });
    assert.deepEqual(task.fields.get("entity")!.storage, { kind: "column", column: "f_entity_id", typeColumn: "f_entity_type" });
    assert.deepEqual(task.fields.get("shot")!.storage, { kind: "column", column: "f_shot_id" });
    assert.deepEqual(task.fields.get("project")!.storage, { kind: "column", column: "project_id" });
    assert.deepEqual(task.fields.get("status")!.def.values, ["wtg", "ip", "fin"]);
    assert.deepEqual(task.fields.get("priority")!.def.values, ["low", "high"]);
    assert.equal(s.storage.table("task"), `"e_task"`);
  });

  test("filterable fields get typed columns and indexes", async () => {
    const cols = await db.pool.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'e_task' AND column_name LIKE 'f\\_%' ORDER BY 1`,
    );
    assert.deepEqual(
      cols.rows.map((r) => `${r.column_name}:${r.data_type}`),
      ["f_bid:numeric", "f_entity_id:bigint", "f_entity_type:text", "f_shot_id:bigint", "f_status:text", "f_tags:jsonb"],
    );
    const idx = await db.pool.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'e_shot' ORDER BY 1`);
    assert.deepEqual(
      idx.rows.map((r) => r.indexname),
      ["e_shot_f_code", "e_shot_f_code_trgm", "e_shot_pkey", "e_shot_updated", "trash_e_shot", "trash_via_e_shot"],
    );
  });

  test("every metadata change bumps the version and writes a schema event", async () => {
    const before = await meta.load();
    const seqBefore = Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s);
    await meta.createField(2, "shot", { key: "cut_in", label: "Cut in", type: "number" });
    const afterLoad = await meta.load();
    assert.equal(afterLoad.version, before.version + 1);
    const ev = await db.pool.query("SELECT * FROM events WHERE seq > $1", [seqBefore]);
    assert.equal(ev.rowCount, 1);
    assert.equal(ev.rows[0].op, "schema");
    assert.equal(Number(ev.rows[0].actor_id), 2);
  });

  test("every kind of metadata write moves the versions of exactly the types it touches (ADR-0060)", async () => {
    /** Runs a write and returns the types whose version moved. */
    const moved = async (write: () => Promise<unknown>) => {
      const before = await schemaTypeVersions(db.pool);
      await write();
      const after = await schemaTypeVersions(db.pool);
      return Object.keys(after).filter((t) => after[t] !== before[t]).sort();
    };
    assert.deepEqual(await moved(() => meta.createEntityType(1, { key: "prop", label: "Prop" })), ["prop"]);
    assert.deepEqual(await moved(() => meta.updateEntityType(1, "prop", { label: "Props item" })), ["prop"]);
    assert.deepEqual(await moved(() => meta.createField(1, "prop", { key: "size", label: "Size", type: "number" })), ["prop"]);
    assert.deepEqual(await moved(() => meta.updateField(1, "prop", "size", { label: "Size (cm)" })), ["prop"]);
    assert.deepEqual(await moved(() => meta.orderFields(1, "prop", ["size", "thumbnail"])), ["prop"]);
    assert.deepEqual(await moved(() => meta.retireField(1, "prop", "size")), ["prop"]);
    assert.deepEqual(await moved(() => meta.restoreField(1, "prop", "size")), ["prop"]);
    assert.deepEqual(await moved(() => meta.updateStatusList(1, "task_status", { label: "Task states" })), ["task"], "the types with a status field on the list");
    assert.deepEqual(await moved(() => meta.createStatusList(1, { key: "unused_list", label: "Unused", statuses: [{ key: "a", label: "A" }] })), [], "nothing uses a new list");
    const projects = (await db.pool.query("SELECT table_name FROM entity_types WHERE key = 'project'")).rows[0].table_name as string;
    const project = Number((await db.pool.query(`INSERT INTO "${projects}" (data) VALUES ('{}') RETURNING id`)).rows[0].id);
    assert.deepEqual(await moved(() => meta.setProjectEntityTypes(1, project, { prop: false })), ["prop"]);
    assert.deepEqual(await moved(() => meta.setProjectFields(1, project, { "prop.size": false })), ["prop"]);
    assert.deepEqual(await moved(() => meta.retireEntityType(1, "prop")), ["prop"]);
    assert.deepEqual(await moved(() => meta.restoreEntityType(1, "prop")), ["prop"]);
  });

  test("rejects invalid definitions without side effects", async () => {
    const version = (await meta.load()).version;
    const bad: Array<[string, () => Promise<unknown>]> = [
      ["bad key", () => meta.createEntityType(1, { key: "Bad Key", label: "x" })],
      ["duplicate type", () => meta.createEntityType(1, { key: "shot", label: "x" })],
      ["page word as a type key", () => meta.createEntityType(1, { key: "trash", label: "x" })],
      ["the budget page as a type key", () => meta.createEntityType(1, { key: "budget", label: "x" })],
      ["reserved field", () => meta.createField(1, "shot", { key: "version", label: "x", type: "text" })],
      ["duplicate field", () => meta.createField(1, "shot", { key: "code", label: "x", type: "text" })],
      ["unknown type", () => meta.createField(1, "nope", { key: "a", label: "x", type: "text" })],
      ["link without targets", () => meta.createField(1, "task", { key: "a", label: "x", type: "entity" })],
      ["link to unknown type", () => meta.createField(1, "task", { key: "a", label: "x", type: "entity", settings: { targets: ["nope"] } })],
      ["status without list", () => meta.createField(1, "task", { key: "a", label: "x", type: "status", settings: { statusList: "nope" } })],
      ["enum without values", () => meta.createField(1, "task", { key: "a", label: "x", type: "enum" })],
      ["filterable longtext", () => meta.createField(1, "task", { key: "a", label: "x", type: "longtext", filterable: true })],
      ["empty status list", () => meta.createStatusList(1, { key: "empty", label: "x", statuses: [] })],
    ];
    for (const [name, fn] of bad) await assert.rejects(fn(), MetaError, name);
    assert.equal((await meta.load()).version, version);
    const leftover = await db.pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'e_task' AND column_name = 'f_a'`);
    assert.equal(leftover.rowCount, 0);
  });
});
