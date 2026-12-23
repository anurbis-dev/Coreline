// Task templates and dependencies (ADR-0058): applied to records as one batch with undo, again only for what is
// missing, on create in the same batch, never beyond the caller's rights; dependency cycles refused.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { STARTER_TASKS_MODEL } from "../setup/starter.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("task templates", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const tasksOf = async (assetId: number) => {
    const r = await call("admin", "POST", "/api/query", { type: "task", filter: { field: "entity", op: "is", value: { type: "asset", id: assetId } }, sort: [{ field: "id" }] });
    return r.body.records as Array<{ id: number; version: number; projectId: number | null; fields: Record<string, any> }>;
  };
  const apply = (body: unknown, who = "admin") => call(who, "POST", "/api/task-templates/apply", body);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    // Ann may create assets but not tasks.
    await perms.saveRole("asset_maker", "Asset maker", [
      { entityType: "asset", ops: ["view", "create", "edit"] },
      ...["project", "step", "task"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await perms.assignRole("asset_maker", { userId: ann.id });
    // Bob may create tasks, but may neither see nor set their bid.
    const bob = await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    const taskFields = ["entity", "name", "step", "project", "status", "upstream_tasks"];
    await perms.saveRole("task_maker", "Task maker", [
      { entityType: "asset", ops: ["view", "create", "edit"] },
      { entityType: "task", ops: ["view", "create", "edit"], fields: { view: taskFields, edit: taskFields } },
      ...["project", "step"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await perms.assignRole("task_maker", { userId: bob.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;

    // Templates are off until the task model names them.
    const off = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Off", code: "off" } }] });
    ids.off = off.body.records[0].id;
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL })).status, 200);

    const p = { type: "project", ref: "p" };
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "step", ref: "model", fields: { code: "model" } },
        { op: "create", type: "step", ref: "rig", fields: { code: "rig" } },
        { op: "create", type: "step", ref: "look", fields: { code: "look" } },
        { op: "create", type: "task_template", ref: "char", fields: { name: "Character", entity_type: "asset", condition: '{"field":"asset_type","op":"is","value":"char"}', auto: true } },
        { op: "create", type: "task_template_item", ref: "i_model", fields: { template: { type: "task_template", ref: "char" }, name: "model", step: { type: "step", ref: "model" }, order: 1, bid: 2, priority: "high" } },
        { op: "create", type: "task_template_item", ref: "i_rig", fields: { template: { type: "task_template", ref: "char" }, name: "rig", step: { type: "step", ref: "rig" }, order: 2, upstream: [{ type: "task_template_item", ref: "i_model" }] } },
        { op: "create", type: "task_template_item", fields: { template: { type: "task_template", ref: "char" }, name: "lookdev", step: { type: "step", ref: "look" }, order: 3, upstream: [{ type: "task_template_item", ref: "i_model" }] } },
        { op: "create", type: "task_template", ref: "prop", fields: { name: "Prop", entity_type: "asset", condition: '{"field":"asset_type","op":"is","value":"prop"}' } },
        { op: "create", type: "task_template_item", fields: { template: { type: "task_template", ref: "prop" }, name: "model", step: { type: "step", ref: "model" } } },
        { op: "create", type: "asset", ref: "hero", fields: { project: p, code: "hero", asset_type: "prop" } },
        { op: "create", type: "asset", ref: "box", fields: { project: p, code: "box", asset_type: "env" } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    const byRef = (i: number) => seeded.body.records[i].id as number;
    Object.assign(ids, { project: byRef(0), model: byRef(1), rig: byRef(2), look: byRef(3), char: byRef(4), prop: byRef(8), hero: byRef(10), box: byRef(11) });
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("applied to existing records: tasks with link, step, name, project, copied fields and dependencies", async () => {
    // hero is a prop: the Prop template; box matches none; the Character template can be chosen explicitly.
    const r = await apply({ type: "asset", ids: [ids.hero, ids.box] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.created, 1);
    assert.deepEqual(r.body.skipped, [{ id: ids.box, reason: "no template applies" }]);
    const chosen = await apply({ type: "asset", ids: [ids.box], template: ids.char });
    assert.equal(chosen.body.created, 3);
    const tasks = await tasksOf(ids.box!);
    assert.deepEqual(
      tasks.map((t) => [t.fields.name, t.fields.step.id, t.fields.bid, t.fields.priority, t.projectId]),
      [
        ["model", ids.model, 2, "high", ids.project],
        ["rig", ids.rig, null, "normal", ids.project],
        ["lookdev", ids.look, null, "normal", ids.project],
      ],
    );
    const model = tasks[0]!;
    assert.deepEqual(tasks[1]!.fields.upstream_tasks, [{ type: "task", id: model.id }]);
    assert.deepEqual(tasks[2]!.fields.upstream_tasks, [{ type: "task", id: model.id }]);

    // Again: nothing missing. With one deleted: only that one, linked to the existing upstream task.
    const again = await apply({ type: "asset", ids: [ids.box], template: ids.char });
    assert.deepEqual([again.body.created, again.body.tx, again.body.skipped], [0, null, [{ id: ids.box, reason: "nothing missing" }]]);
    const rig = tasks[1]!;
    await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "task", id: rig.id, version: rig.version }] });
    const refill = await apply({ type: "asset", ids: [ids.box], template: ids.char });
    assert.equal(refill.body.created, 1);
    const after = await tasksOf(ids.box!);
    assert.deepEqual(after.find((t) => t.fields.name === "rig")!.fields.upstream_tasks, [{ type: "task", id: model.id }]);

    // One transaction: undo removes what it created.
    const undo = await call("admin", "POST", "/api/undo", { tx: refill.body.tx });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.deepEqual((await tasksOf(ids.box!)).map((t) => t.fields.name), ["model", "lookdev"]);
  });

  test("bad requests are refused", async () => {
    assert.equal((await apply({ type: "shot", ids: [1], template: ids.char })).status, 400, "a template for another type");
    assert.equal((await apply({ type: "asset", ids: [ids.box], template: 999999 })).status, 400);
    assert.equal((await apply({ type: "asset", ids: [] })).status, 400);
    // A record the caller may not see is reported, not touched.
    const hidden = await apply({ type: "asset", ids: [999999] });
    assert.deepEqual(hidden.body.skipped, [{ id: 999999, reason: "not found" }]);
    // Ann may not create tasks: applying is refused as a whole.
    assert.equal((await apply({ type: "asset", ids: [ids.hero], template: ids.char }, "ann")).status, 403);
  });

  test("on create: the record and its tasks in one batch; never beyond the caller's rights", async () => {
    const created = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "villain", asset_type: "char" } }] });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.deepEqual(created.body.templates, { created: 3, skipped: [] });
    const villain = created.body.records[0].id as number;
    const tasks = await tasksOf(villain);
    assert.deepEqual(tasks.map((t) => t.fields.name), ["model", "rig", "lookdev"]);
    assert.deepEqual(tasks[1]!.fields.upstream_tasks, [{ type: "task", id: tasks[0]!.id }]);
    // Undo of the batch removes the asset and its tasks together.
    await call("admin", "POST", "/api/undo", { tx: created.body.seq.first });
    assert.deepEqual(await tasksOf(villain), []);

    // A prop is not "apply on create"; Ann may create a character but not its tasks.
    const prop = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "cup", asset_type: "prop" } }] });
    assert.equal(prop.body.templates, undefined);
    const byAnn = await call("ann", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "ann_char", asset_type: "char" } }] });
    assert.equal(byAnn.status, 200, JSON.stringify(byAnn.body));
    assert.deepEqual(byAnn.body.templates, { created: 0, skipped: [{ index: 0, reason: "you may not create task records" }] });
    assert.deepEqual(await tasksOf(byAnn.body.records[0].id), []);
    // Bob may create tasks but not set their bid: the asset is created, the tasks are not, and the hidden field is not named.
    const byBob = await call("bob", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "bob_char", asset_type: "char" } }] });
    assert.equal(byBob.status, 200, JSON.stringify(byBob.body));
    assert.deepEqual(byBob.body.templates, { created: 0, skipped: [{ index: 0, reason: "the tasks could not be created" }] });
    assert.doesNotMatch(JSON.stringify(byBob.body), /bid/);
    assert.deepEqual(await tasksOf(byBob.body.records[0].id), []);
  });

  test("conditions see the stored record, defaults included", async () => {
    const def = await call("admin", "PATCH", "/api/schema/entity-types/asset/fields/asset_type", { settings: { default: "char" } });
    assert.equal(def.status, 200, JSON.stringify(def.body));
    try {
      const created = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "defaulted" } }] });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      assert.deepEqual(created.body.templates, { created: 3, skipped: [] });
    } finally {
      await call("admin", "PATCH", "/api/schema/entity-types/asset/fields/asset_type", { settings: { default: null } });
    }
  });

  test("upstream items come first, whatever their order; a loop among items is dropped", async () => {
    const made = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "task_template", ref: "t", fields: { name: "Backwards", entity_type: "asset" } },
        { op: "create", type: "task_template_item", ref: "late", fields: { template: { type: "task_template", ref: "t" }, name: "late", order: 2 } },
        { op: "create", type: "task_template_item", ref: "early", fields: { template: { type: "task_template", ref: "t" }, name: "early", order: 1, upstream: [{ type: "task_template_item", ref: "late" }] } },
        { op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "backwards", asset_type: "env" } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const [t, late, early, asset] = made.body.records.map((r: { id: number }) => r.id);
    // A loop: late also waits for early.
    const lateRec = made.body.records[1];
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task_template_item", id: late, version: lateRec.version, fields: { upstream: [{ type: "task_template_item", id: early }] } }] })).status, 200);
    const r = await apply({ type: "asset", ids: [asset], template: t });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.created, 2);
    const tasks = await tasksOf(asset);
    const byName = Object.fromEntries(tasks.map((x) => [x.fields.name, x]));
    const links = [byName.early!.fields.upstream_tasks, byName.late!.fields.upstream_tasks];
    assert.equal(links.filter((l) => Array.isArray(l) && l.length).length, 1, "one direction of the loop is kept");
  });

  test("dependencies may not form a cycle, whatever path writes them", async () => {
    const tasks = await tasksOf(ids.box!);
    const model = tasks.find((t) => t.fields.name === "model")!;
    const lookdev = tasks.find((t) => t.fields.name === "lookdev")!;
    const cycle = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: model.id, version: model.version, fields: { upstream_tasks: [{ type: "task", id: lookdev.id }] } }] });
    assert.equal(cycle.status, 400, JSON.stringify(cycle.body));
    assert.match(cycle.body.error.message, /cycle/);
    const self = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: model.id, version: model.version, fields: { upstream_tasks: [{ type: "task", id: model.id }] } }] });
    assert.equal(self.status, 400);
    const bulk = await call("admin", "POST", "/api/bulk/update", { type: "task", ids: [model.id], compute: { upstream_tasks: { append: [{ type: "task", id: lookdev.id }] } } });
    assert.equal(bulk.status, 400, "bulk edits too");
    // A chain without a loop is fine.
    const fine = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: lookdev.id, version: lookdev.version, fields: { upstream_tasks: [{ type: "task", id: model.id }] } }] });
    assert.equal(fine.status, 200, JSON.stringify(fine.body));

    // A loop through a deleted task (lookdev → model → extra → lookdev, made while lookdev was deleted) is closed by
    // restoring it, or by undoing its delete: both refused.
    const extra = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: { type: "project", id: ids.project }, entity: { type: "asset", id: ids.box }, name: "extra", upstream_tasks: [{ type: "task", id: lookdev.id }] } }] });
    assert.equal(extra.status, 200, JSON.stringify(extra.body));
    const del = await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "task", id: lookdev.id, version: fine.body.records[0].version }] });
    assert.equal(del.status, 200);
    const m = (await tasksOf(ids.box!)).find((t) => t.id === model.id)!;
    const half = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: model.id, version: m.version, fields: { upstream_tasks: [{ type: "task", id: extra.body.records[0].id }] } }] });
    assert.equal(half.status, 200, JSON.stringify(half.body));
    assert.equal((await call("admin", "POST", "/api/undo", { tx: del.body.seq.first })).status, 400);
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "restore", type: "task", id: lookdev.id, version: del.body.records[0].version }] })).status, 400);
  });

  test("duplicating with tasks copies the tasks instead of applying the auto template again (ADR-0086)", async () => {
    const made = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "twin", asset_type: "char" } }] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const twin = made.body.records[0].id as number;
    assert.equal((await tasksOf(twin)).length, 3);
    const related = await call("admin", "POST", "/api/bulk/duplicate/related", { type: "asset", ids: [twin] });
    assert.deepEqual(related.body.related.find((p: { type: string; link: string }) => p.type === "task" && p.link === "entity"), { type: "task", link: "entity", count: 3, suggested: true }, "the task model's link is suggested");
    assert.ok(related.body.related.filter((p: { suggested?: boolean }) => p.suggested).length === 1);
    const withTasks = await call("admin", "POST", "/api/bulk/duplicate", { type: "asset", ids: [twin], with: [{ type: "task", link: "entity" }] });
    assert.equal(withTasks.status, 200, JSON.stringify(withTasks.body));
    assert.equal(withTasks.body.templates, undefined);
    const copied = await tasksOf(withTasks.body.ids[0]);
    assert.deepEqual(copied.map((t) => t.fields.name).sort(), ["lookdev", "model", "rig"], "three tasks, not six");
    const model = copied.find((t) => t.fields.name === "model")!;
    assert.deepEqual(copied.find((t) => t.fields.name === "rig")!.fields.upstream_tasks, [{ type: "task", id: model.id }], "the copy waits for the copied model");
    // Together with an asset whose tasks were removed: its copy gets the template's tasks, the other its copied ones.
    const bare = (await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "bare", asset_type: "char" } }] })).body.records[0].id as number;
    assert.equal((await call("admin", "POST", "/api/bulk/delete", { type: "task", ids: (await tasksOf(bare)).map((t) => t.id) })).status, 200);
    const both = await call("admin", "POST", "/api/bulk/duplicate", { type: "asset", ids: [twin, bare], with: [{ type: "task", link: "entity" }] });
    assert.equal(both.status, 200, JSON.stringify(both.body));
    assert.equal((await tasksOf(both.body.ids[0])).length, 3, "copied, not made again");
    assert.equal((await tasksOf(both.body.ids[1])).length, 3, "made by the template: nothing to copy");
    // A plain copy gets its tasks from the template, as any new record.
    const plain = await call("admin", "POST", "/api/bulk/duplicate", { type: "asset", ids: [twin] });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal((await tasksOf(plain.body.ids[0])).length, 3);
  });

  test("off without templates in the task model", async () => {
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": { ...STARTER_TASKS_MODEL, templates: null } })).status, 200);
    assert.equal((await apply({ type: "asset", ids: [ids.box] })).status, 400);
    const plain = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.off }, code: "plain", asset_type: "char" } }] });
    assert.equal(plain.body.templates, undefined);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL })).status, 200);
  });
});
