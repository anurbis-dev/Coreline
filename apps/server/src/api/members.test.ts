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

describe("project members", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, json?: unknown) => {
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
});
