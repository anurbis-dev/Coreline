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

const templates = new URL("../../../../templates/", import.meta.url);

describe("publishing", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const work = { app: "blender", ext: "blend" };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "viewer", name: "Viewer", password: "viewer-password" });
    await perms.saveRole("artist", "Artist", [{ entityType: "*", ops: ["view", "create"] }]);
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"] }]);
    await perms.assignRole("artist", { userId: 2 });
    await perms.assignRole("viewer", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["viewer", "viewer-password"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const studio = JSON.parse(await readFile(new URL("pipeline-default.json", templates), "utf8"));
    assert.equal((await call("admin", "PUT", "/api/pipeline", studio)).status, 200);

    const P = { type: "project", ref: "p" };
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "step", ref: "anim", fields: { code: "anim" } },
        { op: "create", type: "sequence", ref: "sq", fields: { project: P, code: "sq010" } },
        { op: "create", type: "shot", ref: "sh", fields: { project: P, code: "sh0100", sequence: { type: "sequence", ref: "sq" } } },
        { op: "create", type: "task", ref: "t", fields: { project: P, name: "animate", entity: { type: "shot", ref: "sh" }, step: { type: "step", ref: "anim" } } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    for (const [i, name] of ["project", "step", "sequence", "shot", "task"].entries()) ids[name] = seeded.body.records[i].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  const plan = (values: Record<string, unknown> = {}, template = "shot_publish", who = "ann") =>
    call(who, "POST", "/api/publishes/plan", { type: "task", id: ids.task, template, values: { ...work, ...values } });
  const register = (version: number, values: Record<string, unknown> = {}, who = "ann") =>
    call(who, "POST", "/api/publishes", { type: "task", id: ids.task, template: "shot_publish", values: { ...work, ...values, version }, size: 10, sha256: "a".repeat(64) });

  test("versions count up per task, template, and name", async () => {
    const first = await plan();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.version, 1);
    assert.equal(first.body.path, "moon/shots/sq010/sh0100/anim/publish/blender/sh0100_anim_main_v001.blend");
    assert.equal(first.body.absolute.linux, "/mnt/projects/moon/shots/sq010/sh0100/anim/publish/blender/sh0100_anim_main_v001.blend");

    const r = await register(1);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const rec = r.body.record;
    assert.equal(rec.type, "published_file");
    assert.deepEqual(rec.fields.task, { type: "task", id: ids.task });
    assert.deepEqual(rec.fields.entity, { type: "shot", id: ids.shot });
    assert.equal(rec.fields.version_number, 1);
    assert.equal(rec.fields.publish_type, "scene");
    assert.equal(rec.fields.name, "main");
    assert.equal(rec.fields.path, first.body.path);

    assert.equal((await plan()).body.version, 2);
    // Another name is another thing: it starts at version 1.
    assert.equal((await plan({ name: "cam" })).body.version, 1);
    // The same version twice is refused with the next free one.
    const dup = await register(1);
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.details.next, 2);
    // Skipping ahead is allowed; the next plan continues from there.
    assert.equal((await register(5)).status, 201);
    assert.equal((await plan()).body.version, 6);
  });

  test("concurrent publishes of the same version record it once", async () => {
    const results = await Promise.all([register(7), register(7), register(7)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409]);
  });

  test("publish records are ordinary records: visible, journaled, permission-checked", async () => {
    const q = await call("viewer", "POST", "/api/query", { type: "published_file", filter: { field: "task", op: "is", value: { type: "task", id: ids.task } }, sort: [{ field: "version_number" }] });
    assert.deepEqual(q.body.records.map((r: { fields: { version_number: number } }) => r.fields.version_number), [1, 5, 7]);
    // The viewer may plan (it reads) but may not create publish records.
    assert.equal((await plan({}, "shot_publish", "viewer")).status, 200);
    assert.equal((await register(8, {}, "viewer")).status, 403);
  });

  test("fields the project switched off are not written; the ones publishing needs are always used (ADR-0031)", async () => {
    const off = await call("admin", "PUT", `/api/projects/${ids.project}/fields`, { fields: { "published_file.sha256": false, "published_file.entity": false, "published_file.publish_type": false } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const r = await register(9);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual([r.body.record.fields.sha256 ?? null, r.body.record.fields.entity ?? null, r.body.record.fields.publish_type ?? null], [null, null, null]);
    assert.deepEqual(r.body.record.fields.task, { type: "task", id: ids.task });
    for (const key of ["path", "template", "version_number"]) {
      const refused = await call("admin", "PUT", `/api/projects/${ids.project}/fields`, { fields: { [`published_file.${key}`]: false } });
      assert.equal(refused.status, 400, key);
      assert.match(refused.body.error.message, /needed to record publishes/);
    }
    const schema = (await call("admin", "GET", `/api/schema?project=${ids.project}`)).body;
    const path = schema.entityTypes.find((t: { key: string }) => t.key === "published_file").fields.find((f: { key: string }) => f.key === "path");
    assert.equal(path.alwaysOn, "publish");
    assert.equal((await call("admin", "PUT", `/api/projects/${ids.project}/fields`, { fields: { "published_file.sha256": null, "published_file.entity": null, "published_file.publish_type": null } })).status, 200);
  });

  test("only publish templates can be published, and the version is required to register", async () => {
    assert.equal((await plan({}, "shot_work")).status, 400);
    assert.equal((await plan({}, "shot_root")).status, 400);
    assert.equal((await call("ann", "POST", "/api/publishes", { type: "task", id: ids.task, template: "shot_publish", values: work })).status, 400);
    assert.equal((await plan({}, "nope")).status, 404);
  });

  // Last: it changes the studio configuration.
  test("a type that becomes the publish type, or that a pinned project still publishes to, keeps its publish fields (ADR-0031)", async () => {
    const field = (key: string, type: string) => call("admin", "POST", "/api/schema/entity-types/alt_pub/fields", { key, label: key, type });
    assert.equal((await call("admin", "POST", "/api/schema/entity-types", { key: "alt_pub", label: "Alt publish" })).status, 201);
    for (const [key, type] of [["path", "text"], ["template", "text"], ["version_number", "number"]] as const) assert.equal((await field(key, type)).status, 201, key);
    // Not a publish type yet: its template field can be switched off.
    assert.equal((await call("admin", "PUT", `/api/projects/${ids.project}/fields`, { fields: { "alt_pub.template": false } })).status, 200);
    // The project now publishes to alt_pub; the switch no longer applies and publishing works right away.
    assert.equal((await call("admin", "PUT", `/api/pipeline/projects/${ids.project}`, { override: { publish: { entityType: "alt_pub" } } })).status, 200);
    const r = await register(1, { name: "alt" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.record.type, "alt_pub");
    assert.equal(r.body.record.fields.template, "shot_publish");

    // Pinned to the current studio version, the project keeps publishing to published_file after the studio moves.
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/published_file/fields/version_number", { required: false })).status, 200);
    const studio = (await call("admin", "GET", "/api/pipeline")).body;
    assert.equal((await call("admin", "PUT", `/api/pipeline/projects/${ids.project}`, { override: { base: studio.version } })).status, 200);
    assert.equal((await call("admin", "PUT", "/api/pipeline", { config: { ...studio.config, publish: { entityType: "alt_pub" } } })).status, 200);
    const refused = await call("admin", "PUT", `/api/projects/${ids.project}/fields`, { fields: { "published_file.version_number": false } });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error.message, /needed to record publishes/);
    assert.equal((await register(20)).status, 201, "the pinned project still publishes");
  });
});
