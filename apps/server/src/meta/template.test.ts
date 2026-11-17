// The starter production schema in templates/ must always import cleanly into a fresh server.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MetaService } from "./meta.ts";
import { importSchema, planImport } from "./transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("production schema template", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  before(async () => {
    db = await createTestDb();
    await new MetaService(db.pool).ensureBuiltins();
  });
  after(() => db.drop());

  test("imports into a fresh server and a second import changes nothing", async () => {
    const doc = JSON.parse(await readFile(new URL("../../../../templates/production-schema.json", import.meta.url), "utf8"));
    const plan = await importSchema(db.pool, new MetaService(db.pool), null, doc);
    assert.deepEqual(plan.conflicts, []);
    assert.ok(plan.entityTypes.includes("shot") && plan.entityTypes.includes("task"));
    const again = (await planImport(db.pool, doc)).plan;
    assert.deepEqual(again, { statusLists: [], entityTypes: [], fields: [], conflicts: [] });
    const task = (await new MetaService(db.pool).load()).types.get("task")!;
    assert.equal(task.fields.get("status")!.def.type, "status");
    // ShotGrid-like defaults (ADR-0030).
    assert.equal(task.fields.get("status")!.settings.default, "wtg");
  });
});
