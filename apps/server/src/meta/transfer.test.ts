import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaError, MetaService } from "./meta.ts";
import { exportSchema, importSchema, planImport } from "./transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("schema export and import", { skip: skipWithoutDb }, () => {
  let source: TestDb;
  let target: TestDb;

  before(async () => {
    [source, target] = await Promise.all([createTestDb(), createTestDb()]);
    const meta = new MetaService(source.pool);
    await meta.ensureBuiltins();
    await meta.createField(null, "project", { key: "code", label: "Code", type: "text" });
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "ip", label: "IP", color: "#112233" }, { key: "fin", label: "Final" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot", labelPlural: "Shots" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true, required: true });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await new MetaService(target.pool).ensureBuiltins();
  });
  after(async () => {
    await Promise.all([source.drop(), target.drop()]);
  });

  test("round trip reproduces the schema on another server", async () => {
    const doc = JSON.parse(JSON.stringify(await exportSchema(source.pool)));
    const plan = await importSchema(target.pool, new MetaService(target.pool), null, doc);
    assert.deepEqual(plan.entityTypes, ["shot", "task"]);
    assert.deepEqual(plan.fields, ["project.code", "shot.thumbnail", "shot.code", "task.thumbnail", "task.status", "task.entity"]);
    const strip = (d: Awaited<ReturnType<typeof exportSchema>>) => ({ ...d, exportedAt: "" });
    assert.deepEqual(strip(await exportSchema(target.pool)), strip(await exportSchema(source.pool)));
    const loaded = await new MetaService(target.pool).load();
    assert.deepEqual(loaded.types.get("task")!.fields.get("status")!.storage, { kind: "column", column: "f_status" });
  });

  test("importing the same document again changes nothing", async () => {
    const doc = await exportSchema(source.pool);
    const { plan } = await planImport(target.pool, doc);
    assert.deepEqual(plan, { statusLists: [], entityTypes: [], fields: [], conflicts: [], names: [] });
  });

  test("conflicting definitions block the whole import", async () => {
    const doc = await exportSchema(source.pool);
    const task = doc.entityTypes.find((t) => t.key === "task")!;
    task.fields.find((f) => f.key === "status")!.filterable = false;
    task.fields.push({ key: "extra", label: "Extra", type: "text", required: false, filterable: false, settings: {} });
    const version = (await new MetaService(target.pool).load()).version;
    await assert.rejects(importSchema(target.pool, new MetaService(target.pool), null, doc), /task\.status/);
    assert.equal((await new MetaService(target.pool).load()).version, version);
  });

  test("a thumbnail source naming a missing field blocks the import before anything changes", async () => {
    const doc = await exportSchema(source.pool);
    doc.entityTypes.push({ key: "clip", label: "Clip", labelPlural: "Clips", projectScoped: true, fields: [], thumbnail: [{ field: "nope" }] });
    const { plan } = await planImport(target.pool, doc);
    assert.equal(plan.conflicts.length, 1);
    assert.match(plan.conflicts[0]!, /clip/);
    doc.entityTypes.at(-1)!.fields.push({ key: "nope", label: "Nope", type: "image", required: false, filterable: false, settings: {} });
    assert.deepEqual((await planImport(target.pool, doc)).plan.conflicts, []);
  });

  test("a formula naming a missing field blocks the import; a valid one imports after the fields it reads (ADR-0093)", async () => {
    const doc = await exportSchema(source.pool);
    const field = (formula: string) => ({ key: "label", label: "Label", type: "text" as const, required: false, filterable: false, settings: { formula } });
    doc.entityTypes.push({ key: "clip", label: "Clip", labelPlural: "Clips", projectScoped: true, fields: [field('nope & "-"')] });
    const { plan } = await planImport(target.pool, doc);
    assert.equal(plan.conflicts.length, 1);
    assert.match(plan.conflicts[0]!, /formula field "clip\.label"/);
    // Read before it is defined in the document: the import orders formula fields after stored ones.
    doc.entityTypes.at(-1)!.fields = [field('code & "-"'), { key: "code", label: "Code", type: "text", required: false, filterable: false, settings: {} }];
    assert.deepEqual((await planImport(target.pool, doc)).plan.conflicts, []);
    await importSchema(target.pool, new MetaService(target.pool), null, doc);
    const loaded = await new MetaService(target.pool).load();
    assert.equal(loaded.types.get("clip")!.fields.get("label")!.storage.kind, "formula");
  });

  test("rejects documents that are not schema exports", async () => {
    for (const bad of [null, {}, { format: "cuetrack-schema", version: 2 }, { format: "cuetrack-schema", version: 1, statusLists: [], entityTypes: [{ key: "x" }] }]) {
      await assert.rejects(planImport(target.pool, bad), MetaError);
    }
  });
});
