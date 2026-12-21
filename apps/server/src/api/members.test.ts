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

describe("project members", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const taskNames = async (who: string) =>
    ((await call(who, "POST", "/api/query", { type: "task", sort: [{ field: "name" }] })).body.records ?? []).map((r: { fields: { name: string } }) => r.fields.name);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
    // An artist sees the projects and tasks of the projects they are a member of.
    await perms.saveRole("artist", "Artist", [
      { entityType: "project", ops: ["view"], where: { field: "id", op: "in", value: { myProjects: true } } },
      { entityType: "task", ops: ["view"], where: { field: "project", op: "in", value: { myProjects: true } } },
    ]);
    await perms.saveRole("lead", "Lead", [{ entityType: "task", ops: ["view", "edit"] }]);
    await perms.assignRole("artist", { userId: ids.ann });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const p = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "m", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "project", ref: "s", fields: { name: "Sun", code: "sun" } },
        { op: "create", type: "task", fields: { project: { type: "project", ref: "m" }, name: "moon task" } },
        { op: "create", type: "task", fields: { project: { type: "project", ref: "s" }, name: "sun task" } },
      ],
    });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    ids.moon = p.body.records[0].id;
    ids.sun = p.body.records[1].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("membership drives { myProjects: true } rules, my projects, and project roles", async () => {
    assert.deepEqual(await taskNames("ann"), []);
    assert.deepEqual((await call("ann", "GET", "/api/me/projects")).body.projects, []);

    assert.equal((await call("ann", "PUT", `/api/projects/${ids.moon}/members/${ids.ann}`, {})).status, 403, "admins only");
    const added = await call("admin", "PUT", `/api/projects/${ids.moon}/members/${ids.ann}`, {});
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual(added.body.members.map((m: { user: { name: string }; roles: string[] }) => [m.user.name, m.roles]), [["Ann", []]]);
    assert.deepEqual(await taskNames("ann"), ["moon task"], "the cached access was refreshed");
    assert.deepEqual((await call("ann", "GET", "/api/me/projects")).body.projects.map((x: { display: string }) => x.display), ["Moon"]);
    assert.equal((await call("ann", "GET", `/api/projects/${ids.moon}/members`)).body.members.length, 1);
    assert.equal((await call("ann", "GET", `/api/projects/${ids.sun}/members`)).status, 404, "a project Ann cannot see");

    // A project role: lead in Sun lets Ann see Sun's tasks, without membership-based visibility of Sun itself.
    assert.equal((await call("admin", "PUT", `/api/projects/${ids.sun}/members/${ids.ann}`, { roles: ["nope"] })).status, 400);
    assert.equal((await call("admin", "PUT", `/api/projects/${ids.sun}/members/${ids.ann}`, { roles: ["lead"] })).status, 200);
    assert.deepEqual(await taskNames("ann"), ["moon task", "sun task"]);
    assert.deepEqual((await call("admin", "GET", `/api/projects/${ids.sun}/members`)).body.members[0].roles, ["lead"]);

    assert.equal((await call("admin", "DELETE", `/api/projects/${ids.sun}/members/${ids.ann}`)).status, 204);
    assert.equal((await call("admin", "DELETE", `/api/projects/${ids.sun}/members/${ids.ann}`)).status, 404);
    assert.deepEqual(await taskNames("ann"), ["moon task"], "removal takes the project roles too");
    const journal = await db.pool.query("SELECT count(*)::int AS n FROM events WHERE entity_type = '_member'");
    assert.equal(journal.rows[0].n, 3, "add, add with a role, remove; the rejected call wrote nothing");
  });

  test("{ myProjects: true } is only accepted where it means projects", async () => {
    const bad = await call("admin", "POST", "/api/query", { type: "task", filter: { field: "name", op: "in", value: { myProjects: true } } });
    assert.equal(bad.status, 400);
    const admin = await call("admin", "POST", "/api/query", { type: "task", filter: { field: "project", op: "in", value: { myProjects: true } } });
    assert.deepEqual(admin.body.records, [], "the admin is a member of nothing");
  });

  test("a new project copies another one's settings and team", async () => {
    const pipeline = await call("admin", "PUT", `/api/pipeline/projects/${ids.moon}`, { override: {} });
    assert.equal(pipeline.status, 200, JSON.stringify(pipeline.body));
    const types = await call("admin", "PUT", `/api/projects/${ids.moon}/entity-types`, { types: { episode: true } });
    assert.equal(types.status, 200, JSON.stringify(types.body));
    const created = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Mars", code: "mars" } }] });
    const mars = created.body.records[0].id;
    assert.equal((await call("admin", "POST", `/api/projects/${mars}/copy-settings`, { from: mars })).status, 400);
    const copied = await call("admin", "POST", `/api/projects/${mars}/copy-settings`, { from: ids.moon, members: true });
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    assert.equal(copied.body.members, 1);
    assert.deepEqual([copied.body.pipeline, copied.body.entityTypes], [true, 1]);
    const enabled = await call("admin", "GET", `/api/schema?project=${mars}`);
    assert.ok(JSON.stringify(enabled.body).includes("episode"));
    assert.deepEqual((await call("ann", "GET", "/api/me/projects")).body.projects.map((x: { display: string }) => x.display), ["Mars", "Moon"]);
  });

  test("copying from a project without switches clears the target's, in the schema too", async () => {
    const sun = ids.sun!;
    const episodeIn = async (project: number) => (await call("admin", "GET", `/api/schema?project=${project}`)).body.entityTypes.find((t: { key: string }) => t.key === "episode");
    assert.equal((await call("admin", "PUT", `/api/projects/${sun}/entity-types`, { types: { episode: true } })).status, 200);
    assert.equal((await episodeIn(sun)).enabledOverride, true);
    const created = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Venus", code: "venus" } }] });
    const venus = created.body.records[0].id;
    const copied = await call("admin", "POST", `/api/projects/${sun}/copy-settings`, { from: venus });
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    assert.equal(copied.body.entityTypes, 0);
    assert.equal((await episodeIn(sun)).enabledOverride, null, "the dropped switch is gone from the schema clients and the server use");
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "episode", fields: { project: { type: "project", id: sun } } }] })).status, 400, "back to the type's default: off");
  });
  test("a template project: views, overview and task templates copied; a new project from it in one transaction", async () => {
    const moon = ids.moon!;
    const widget = { key: "w", title: "Shots", display: "breakdown", read: "group-counts", type: "shot", body: { type: "shot", field: "status" } };
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL, "ui.overview": { widgets: [], projects: { [moon]: { widgets: [widget] } } } })).status, 200);
    const shared = await call("admin", "POST", "/api/views", { entityType: "shot", project: moon, name: "Hero shots", shared: true, definition: {} });
    assert.equal(shared.status, 201, JSON.stringify(shared.body));
    assert.equal((await call("admin", "POST", "/api/views", { entityType: "shot", project: moon, name: "Mine", definition: {} })).status, 201);
    // Moon's default slot (ADR-0065) goes to the copy of its view.
    assert.equal((await call("admin", "PUT", "/api/view-defaults", { entityType: "shot", project: moon, role: null, view: shared.body.id })).status, 200);
    // Moon's record layouts (ADR-0069) are copied too, slot by slot.
    const moonLayout = { sections: [{ title: "Cut", fields: ["code"] }] };
    assert.equal((await call("admin", "PUT", "/api/record-layouts", { entityType: "shot", kind: "page", project: moon, role: null, layout: moonLayout })).status, 200);
    const tmpl = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "task_template", fields: { name: "Moon only", entity_type: "shot", projects: [{ type: "project", id: moon }] } },
        { op: "create", type: "task_template", fields: { name: "Everywhere", entity_type: "shot" } },
      ],
    });
    assert.equal(tmpl.status, 200, JSON.stringify(tmpl.body));
    const [moonOnly, everywhere] = tmpl.body.records.map((r: { id: number }) => r.id);
    const projectsOf = async (id: number) => ((await call("admin", "GET", `/api/records/task_template/${id}`)).body.fields.projects ?? []).map((x: { id: number }) => x.id);

    // Only an administrator; the new project's own fields are checked as any create.
    assert.equal((await call("ann", "POST", "/api/projects/from-template", { from: moon, fields: { name: "X", code: "x" } })).status, 403);
    assert.equal((await call("admin", "POST", "/api/projects/from-template", { from: 999999, fields: { name: "X", code: "x" } })).status, 404);
    const made = await call("admin", "POST", "/api/projects/from-template", { from: moon, fields: { name: "Phobos", code: "phobos" }, views: true, overview: true, taskTemplates: true, members: true });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const phobos = made.body.project.id;
    assert.deepEqual([made.body.copied.views, made.body.copied.overview, made.body.copied.taskTemplates, made.body.copied.members], [1, true, 1, 1]);
    assert.ok(made.body.tx);
    assert.deepEqual((await call("admin", "GET", `/api/views?type=shot&project=${phobos}`)).body.views.filter((v: { project: number | null }) => v.project === phobos).map((v: { name: string; shared: boolean }) => [v.name, v.shared]), [["Hero shots", true]]);
    const phobosDefault = (await call("admin", "GET", `/api/views?type=shot&project=${phobos}`)).body.default;
    assert.deepEqual([phobosDefault.name, phobosDefault.project, phobosDefault.role], ["Hero shots", phobos, null]);
    assert.notEqual(phobosDefault.view, shared.body.id);
    assert.equal(made.body.copied.layouts, 1);
    const phobosLayouts = (await call("admin", "GET", `/api/record-layouts?type=shot&project=${phobos}`)).body.layouts;
    assert.deepEqual(phobosLayouts.filter((l: { project: number | null }) => l.project === phobos).map((l: { kind: string; role: unknown; layout: unknown }) => [l.kind, l.role, l.layout]), [["page", null, moonLayout]]);
    // Copying the layouts again leaves the slot the project already has.
    assert.equal((await call("admin", "POST", `/api/projects/${phobos}/copy-settings`, { from: moon, views: true })).body.layouts, 0);
    assert.deepEqual((await call("admin", "GET", "/api/settings")).body.settings["ui.overview"].projects[phobos], { widgets: [widget] });
    assert.deepEqual(await projectsOf(moonOnly), [moon, phobos]);
    assert.deepEqual(await projectsOf(everywhere), [], "a template for every project stays so");

    // Copying again into an existing project does not add it to a template twice.
    const again = await call("admin", "POST", `/api/projects/${phobos}/copy-settings`, { from: moon, taskTemplates: true });
    assert.deepEqual([again.status, again.body.taskTemplates, again.body.views, again.body.layouts], [200, 0, 0, 0]);

    // One Undo takes back the project and the templates' change.
    const undone = await call("admin", "POST", "/api/undo", { tx: made.body.tx });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.equal((await call("admin", "GET", `/api/records/project/${phobos}`)).body.deleted, true);
    assert.deepEqual(await projectsOf(moonOnly), [moon]);

    // A copy that fails leaves no project behind.
    const before = (await call("admin", "POST", "/api/count", { type: "project" })).body.count;
    const bad = await call("admin", "POST", "/api/projects/from-template", { from: moon, fields: { name: "Deimos", code: "deimos", nope: 1 } });
    assert.equal(bad.status, 400);
    assert.equal((await call("admin", "POST", "/api/count", { type: "project" })).body.count, before);

    // A deleted project's link left on a template does not stop the next copy; it is dropped from the list.
    const deimos = await call("admin", "POST", "/api/projects/from-template", { from: moon, fields: { name: "Deimos", code: "deimos" }, taskTemplates: true });
    assert.equal(deimos.status, 200, JSON.stringify(deimos.body));
    const gone = await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "project", id: deimos.body.project.id, version: deimos.body.project.version }] });
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    const titan = await call("admin", "POST", "/api/projects/from-template", { from: moon, fields: { name: "Titan", code: "titan" }, taskTemplates: true, overview: true, views: true });
    assert.equal(titan.status, 200, JSON.stringify(titan.body));
    assert.deepEqual(await projectsOf(moonOnly), [moon, titan.body.project.id]);
    // A missing target is still "not found", whatever is asked.
    assert.equal((await call("admin", "POST", "/api/projects/999999/copy-settings", { from: moon, taskTemplates: true })).status, 404);
  });
});
