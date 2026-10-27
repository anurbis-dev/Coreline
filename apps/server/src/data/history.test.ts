import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { AuthService, type User } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { applyBatch } from "./write.ts";
import { recordHistory } from "./history.ts";

describe("record history", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let schema: LoadedSchema;
  let admin: User;
  let viewer: User;
  let perms: PermissionService;
  const P = { type: "project", id: 1 };
  let visibleId = 0;
  let hiddenId = 0;

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "cost", label: "Cost", type: "number" });
    await meta.createField(null, "task", { key: "public", label: "Public", type: "checkbox", filterable: true });
    schema = await meta.load();
    const auth = new AuthService(db.pool);
    admin = await auth.createUser({ login: "admin", name: "Admin", isAdmin: true });
    viewer = await auth.createUser({ login: "viewer", name: "Viewer" });
    perms = new PermissionService(db.pool);
    await perms.saveRole("viewer", "Viewer", [{ entityType: "task", ops: ["view"], where: { field: "public", op: "is", value: true }, fields: { view: ["name"] } }]);
    await perms.assignRole("viewer", { userId: viewer.id });
    const w = await applyBatch(db.pool, schema, admin.id, [
      { op: "create", type: "project", fields: { name: "P" } },
      { op: "create", type: "task", fields: { project: P, name: "a", cost: 1, public: true } },
      { op: "create", type: "task", fields: { project: P, name: "secret", cost: 2, public: false } },
    ]);
    visibleId = w.records[1]!.id;
    hiddenId = w.records[2]!.id;
    await applyBatch(db.pool, schema, admin.id, [{ op: "update", type: "task", id: visibleId, version: 1, fields: { name: "b", cost: 10 } }]);
    await applyBatch(db.pool, schema, admin.id, [{ op: "update", type: "task", id: visibleId, version: 2, fields: { cost: 20 } }]);
  });
  after(() => db.drop());

  test("admin sees every change with its author, newest first", async () => {
    const h = (await recordHistory(db.pool, schema, { type: "task", id: visibleId }))!;
    assert.deepEqual(h.map((e) => e.op), ["update", "update", "create"]);
    assert.deepEqual(h[1]!.changes, { name: ["a", "b"], cost: [1, 10] });
    assert.equal(h[0]!.actor?.login, "admin");
    const page = (await recordHistory(db.pool, schema, { type: "task", id: visibleId, limit: 1, beforeSeq: h[0]!.seq }))!;
    assert.deepEqual(page.map((e) => e.seq), [h[1]!.seq]);
  });

  test("a reader sees history only of visible records and fields", async () => {
    const access = await perms.accessFor(viewer, schema);
    const h = (await recordHistory(db.pool, schema, { type: "task", id: visibleId }, access))!;
    assert.deepEqual(h.map((e) => e.changes), [{ name: ["a", "b"] }, { name: [null, "a"], project: [null, P] }], "the cost-only update is left out");
    assert.equal(JSON.stringify(h).includes("cost"), false);
    assert.equal(await recordHistory(db.pool, schema, { type: "task", id: hiddenId }, access), null);
  });
});
