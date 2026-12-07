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

describe("pipeline configuration and paths", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  let studio: { config: Record<string, any> };
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    studio = JSON.parse(await readFile(new URL("pipeline-default.json", templates), "utf8"));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    // Ann sees everything; Bob does not see sequences.
    await perms.saveRole("all", "All", [{ entityType: "*", ops: ["view"] }]);
    await perms.saveRole("no_seq", "No sequences", ["project", "shot", "step", "task", "asset"].map((t) => ({ entityType: t, ops: ["view"] as const })));
    await perms.assignRole("all", { userId: 2 });
    await perms.assignRole("no_seq", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;

    const P = (ref: string) => ({ type: "project", ref });
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "step", ref: "anim", fields: { code: "anim" } },
        { op: "create", type: "sequence", ref: "sq", fields: { project: P("p"), code: "sq010" } },
        { op: "create", type: "shot", ref: "sh", fields: { project: P("p"), code: "sh0100", sequence: { type: "sequence", ref: "sq" } } },
        { op: "create", type: "shot", ref: "sh2", fields: { project: P("p"), code: "sh 0200", sequence: { type: "sequence", ref: "sq" } } },
        { op: "create", type: "task", ref: "t", fields: { project: P("p"), name: "animate", entity: { type: "shot", ref: "sh" }, step: { type: "step", ref: "anim" } } },
        { op: "create", type: "task", ref: "t2", fields: { project: P("p"), name: "animate", entity: { type: "shot", ref: "sh2" }, step: { type: "step", ref: "anim" } } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    for (const [i, name] of ["project", "step", "sequence", "shot", "shot2", "task", "task2"].entries()) ids[name] = seeded.body.records[i].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("administrators save the studio configuration; it is validated against the schema and journaled", async () => {
    assert.equal((await call("ann", "GET", "/api/pipeline")).body.version, null);
    assert.equal((await call("ann", "PUT", "/api/pipeline", studio)).status, 403);
    const broken = structuredClone(studio);
    broken.config.templates.shot_root.path = "{shot.nofield}";
    const bad = await call("admin", "PUT", "/api/pipeline", broken);
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.details.problems.join(), /unknown field "shot.nofield"/);
    assert.deepEqual(bad.body.error.details.issues.find((i: { code: string }) => i.code === "templateUnknownField")?.params, { template: "shot_root", token: "shot.nofield" });
    const saved = await call("admin", "PUT", "/api/pipeline", { ...studio, expectedVersion: null });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((await call("admin", "PUT", "/api/pipeline", { ...studio, expectedVersion: null })).status, 409, "a stale editor is refused");
    assert.equal((await call("ann", "GET", "/api/pipeline")).body.version, saved.body.version);
    const ev = (await db.pool.query("SELECT entity_type, op FROM events ORDER BY seq DESC LIMIT 1")).rows[0];
    assert.deepEqual(ev, { entity_type: "_pipeline", op: "update" });
  });

  test("a task resolves to its folders and files on every system", async () => {
    const r = await call("ann", "POST", "/api/paths/resolve", { type: "task", id: ids.task, values: { version: 3, app: "blender", ext: "blend" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.project, ids.project);
    assert.deepEqual(r.body.context.shot, { id: ids.shot });
    const t = Object.fromEntries(r.body.templates.map((x: { key: string }) => [x.key, x]));
    assert.equal(t.shot_work.path, "moon/shots/sq010/sh0100/anim/work/blender/sh0100_anim_main_v003.blend");
    assert.equal(t.shot_work.absolute.windows, "P:\\projects\\moon\\shots\\sq010\\sh0100\\anim\\work\\blender\\sh0100_anim_main_v003.blend");
    assert.equal(t.shot_root.absolute.linux, "/mnt/projects/moon/shots/sq010/sh0100");
    // Asset templates do not fit a shot task: the missing entity tokens say why.
    assert.equal(t.asset_work.path, null);
    assert.ok(t.asset_work.missing.includes("asset.code"));
    // Free keys only: values from records cannot be overridden.
    assert.equal((await call("ann", "POST", "/api/paths/resolve", { type: "task", id: ids.task, values: { "shot.code": "x" } })).status, 400);
  });

  test("permissions shape what a reader can resolve", async () => {
    // Bob cannot see sequences, so shot paths (which need sequence.code) are not offered to him.
    const r = await call("bob", "POST", "/api/paths/resolve", { type: "task", id: ids.task });
    assert.equal(r.status, 200);
    const shotRoot = r.body.templates.find((x: { key: string }) => x.key === "shot_root");
    assert.deepEqual(shotRoot.missing, ["sequence.code"]);
    assert.equal("sequence" in r.body.context, false);
    assert.equal((await call("bob", "POST", "/api/paths/resolve", { type: "sequence", id: ids.sequence })).status, 404);
  });

  test("a value that is unsafe in a path is reported, not rewritten", async () => {
    const r = await call("ann", "POST", "/api/paths/resolve", { type: "task", id: ids.task2, templates: ["shot_root"] });
    assert.equal(r.body.templates[0].path, null);
    assert.match(r.body.templates[0].error, /cannot be used in a path/);
  });

  test("a path reads back into its records, and finds the task it belongs to", async () => {
    const p = "P:\\projects\\moon\\shots\\sq010\\sh0100\\anim\\work\\blender\\sh0100_anim_main_v003.blend";
    const r = await call("ann", "POST", "/api/paths/parse", { path: p, project: ids.project, find: "task" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const m = r.body.matches[0];
    assert.equal(m.template, "shot_work");
    assert.equal(m.values.version, 3);
    assert.deepEqual(m.records, { project: { id: ids.project }, sequence: { id: ids.sequence }, shot: { id: ids.shot }, step: { id: ids.step } });
    assert.deepEqual(m.found, [{ type: "task", id: ids.task }]);
    assert.deepEqual((await call("ann", "POST", "/api/paths/parse", { path: "/tmp/elsewhere.txt", project: ids.project })).body.matches, []);
  });

  test("a project overrides part of the studio configuration", async () => {
    assert.equal((await call("ann", "PUT", `/api/pipeline/projects/${ids.project}`, { override: {} })).status, 403);
    const bad = await call("admin", "PUT", `/api/pipeline/projects/${ids.project}`, { override: { templates: { shot_step: null } } });
    assert.equal(bad.status, 400, "removing a template others build on is refused");
    const saved = await call("admin", "PUT", `/api/pipeline/projects/${ids.project}`, { override: { roots: { projects: { linux: "/fast/moon" } } } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const eff = await call("ann", "GET", `/api/pipeline/projects/${ids.project}/effective`);
    assert.deepEqual(eff.body.config.roots.projects, { linux: "/fast/moon" });
    const r = await call("ann", "POST", "/api/paths/resolve", { type: "task", id: ids.task, templates: ["shot_root"] });
    assert.deepEqual(r.body.templates[0].absolute, { linux: "/fast/moon/moon/shots/sq010/sh0100" });
    // A studio change that would break a project's configuration is refused.
    await call("admin", "PUT", `/api/pipeline/projects/${ids.project}`, {
      override: { roots: { projects: { linux: "/fast/moon" } }, templates: { shot_notes: { root: "projects", path: "@shot_root/notes/{shot.code}.txt" } } },
    });
    const breaking = structuredClone(studio);
    for (const k of ["shot_root", "shot_step", "shot_work", "shot_publish", "shot_render", "shot_review"]) delete breaking.config.templates[k];
    const refused = await call("admin", "PUT", "/api/pipeline", breaking);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.details.project, ids.project);
    assert.match(refused.body.error.details.problems.join(), /unknown template "shot_root"/);
  });
  test("a pinned project keeps its paths while the studio configuration moves on", async () => {
    const studioNow = (await call("ann", "GET", "/api/pipeline")).body.version;
    const before = await call("ann", "POST", "/api/paths/resolve", { type: "task", id: ids.task, templates: ["shot_root"] });
    const pin = await call("admin", "PUT", `/api/pipeline/projects/${ids.project}`, { override: { base: studioNow } });
    assert.equal(pin.status, 200, JSON.stringify(pin.body));
    assert.equal((await call("admin", "PUT", `/api/pipeline/projects/${ids.project}`, { override: { base: 99_999 } })).status, 400);
    // The studio renames the shots folder; the pinned project is not checked against it and keeps its paths.
    const moved = structuredClone(studio);
    moved.config.templates.shot_root.path = "@project_root/sequences/{sequence.code}/{shot.code}";
    for (const k of ["shot_step", "shot_work", "shot_publish", "shot_render", "shot_review"]) delete moved.config.templates[k];
    assert.equal((await call("admin", "PUT", "/api/pipeline", moved)).status, 200);
    const after = await call("ann", "POST", "/api/paths/resolve", { type: "task", id: ids.task, templates: ["shot_root"] });
    assert.equal(after.body.templates[0].path, before.body.templates[0].path);
    const eff = await call("ann", "GET", `/api/pipeline/projects/${ids.project}/effective`);
    assert.deepEqual({ pinned: eff.body.pinned, studio: eff.body.versions.studio }, { pinned: true, studio: studioNow });
    // The studio version a pinned project builds on can still be read.
    const old = await call("ann", "GET", `/api/pipeline?version=${studioNow}`);
    assert.equal(old.body.version, studioNow);
    assert.ok(old.body.config.templates.shot_step, "the earlier studio document");
    assert.equal((await call("ann", "GET", "/api/pipeline?version=99999")).status, 400);
    // The admin screen lists studio versions to pin to, with who saved each and when; readers may not list them.
    assert.equal((await call("ann", "GET", "/api/pipeline/history")).status, 403);
    const history = (await call("admin", "GET", "/api/pipeline/history")).body.versions;
    assert.ok(history.length >= 2);
    assert.ok(history[0].version > history[1].version, "newest first");
    assert.deepEqual({ by: history[0].createdByName, iso: !Number.isNaN(Date.parse(history[0].createdAt)) && history[0].createdAt.endsWith("Z") }, { by: "Admin", iso: true });
    // Unpinning moves the project to the latest studio version.
    assert.equal((await call("admin", "PUT", `/api/pipeline/projects/${ids.project}`, { override: {} })).status, 200);
    const latest = await call("ann", "POST", "/api/paths/resolve", { type: "task", id: ids.task, templates: ["shot_root"] });
    assert.equal(latest.body.templates[0].path, "moon/sequences/sq010/sh0100");
  });

  test("software plugins of a project configuration are validated and saved (ADR-0051)", async () => {
    const url = `/api/pipeline/projects/${ids.project}`;
    const version = (await call("admin", "GET", url)).body.version;
    const unknown = await call("admin", "PUT", url, { override: { software: { blender: { plugins: ["studio_tools"] } } }, expectedVersion: version });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error.details.problems.join(), /unknown plugin "studio_tools"/);
    const noIntegration = await call("admin", "PUT", url, { override: { software: { nuke: { plugins: ["coreline"] } } }, expectedVersion: version });
    assert.match(noIntegration.body.error.details.problems.join(), /no Coreline integration/);
    const saved = await call("admin", "PUT", url, { override: { software: { blender: { versions: ["4.2"], plugins: [] }, maya: {} } }, expectedVersion: version });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const eff = await call("ann", "GET", `${url}/effective`);
    assert.deepEqual(eff.body.config.software, { blender: { versions: ["4.2"], plugins: [] }, maya: {} });
    const ev = (await db.pool.query("SELECT entity_type, entity_id, project_id FROM events ORDER BY seq DESC LIMIT 1")).rows[0];
    assert.deepEqual(ev, { entity_type: "_pipeline", entity_id: ids.project, project_id: ids.project });
  });
});
