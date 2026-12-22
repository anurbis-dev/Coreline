// Duplicating records (stage p27): what a copy takes, names, permissions, one journal transaction with its undo, the
// limits, and the time 500 copies take.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { MAX_DUPLICATE } from "./duplicate.ts";

type Body = Record<string, any>;

describe("duplicate", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const P = { type: "project", id: 1 };
  const shots: Record<string, number> = {};
  const tasks: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Body };
  };
  const get = async (type: string, id: number, who = "admin") => {
    const r = await call(who, "POST", "/api/query", { type, filter: { field: "id", op: "is", value: id } });
    return r.body.records[0] as { id: number; projectId: number; fields: Record<string, any> } | undefined;
  };
  const count = async (type: string) => (await call("admin", "POST", "/api/query", { type, limit: 1 })).body.total as number;

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.updateField(null, "shot", "code", { unique: true });
    await meta.updateEntityType(null, "shot", { displayField: "code" });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st", default: "wtg" } });
    await meta.createField(null, "shot", { key: "frames", label: "Frames", type: "number" });
    await meta.createField(null, "shot", { key: "secret", label: "Secret", type: "text" });
    await meta.createField(null, "shot", { key: "ext", label: "External id", type: "text" });
    await meta.updateField(null, "shot", "ext", { unique: true });
    await meta.createField(null, "shot", { key: "image", label: "Thumbnail", type: "image" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text", filterable: true });
    await meta.updateEntityType(null, "task", { displayField: "name" });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(null, "task", { key: "deps", label: "Depends on", type: "multi_entity", settings: { targets: ["task"] } });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await auth.createUser({ login: "cy", name: "Cy", password: "cy-password-12" });
    // Ann sees shots without their secret and may not edit frames; Bob may only look; Cy sees waiting shots only.
    await perms.saveRole("artist", "Artist", [
      { entityType: "shot", ops: ["view", "create", "edit"], fields: { view: ["code", "status", "frames", "ext", "image"], edit: ["code", "status", "ext", "image"] } },
      { entityType: "*", ops: ["view"] },
    ]);
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"] }]);
    await perms.saveRole("waiting", "Waiting", [
      { entityType: "shot", ops: ["view", "create", "edit"], where: { field: "status", op: "is", value: "wtg" } },
      { entityType: "project", ops: ["view"] },
    ]);
    await perms.assignRole("artist", { userId: 2 });
    await perms.assignRole("viewer", { userId: 3 });
    await perms.assignRole("waiting", { userId: 4 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.ready();
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"], ["cy", "cy-password-12"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const res = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", fields: { name: "Moon" } },
        { op: "create", type: "shot", ref: "a", fields: { project: P, code: "sh010", status: "ip", frames: 48, secret: "s1", ext: "X1" } },
        { op: "create", type: "shot", ref: "b", fields: { project: P, code: "sh020", status: "wtg", frames: 12 } },
        { op: "create", type: "task", ref: "t1", fields: { project: P, name: "anim", entity: { type: "shot", ref: "a" } } },
        { op: "create", type: "task", fields: { project: P, name: "comp", entity: { type: "shot", ref: "a" }, deps: [{ type: "task", ref: "t1" }] } },
      ],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const recs = res.body.records as Array<{ id: number; fields: Record<string, any> }>;
    shots.a = recs[1]!.id;
    shots.b = recs[2]!.id;
    tasks.anim = recs[3]!.id;
    tasks.comp = recs[4]!.id;
  });

  after(async () => {
    await app?.close();
    await db?.drop();
  });

  test("copies own fields, names the copies, skips unique and file fields and linked records; one undo", async () => {
    const tasksBefore = await count("task");
    const r = await call("admin", "POST", "/api/bulk/duplicate", { type: "shot", ids: [shots.b, shots.a], expectedCount: 2 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.matched, 2);
    assert.equal(r.body.ids.length, 2);
    assert.ok(r.body.tx);
    const [b2, a2] = await Promise.all(r.body.ids.map((id: number) => get("shot", id)));
    assert.equal(b2!.fields.code, "sh020 (copy)", "in the order of ids");
    assert.equal(a2!.fields.code, "sh010 (copy)");
    assert.equal(a2!.fields.status, "ip");
    assert.equal(a2!.fields.frames, 48);
    assert.equal(a2!.fields.secret, "s1");
    assert.equal(a2!.fields.ext ?? null, null, "a unique field that is not the name is left empty");
    assert.equal(a2!.projectId, 1);
    assert.equal(await count("task"), tasksBefore, "the shot's tasks are not copied");
    // One journal transaction: two creates.
    const events = await db.pool.query("SELECT op FROM events WHERE tx_seq = $1", [r.body.tx]);
    assert.deepEqual(events.rows.map((e) => e.op), ["create", "create"]);

    // Again: the name is taken, the next number is.
    const again = await call("admin", "POST", "/api/bulk/duplicate", { type: "shot", ids: [shots.a] });
    assert.equal((await get("shot", again.body.ids[0]))!.fields.code, "sh010 (copy 2)");

    // Undo takes both copies of the first call away (to the Trash, as any undone create).
    const undo = await call("admin", "POST", "/api/undo", { tx: r.body.tx });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal(undo.body.undone, 2);
    assert.equal(await get("shot", a2!.id), undefined);
  });

  test("a non-unique name takes the suffix as is; links are copied as they are", async () => {
    const r = await call("admin", "POST", "/api/bulk/duplicate", { type: "task", ids: [tasks.comp, tasks.anim], suffix: " (copie)" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const comp2 = (await get("task", r.body.ids[0]))!;
    assert.equal(comp2.fields.name, "comp (copie)");
    assert.deepEqual(comp2.fields.entity, { type: "shot", id: shots.a });
    assert.deepEqual(comp2.fields.deps, [{ type: "task", id: tasks.anim }], "waits for the same upstream task");
    const twice = await call("admin", "POST", "/api/bulk/duplicate", { type: "task", ids: [tasks.anim] });
    assert.equal((await get("task", twice.body.ids[0]))!.fields.name, "anim (copy)", "no number for a name that need not be unique");
  });

  test("copies only what the reader may see and edit; the rest takes defaults", async () => {
    const r = await call("ann", "POST", "/api/bulk/duplicate", { type: "shot", ids: [shots.a] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const copy = (await get("shot", r.body.ids[0]))!;
    assert.equal(copy.fields.secret ?? null, null, "a hidden field is not copied");
    assert.equal(copy.fields.frames ?? null, null, "a field Ann may not edit is not copied");
    assert.equal(copy.fields.status, "ip");
    assert.equal(copy.fields.code, "sh010 (copy)", "free again: the first copies were undone");
  });

  test("refuses what the reader may not do or see, the project type, and a changed selection", async () => {
    assert.equal((await call("bob", "POST", "/api/bulk/duplicate", { type: "shot", ids: [shots.a] })).status, 403, "no create right");
    const hidden = await call("cy", "POST", "/api/bulk/duplicate", { type: "shot", ids: [shots.a, shots.b] });
    assert.equal(hidden.status, 409, "Cy does not see the shot in progress");
    assert.deepEqual(hidden.body.error.details.missing, [shots.a]);
    assert.equal((await call("cy", "POST", "/api/bulk/duplicate", { type: "shot", ids: [shots.b] })).status, 200, "a waiting shot stays visible to Cy");
    assert.equal((await call("admin", "POST", "/api/bulk/duplicate", { type: "project", ids: [1] })).status, 400);
    assert.equal((await call("admin", "POST", "/api/bulk/duplicate", { type: "shot", ids: [shots.a], expectedCount: 3 })).status, 409);
    assert.equal((await call("admin", "POST", "/api/bulk/duplicate", { type: "nope", ids: [1] })).status, 400);
    const many = Array.from({ length: MAX_DUPLICATE + 1 }, (_, i) => i + 1);
    assert.equal((await call("admin", "POST", "/api/bulk/duplicate", { type: "shot", ids: many })).status, 400);
    const gone = await call("admin", "POST", "/api/bulk/duplicate", { type: "shot", ids: [999999] });
    assert.equal(gone.status, 409);
  });

  test("a link to a record in the Trash is dropped from the copy", async () => {
    const [up] = (await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: P, name: "up", entity: { type: "shot", id: shots.b } } }] })).body.records;
    const [down] = (await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: P, name: "down", deps: [{ type: "task", id: up.id }, { type: "task", id: tasks.anim }] } }] })).body.records;
    assert.equal((await call("admin", "POST", "/api/bulk/delete", { type: "task", ids: [up.id] })).status, 200);
    const r = await call("admin", "POST", "/api/bulk/duplicate", { type: "task", ids: [down.id], timeZone: "Australia/Sydney" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual((await get("task", r.body.ids[0]))!.fields.deps, [{ type: "task", id: tasks.anim }]);
  });

  test("a required field the copy cannot take is named before anything is written", async () => {
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createField(null, "asset", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "asset", { key: "sku", label: "SKU", type: "text", required: true });
    await meta.updateField(null, "asset", "sku", { unique: true });
    const [a] = (await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: P, name: "tree", sku: "T-1" } }] })).body.records;
    const r = await call("admin", "POST", "/api/bulk/duplicate", { type: "asset", ids: [a.id] });
    assert.equal(r.status, 400);
    assert.deepEqual(r.body.error.details, { notCopied: "sku" });
  });

  test("500 copies in one request (time measured)", async () => {
    const ops = Array.from({ length: 500 }, (_, i) => ({ op: "create", type: "shot", fields: { project: P, code: `perf${String(i).padStart(4, "0")}`, status: "wtg", frames: i } }));
    const made = await call("admin", "POST", "/api/batch", { ops });
    assert.equal(made.status, 200);
    const ids = (made.body.records as Array<{ id: number }>).map((x) => x.id);
    const start = performance.now();
    const r = await call("admin", "POST", "/api/bulk/duplicate", { type: "shot", ids, expectedCount: 500 });
    const ms = performance.now() - start;
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ids.length, 500);
    console.log(`duplicate 500 shots: ${ms.toFixed(0)} ms`);
    const last = (await get("shot", r.body.ids[499]))!;
    assert.equal(last.fields.code, "perf0499 (copy)");
  });
});
