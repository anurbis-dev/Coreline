import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch, ConflictError, WriteError } from "../data/write.ts";
import { countRecords, queryRecords, QueryError } from "../data/query.ts";
import { groupCounts } from "../data/aggregate.ts";
import { AuthService, type User } from "./auth.ts";
import { PermissionError, PermissionService, type Access } from "./permissions.ts";

describe("permissions", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let schema: LoadedSchema;
  let perms: PermissionService;
  const users: Record<string, User> = {};
  const access = async (name: string): Promise<Access> => perms.accessFor(users[name]!, schema);
  const P1 = { type: "project", id: 1 };
  const P2 = { type: "project", id: 2 };
  const ids = (records: Array<{ id: number }>) => records.map((r) => r.id).sort((a, b) => a - b);
  let tasks: Record<string, { id: number; version: number }> = {};

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "S", statuses: [{ key: "wtg", label: "W" }, { key: "ip", label: "IP" }, { key: "fin", label: "F" }] });
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "secret_note", label: "Secret", type: "text" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "entity", label: "Shot", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(null, "task", { key: "assignees", label: "Assignees", type: "multi_entity", filterable: true, settings: { targets: ["person"] } });
    await meta.createField(null, "task", { key: "cost", label: "Internal cost", type: "number" });
    schema = await meta.load();

    const w = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "One" } },
      { op: "create", type: "project", fields: { name: "Two" } },
      { op: "create", type: "person", ref: "ann", fields: { name: "Ann" } },
      { op: "create", type: "person", ref: "bob", fields: { name: "Bob" } },
      { op: "create", type: "shot", ref: "s1", fields: { project: P1, code: "sh010", secret_note: "client hates it" } },
      { op: "create", type: "shot", ref: "s2", fields: { project: P2, code: "sh900", secret_note: "over budget" } },
      { op: "create", type: "task", fields: { project: P1, name: "ann anim", status: "ip", entity: { type: "shot", ref: "s1" }, assignees: [{ type: "person", ref: "ann" }], cost: 100 } },
      { op: "create", type: "task", fields: { project: P1, name: "bob comp", status: "wtg", entity: { type: "shot", ref: "s1" }, assignees: [{ type: "person", ref: "bob" }], cost: 200 } },
      { op: "create", type: "task", fields: { project: P2, name: "ann p2", status: "wtg", entity: { type: "shot", ref: "s2" }, assignees: [{ type: "person", ref: "ann" }], cost: 300 } },
      { op: "create", type: "task", fields: { project: P2, name: "bob p2", status: "fin", entity: { type: "shot", ref: "s2" }, assignees: [{ type: "person", ref: "bob" }], cost: 400 } },
    ]);
    const t = w.records.filter((r) => r.type === "task");
    tasks = { annP1: t[0]!, bobP1: t[1]!, annP2: t[2]!, bobP2: t[3]! };
    const annPerson = w.records.find((r) => r.type === "person" && r.fields.name === "Ann")!;

    const auth = new AuthService(db.pool);
    users.admin = await auth.createUser({ login: "admin", name: "Admin", isAdmin: true });
    users.ann = await auth.createUser({ login: "ann", name: "Ann", person: { type: "person", id: annPerson.id } });
    users.carl = await auth.createUser({ login: "carl", name: "Carl" });
    users.out = await auth.createUser({ login: "out", name: "Outsider" });

    perms = new PermissionService(db.pool);
    await perms.saveRole("artist", "Artist", [
      { entityType: "task", ops: ["view", "edit"], where: { field: "assignees", op: "contains", value: { me: true } }, fields: { view: ["name", "status", "entity", "assignees"], edit: ["status"] } },
      { entityType: "shot", ops: ["view"], fields: { view: ["code"] } },
      { entityType: "project", ops: ["view"] },
    ]);
    await perms.saveRole("coordinator", "Coordinator", [{ entityType: "*", ops: ["view", "create", "edit", "delete"] }]);
    await perms.assignRole("artist", { userId: users.ann.id }, 1);
    await perms.createGroup("coords", "Coordinators");
    await perms.addMember("coords", users.carl.id);
    await perms.assignRole("coordinator", { groupKey: "coords" }, 2);
  });
  after(() => db.drop());

  test("no roles: nothing is visible", async () => {
    const a = await access("out");
    assert.equal(a.schema.types.size, 0);
    await assert.rejects(queryRecords(db.pool, schema, { type: "task" }, a), QueryError);
    await assert.rejects(applyBatch(db.pool, schema, users.out!.id, [{ op: "create", type: "task", fields: { project: P1 } }], a), WriteError);
  });

  test("artist sees only own tasks in their project, without hidden fields", async () => {
    const a = await access("ann");
    const res = await queryRecords(db.pool, schema, { type: "task", limit: 100 }, a);
    assert.deepEqual(ids(res.records), [tasks.annP1!.id]);
    for (const r of res.records) assert.equal("cost" in r.fields, false);
    assert.deepEqual([...a.schema.types.keys()].sort(), ["project", "shot", "task"]);
    assert.equal(a.schema.types.get("task")!.fields.has("cost"), false);
    assert.equal(a.schema.types.get("shot")!.fields.has("secret_note"), false);
    assert.equal(await countRecords(db.pool, schema, { type: "task" }, a), 1);
    assert.deepEqual(await groupCounts(db.pool, schema, { type: "task", field: "status" }, a), [{ value: "ip", count: 1 }]);
    const shots = await queryRecords(db.pool, schema, { type: "shot" }, a);
    assert.deepEqual(shots.records.map((s) => s.fields.code), ["sh010"]);
    assert.equal("secret_note" in shots.records[0]!.fields, false);
  });

  test("hidden fields cannot be filtered, sorted, grouped, or probed through paths", async () => {
    const a = await access("ann");
    const probes = [
      { type: "task", filter: { field: "cost", op: "gt", value: 0 } },
      { type: "task", sort: [{ field: "cost" }] },
      { type: "task", filter: { field: "entity.secret_note", op: "contains", value: "budget" } },
      { type: "person" },
    ];
    for (const p of probes) await assert.rejects(queryRecords(db.pool, schema, p as never, a), QueryError, JSON.stringify(p));
    await assert.rejects(groupCounts(db.pool, schema, { type: "task", field: "cost" }, a), QueryError);
  });

  test("paths only reach records the user may see", async () => {
    // Carl sees project 2 only: a path into a project 1 shot must not match, even though the shot exists.
    const c = await access("carl");
    await applyBatch(db.pool, schema, null, [{ op: "update", type: "task", id: tasks.bobP2!.id, version: tasks.bobP2!.version, fields: { entity: { type: "shot", id: 1 } } }]);
    tasks.bobP2!.version += 1;
    const res = await queryRecords(db.pool, schema, { type: "task", filter: { field: "entity.code", op: "is", value: "sh010" } }, c);
    assert.deepEqual(res.records, []);
    const all = await queryRecords(db.pool, schema, { type: "task", filter: { field: "entity.code", op: "is", value: "sh010" } });
    assert.equal(all.records.length, 3, "without access the same filter finds them");
  });

  test("artist may edit status of own tasks only", async () => {
    const a = await access("ann");
    const t = tasks.annP1!;
    const ok = await applyBatch(db.pool, schema, users.ann!.id, [{ op: "update", type: "task", id: t.id, version: t.version, fields: { status: "fin" } }], a);
    t.version += 1;
    assert.equal(ok.records[0]!.fields.status, "fin");
    assert.equal("cost" in ok.records[0]!.fields, false);
    await assert.rejects(applyBatch(db.pool, schema, users.ann!.id, [{ op: "update", type: "task", id: t.id, version: t.version, fields: { name: "x" } }], a), PermissionError);
    await assert.rejects(applyBatch(db.pool, schema, users.ann!.id, [{ op: "update", type: "task", id: t.id, version: t.version, fields: { cost: 1 } }], a), WriteError);
    await assert.rejects(
      applyBatch(db.pool, schema, users.ann!.id, [{ op: "update", type: "task", id: tasks.bobP1!.id, version: tasks.bobP1!.version, fields: { status: "ip" } }], a),
      (e: unknown) => e instanceof ConflictError && e.current === null,
      "someone else's task looks like a missing record",
    );
    await assert.rejects(applyBatch(db.pool, schema, users.ann!.id, [{ op: "create", type: "task", fields: { project: P1, name: "new" } }], a), PermissionError);
    await assert.rejects(applyBatch(db.pool, schema, users.ann!.id, [{ op: "delete", type: "task", id: t.id, version: t.version }], a), PermissionError);
  });

  test("a version conflict only reveals visible fields", async () => {
    const a = await access("ann");
    const t = tasks.annP1!;
    await assert.rejects(
      applyBatch(db.pool, schema, users.ann!.id, [{ op: "update", type: "task", id: t.id, version: t.version - 1, fields: { status: "ip" } }], a),
      (e: unknown) => e instanceof ConflictError && e.current !== null && !("cost" in e.current.fields) && e.current.fields.status === "fin",
    );
  });

  test("group role on project 2: full rights there, nothing elsewhere, cannot move records out", async () => {
    const c = await access("carl");
    const res = await queryRecords(db.pool, schema, { type: "task", limit: 100 }, c);
    assert.deepEqual(ids(res.records), [tasks.annP2!.id, tasks.bobP2!.id]);
    assert.equal(res.records[0]!.fields.cost, 300);
    const created = await applyBatch(db.pool, schema, users.carl!.id, [{ op: "create", type: "task", fields: { project: P2, name: "carl new" } }], c);
    assert.equal(created.records.length, 1);
    await assert.rejects(applyBatch(db.pool, schema, users.carl!.id, [{ op: "create", type: "task", fields: { project: P1, name: "sneaky" } }], c), PermissionError);
    const t = tasks.annP2!;
    await assert.rejects(
      applyBatch(db.pool, schema, users.carl!.id, [{ op: "update", type: "task", id: t.id, version: t.version, fields: { project: P1 } }], c),
      PermissionError,
    );
    const still = await queryRecords(db.pool, schema, { type: "task", filter: { field: "id", op: "is", value: t.id } });
    assert.equal(still.records[0]!.projectId, 2, "the rejected move was rolled back");
    // Projects: carl sees project 2 only.
    const projects = await queryRecords(db.pool, schema, { type: "project" }, c);
    assert.deepEqual(projects.records.map((p) => p.id), [2]);
  });

  test("admin sees everything; permission changes apply at once", async () => {
    const a = await access("admin");
    assert.equal((await queryRecords(db.pool, schema, { type: "task", limit: 100 }, a)).records.length, 5);
    await perms.removeMember("coords", users.carl!.id);
    await assert.rejects(queryRecords(db.pool, schema, { type: "task" }, await access("carl")), QueryError);
    await perms.addMember("coords", users.carl!.id);
    assert.equal((await queryRecords(db.pool, schema, { type: "task", limit: 100 }, await access("carl"))).records.length, 3);
  });

  test("access report: the matrix an admin reads, studio-wide and inside one project", async () => {
    const sorted = (t: { fields: { view: "all" | string[]; edit: "all" | string[] } }) => ({
      view: Array.isArray(t.fields.view) ? [...t.fields.view].sort() : t.fields.view,
      edit: Array.isArray(t.fields.edit) ? [...t.fields.edit].sort() : t.fields.edit,
    });
    const ann = await perms.report(users.ann!, schema, null);
    assert.equal(ann.admin, false);
    assert.equal(ann.project, null);
    assert.deepEqual(ann.user, { id: users.ann!.id, login: "ann", name: "Ann" });
    assert.deepEqual(ann.types.map((t) => t.key).sort(), ["project", "shot", "task"]);
    const task = ann.types.find((t) => t.key === "task")!;
    assert.deepEqual(task.ops, { view: "filtered", create: "none", edit: "filtered", delete: "none" });
    assert.deepEqual(sorted(task), { view: ["assignees", "created_at", "entity", "id", "name", "project", "status", "updated_at"], edit: ["status"] });
    const shot = ann.types.find((t) => t.key === "shot")!;
    assert.deepEqual(shot.ops, { view: "filtered", create: "none", edit: "none", delete: "none" }, "a project role filters rows studio-wide");
    assert.deepEqual(sorted(shot), { view: ["code", "created_at", "id", "project", "updated_at"], edit: [] });

    // Inside project 1 the project condition is implied: own tasks stay filtered, shots are open.
    const annP1 = await perms.report(users.ann!, schema, 1);
    assert.equal(annP1.project, 1);
    assert.equal(annP1.types.find((t) => t.key === "shot")!.ops.view, "all");
    assert.equal(annP1.types.find((t) => t.key === "task")!.ops.view, "filtered");
    assert.equal(annP1.types.find((t) => t.key === "project")!.ops.view, "filtered", "the project type is still one record");
    assert.deepEqual((await perms.report(users.ann!, schema, 2)).types, [], "nothing in a project without a role");

    // Carl's group role: everything in project 2, nothing on studio-wide types there.
    const carl = await perms.report(users.carl!, schema, 2);
    assert.deepEqual(carl.types.map((t) => t.key).sort(), ["project", "shot", "task"]);
    const carlTask = carl.types.find((t) => t.key === "task")!;
    assert.deepEqual(carlTask.ops, { view: "all", create: "all", edit: "all", delete: "all" });
    assert.deepEqual(carlTask.fields, { view: "all", edit: "all" });

    const admin = await perms.report(users.admin!, schema, null);
    assert.equal(admin.admin, true);
    assert.deepEqual(admin.types.map((t) => t.key).sort(), ["person", "project", "shot", "task"]);
    for (const t of admin.types) {
      assert.deepEqual(t.ops, { view: "all", create: "all", edit: "all", delete: "all" });
      assert.deepEqual(t.fields, { view: "all", edit: "all" });
    }
    assert.deepEqual((await perms.report(users.out!, schema, null)).types, []);
  });

  test("roles stored before today's checks still load with their old meaning", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    // Shapes the raw JSON editor accepted, written straight into the table as an older server would have.
    const legacy = [
      { entityType: "shot", ops: ["view"], fields: [] },
      { entityType: "task", ops: ["view", "edit"], where: null },
      { ops: ["view"] },
      "not a rule",
    ];
    await db.pool.query("INSERT INTO roles (key, name, rules) VALUES ('legacy', 'Legacy', $1), ('broken', 'Broken', $2)", [JSON.stringify(legacy), JSON.stringify({ not: "a list" })]);
    const leg = await new AuthService(db.pool).createUser({ login: "leg", name: "Legacy holder" });
    await perms.assignRole("legacy", { userId: leg.id });
    await perms.assignRole("broken", { userId: leg.id });

    const a = await perms.accessFor(leg, schema);
    assert.deepEqual([...a.schema.types.keys()], ["shot"], "the where: null rule grants nothing, the malformed ones are skipped");
    assert.equal(a.rows("shot", "view"), null);
    assert.equal(a.schema.types.get("shot")!.fields.has("secret_note"), true, "fields: [] means all fields, as before");
    assert.equal(a.rows("task", "view"), "deny");
    const shots = await queryRecords(db.pool, schema, { type: "shot", limit: 10 }, a);
    assert.equal(shots.records.length, 2);

    const report = await perms.report(leg, schema, null);
    assert.deepEqual(report.types, [{ key: "shot", ops: { view: "all", create: "none", edit: "none", delete: "none" }, fields: { view: "all", edit: [] } }]);
    await perms.report(leg, schema, 1);
    const messages = warn.mock.calls.map((c) => String(c.arguments[0]));
    assert.equal(messages.filter((m) => m.startsWith('role "legacy"')).length, 1, "warned once per role");
    assert.equal(messages.filter((m) => m.startsWith('role "broken"')).length, 1);
    assert.match(messages.find((m) => m.startsWith('role "legacy"'))!, /where: null/);
  });

  test("rule validation", async () => {
    await assert.rejects(perms.saveRole("bad", "Bad", [{ entityType: "task", ops: ["fly"] }]), PermissionError);
    await assert.rejects(perms.saveRole("bad", "Bad", { not: "a list" }), PermissionError);
    await assert.rejects(perms.saveRole("bad", "Bad", [{ entityType: "task", ops: ["view"], where: null }]), /where must be a filter/);
    await assert.rejects(perms.saveRole("bad", "Bad", [null]), /rule 0: expected an object/);
    for (const fields of [null, []]) await assert.rejects(perms.saveRole("bad", "Bad", [{ entityType: "task", ops: ["view"], fields }]), PermissionError);
    await assert.rejects(perms.assignRole("nope", { userId: users.ann!.id }), PermissionError);
  });
});
