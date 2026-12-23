import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { LoginLimiter, readCookie, sessionCookie } from "./auth-routes.ts";

test("cookie parsing", () => {
  assert.equal(readCookie("a=1; coreline_session=cts_x%3D; b=2", "coreline_session"), "cts_x=");
  assert.equal(readCookie(undefined, "x"), undefined);
  assert.equal(readCookie("x", "x"), "");
  // The cookie name from before the rename (ADR-0035) still counts; the new one wins.
  assert.equal(sessionCookie("cuetrack_session=cts_old"), "cts_old");
  assert.equal(sessionCookie("cuetrack_session=cts_old; coreline_session=cts_new"), "cts_new");
  assert.equal(sessionCookie("a=1"), undefined);
});

test("login limiter blocks after repeated failures within the window", () => {
  const l = new LoginLimiter(3, 1000, 5);
  for (let i = 0; i < 3; i++) l.fail(["login:a", "ip:1"], i);
  assert.equal(l.blocked(["login:a"], 10), true);
  assert.equal(l.blocked(["ip:1"], 10), false, "one person's typos do not block a shared address");
  for (let i = 0; i < 2; i++) l.fail(["login:b", "ip:1"], i);
  assert.equal(l.blocked(["ip:1"], 10), true);
  assert.equal(l.blocked(["login:b"], 10), false);
  assert.equal(l.blocked(["login:a"], 2000), false, "window expired");
});

describe("HTTP sign-in and access", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const req = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, opts: { payload?: unknown; token?: string; cookie?: string } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.cookie) headers.cookie = opts.cookie;
    const res = await app.inject({ method, url, headers, ...(opts.payload === undefined ? {} : { payload: opts.payload as object }) });
    const setCookie = res.headers["set-cookie"];
    return { status: res.statusCode, body: res.json(), setCookie: typeof setCookie === "string" ? [setCookie] : setCookie };
  };
  const login = async (l: string, p: string) => (await req("POST", "/api/auth/login", { payload: { login: l, password: p, returnToken: true } })).body.token as string;
  let admin = "";

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "cost", label: "Cost", type: "number" });
    const auth = new AuthService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms: new PermissionService(db.pool), secureCookies: true } });
    admin = await login("admin", "admin-password");
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("browser sign-in sets an HttpOnly cookie that authenticates, sign-out clears it", async () => {
    const r = await req("POST", "/api/auth/login", { payload: { login: "admin", password: "admin-password" } });
    assert.equal(r.status, 200);
    assert.equal("token" in r.body, false, "the token stays out of the body for browsers");
    assert.equal(r.setCookie!.length, 2);
    assert.match(r.setCookie![0]!, /^coreline_session=cts_[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    assert.match(r.setCookie![1]!, /^cuetrack_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Secure$/, "the old cookie is cleared");
    const cookie = r.setCookie![0]!.split(";")[0]!;
    assert.equal((await req("GET", "/api/auth/me", { cookie })).body.user.login, "admin");
    const out = await req("POST", "/api/auth/logout", { cookie });
    assert.equal(out.setCookie!.every((c) => /Max-Age=0/.test(c)), true);
    assert.equal((await req("GET", "/api/auth/me", { cookie })).status, 401);
  });

  test("the session names the cache epoch (server and permissions) and the schema versions per type (ADR-0057, ADR-0060)", async () => {
    const me = async () => (await req("GET", "/api/auth/me", { token: admin })).body as { cacheEpoch: string; metaVersion: number; typeVersions: Record<string, number> };
    const first = await me();
    assert.match(first.cacheEpoch, /^test:\d+$/);
    assert.equal((await me()).cacheEpoch, first.cacheEpoch, "stable while nothing changes");
    assert.equal(typeof first.typeVersions.task, "number");
    await new PermissionService(db.pool).bump();
    const afterPerms = await me();
    assert.notEqual(afterPerms.cacheEpoch, first.cacheEpoch);
    // A schema change moves the touched types and the metadata version, not the epoch.
    const r = await req("PATCH", "/api/schema/entity-types/task", { token: admin, payload: { description: "Work items" } });
    assert.equal(r.status < 300, true, JSON.stringify(r.body));
    const afterSchema = await me();
    assert.equal(afterSchema.cacheEpoch, afterPerms.cacheEpoch);
    assert.ok(afterSchema.metaVersion > afterPerms.metaVersion);
    assert.ok(afterSchema.typeVersions.task! > afterPerms.typeVersions.task!);
    for (const [type, v] of Object.entries(afterPerms.typeVersions)) if (type !== "task") assert.equal(afterSchema.typeVersions[type], v, type);
  });

  test("a session cookie from before the rename keeps the person signed in, and sign-out ends it", async () => {
    const r = await req("POST", "/api/auth/login", { payload: { login: "admin", password: "admin-password" } });
    const legacy = r.setCookie![0]!.split(";")[0]!.replace(/^coreline_session=/, "cuetrack_session=");
    assert.equal((await req("GET", "/api/auth/me", { cookie: legacy })).body.user.login, "admin");
    await req("POST", "/api/auth/logout", { cookie: legacy });
    assert.equal((await req("GET", "/api/auth/me", { cookie: legacy })).status, 401);
  });

  test("wrong passwords get one generic answer, then a temporary block", async () => {
    await req("POST", "/api/admin/users", { token: admin, payload: { login: "eve", name: "Eve", password: "eve-password-1" } });
    const wrong = await req("POST", "/api/auth/login", { payload: { login: "eve", password: "nope" } });
    const unknown = await req("POST", "/api/auth/login", { payload: { login: "nobody", password: "nope" } });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.body, unknown.body);
    for (let i = 0; i < 10; i++) await req("POST", "/api/auth/login", { payload: { login: "eve", password: "nope" } });
    assert.equal((await req("POST", "/api/auth/login", { payload: { login: "eve", password: "eve-password-1" } })).status, 429);
  });

  test("admin creates a user and a role; the user sees only what the role allows, over HTTP", async () => {
    const u = await req("POST", "/api/admin/users", { token: admin, payload: { login: "max", name: "Max", password: "max-password-1" } });
    assert.equal(u.status, 201);
    const max = await login("max", "max-password-1");
    assert.equal((await req("GET", "/api/schema", { token: max })).body.entityTypes.length, 0);
    assert.equal((await req("POST", "/api/query", { token: max, payload: { type: "task" } })).status, 400);

    await req("POST", "/api/batch", {
      token: admin,
      payload: { ops: [{ op: "create", type: "project", ref: "p", fields: { name: "P" } }, { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "t1", cost: 7340129 } }] },
    });
    assert.equal(
      (await req("PUT", "/api/admin/roles/viewer", { token: admin, payload: { name: "Viewer", rules: [{ entityType: "task", ops: ["view"], fields: { view: ["name"] } }] } })).status,
      200,
    );
    assert.equal((await req("POST", "/api/admin/roles/viewer/assignments", { token: admin, payload: { userId: u.body.user.id } })).status, 200);
    assert.equal((await req("POST", "/api/admin/groups", { token: admin, payload: { key: "artists", name: "Artists" } })).status, 201);
    assert.equal((await req("POST", "/api/admin/groups", { token: admin, payload: { key: "empty", name: "Empty" } })).status, 201);
    await req("POST", "/api/admin/groups/artists/members", { token: admin, payload: { userId: u.body.user.id } });
    assert.deepEqual((await req("GET", "/api/admin/groups", { token: admin })).body.groups, [
      { key: "artists", name: "Artists", members: [u.body.user.id] },
      { key: "empty", name: "Empty", members: [] },
    ]);

    const q = await req("POST", "/api/query", { token: max, payload: { type: "task" } });
    assert.equal(q.status, 200);
    assert.deepEqual(Object.keys(q.body.records[0].fields).sort(), ["created_at", "id", "name", "project", "updated_at"]);
    assert.equal(JSON.stringify(q.body).includes("7340129"), false, "the hidden value appears nowhere in the response");
    const write = await req("POST", "/api/batch", { token: max, payload: { ops: [{ op: "create", type: "task", fields: { project: { type: "project", id: 1 }, name: "x" } }] } });
    assert.equal(write.status, 403);
    for (const [method, url, payload] of [
      ["POST", "/api/schema/entity-types", { key: "asset", label: "Asset" }],
      ["GET", "/api/schema/export", undefined],
      ["GET", "/api/admin/users", undefined],
      ["GET", "/api/admin/groups", undefined],
      ["PUT", "/api/admin/roles/x", { name: "X", rules: [] }],
      ["GET", `/api/admin/users/${u.body.user.id}/access`, undefined],
    ] as const) {
      assert.equal((await req(method, url, { token: max, payload })).status, 403, url);
    }

    // "Why can Max see this?": the compiled access as a matrix, for administrators.
    const access = await req("GET", `/api/admin/users/${u.body.user.id}/access`, { token: admin });
    assert.equal(access.status, 200);
    assert.deepEqual(access.body, {
      user: { id: u.body.user.id, login: "max", name: "Max" },
      admin: false,
      project: null,
      types: [{ key: "task", ops: { view: "all", create: "none", edit: "none", delete: "none" }, fields: { view: ["id", "created_at", "updated_at", "project", "name"], edit: [] } }],
      // Where it comes from: the roles held (directly or through a group) and the projects the person is a member of.
      roles: [{ key: "viewer", name: "Viewer", project: null, group: null }],
      memberOf: [],
    });
    assert.equal((await req("GET", `/api/admin/users/${u.body.user.id}/access?project=1`, { token: admin })).body.project, 1);
    assert.equal((await req("GET", "/api/admin/users/999999/access", { token: admin })).status, 404);
  });

  test("the schema says which fields the reader may change", async () => {
    const editable = async (token: string) =>
      Object.fromEntries(
        (await req("GET", "/api/schema", { token })).body.entityTypes
          .find((x: { key: string }) => x.key === "task")
          .fields.map((f: { key: string; editable: boolean }) => [f.key, f.editable]),
      );
    // Administrators may change every field but the built-in ones.
    assert.deepEqual(await editable(admin), { id: false, created_at: false, updated_at: false, project: false, thumbnail: true, name: true, cost: true });

    const u = await req("POST", "/api/admin/users", { token: admin, payload: { login: "nia", name: "Nia", password: "nia-password-1" } });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    const nia = await login("nia", "nia-password-1");
    const role = (rules: unknown) => req("PUT", "/api/admin/roles/namer", { token: admin, payload: { name: "Namer", rules } });
    assert.equal((await role([{ entityType: "task", ops: ["view", "edit"], fields: { edit: ["name"] } }])).status, 200);
    assert.equal((await req("POST", "/api/admin/roles/namer/assignments", { token: admin, payload: { userId: u.body.user.id } })).status, 200);
    assert.deepEqual(await editable(nia), { id: false, created_at: false, updated_at: false, project: false, thumbnail: false, name: true, cost: false });
    // Whether the reader may create the type at all (ADR-0069: "New" is offered only then).
    const creatable = async (token: string) => (await req("GET", "/api/schema", { token })).body.entityTypes.find((x: { key: string }) => x.key === "task").creatable;
    assert.equal(await creatable(admin), true);
    assert.equal(await creatable(nia), false);
    assert.equal((await role([{ entityType: "task", ops: ["view", "create", "edit"], fields: { edit: ["name"] } }])).status, 200);
    assert.equal(await creatable(nia), true);
    // Whether the reader may move the type to the Trash (ADR-0077: "Move to Trash" is offered only then).
    const deletable = async (token: string) => (await req("GET", "/api/schema", { token })).body.entityTypes.find((x: { key: string }) => x.key === "task").deletable;
    assert.equal(await deletable(admin), true);
    assert.equal(await deletable(nia), false);
    assert.equal((await role([{ entityType: "task", ops: ["view", "create", "edit", "delete"], fields: { edit: ["name"] } }])).status, 200);
    assert.equal(await deletable(nia), true);
    assert.equal((await role([{ entityType: "task", ops: ["view", "create", "edit"], fields: { edit: ["name"] } }])).status, 200);
    // A role that may create but not edit: the fields it may set on a new record are settable, none is editable.
    assert.equal((await role([{ entityType: "task", ops: ["view", "create"], fields: { edit: ["name"] } }])).status, 200);
    const fieldsOf = async (token: string) =>
      Object.fromEntries(
        (await req("GET", "/api/schema", { token })).body.entityTypes
          .find((x: { key: string }) => x.key === "task")
          .fields.filter((f: { builtin: boolean }) => !f.builtin)
          .map((f: { key: string; editable: boolean; settable: boolean }) => [f.key, [f.editable, f.settable]]),
      );
    assert.deepEqual(await fieldsOf(nia), { thumbnail: [false, false], name: [false, true], cost: [false, false] });
    // Without the edit operation no field is editable, whatever the field list says.
    assert.equal((await role([{ entityType: "task", ops: ["view"], fields: { edit: ["name"] } }])).status, 200);
    assert.deepEqual(await editable(nia), { id: false, created_at: false, updated_at: false, project: false, thumbnail: false, name: false, cost: false });

    // An editor in project B only: inside project A nothing is editable, inside B the role's fields are.
    const projects = await req("POST", "/api/batch", { token: admin, payload: { ops: [{ op: "create", type: "project", fields: { name: "A" } }, { op: "create", type: "project", fields: { name: "B" } }] } });
    const [pa, pb] = projects.body.records.map((r: { id: number }) => r.id);
    const ola = await req("POST", "/api/admin/users", { token: admin, payload: { login: "ola", name: "Ola", password: "ola-password-1" } });
    const olaToken = await login("ola", "ola-password-1");
    assert.equal((await req("PUT", "/api/admin/roles/b_editor", { token: admin, payload: { name: "B editor", rules: [{ entityType: "task", ops: ["view", "edit"], fields: { edit: ["cost"] } }] } })).status, 200);
    assert.equal((await req("POST", "/api/admin/roles/b_editor/assignments", { token: admin, payload: { userId: ola.body.user.id, projectId: pb } })).status, 200);
    const inProject = async (project: number) =>
      Object.fromEntries(
        (await req("GET", `/api/schema?project=${project}`, { token: olaToken })).body.entityTypes
          .find((x: { key: string }) => x.key === "task")
          .fields.filter((f: { builtin: boolean }) => !f.builtin)
          .map((f: { key: string; editable: boolean }) => [f.key, f.editable]),
      );
    assert.deepEqual(await inProject(pa), { thumbnail: false, name: false, cost: false });
    // A project role's create grant on projects is "this project": no new project meets it, so "New" is not offered.
    const pia = await req("POST", "/api/admin/users", { token: admin, payload: { login: "pia", name: "Pia", password: "pia-password-1" } });
    const piaToken = await login("pia", "pia-password-1");
    assert.equal((await req("PUT", "/api/admin/roles/b_maker", { token: admin, payload: { name: "B maker", rules: [{ entityType: "*", ops: ["view", "create"] }] } })).status, 200);
    assert.equal((await req("POST", "/api/admin/roles/b_maker/assignments", { token: admin, payload: { userId: pia.body.user.id, projectId: pb } })).status, 200);
    const piaTypes = (await req("GET", `/api/schema?project=${pb}`, { token: piaToken })).body.entityTypes;
    assert.deepEqual(["project", "task"].map((k) => piaTypes.find((x: { key: string }) => x.key === k).creatable), [false, true]);
    assert.deepEqual(await inProject(pb), { thumbnail: false, name: false, cost: true });

    // "View as user": where the access comes from. A role through a group, a project role that counts only inside its
    // project, and the projects the person is a member of.
    assert.equal((await req("POST", "/api/admin/groups", { token: admin, payload: { key: "fx_leads", name: "FX Leads" } })).status < 300, true);
    assert.equal((await req("POST", "/api/admin/groups/fx_leads/members", { token: admin, payload: { userId: ola.body.user.id } })).status, 200);
    assert.equal((await req("POST", "/api/admin/roles/viewer/assignments", { token: admin, payload: { group: "fx_leads" } })).status, 200);
    await db.pool.query("INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)", [pb, ola.body.user.id]);
    const where = async (project: number | null) => {
      const r = (await req("GET", `/api/admin/users/${ola.body.user.id}/access${project === null ? "" : `?project=${project}`}`, { token: admin })).body;
      return { roles: r.roles, memberOf: r.memberOf };
    };
    const viaGroup = { key: "viewer", name: "Viewer", project: null, group: { key: "fx_leads", name: "FX Leads" } };
    const inB = { key: "b_editor", name: "B editor", project: pb, group: null };
    assert.deepEqual(await where(null), { roles: [viaGroup, inB], memberOf: [pb] });
    assert.deepEqual(await where(pa), { roles: [viaGroup], memberOf: [pb] });
    assert.deepEqual(await where(pb), { roles: [viaGroup, inB], memberOf: [pb] });
  });

  test("a role stored in an old shape still works over HTTP, access report included", async (t) => {
    t.mock.method(console, "warn", () => {});
    await db.pool.query("INSERT INTO roles (key, name, rules) VALUES ('old_viewer', 'Old viewer', $1)", [
      JSON.stringify([{ entityType: "task", ops: ["view"], fields: [] }, { entityType: "project", ops: ["view"], where: null }]),
    ]);
    const u = await req("POST", "/api/admin/users", { token: admin, payload: { login: "olga", name: "Olga", password: "olga-password-1" } });
    assert.equal((await req("POST", "/api/admin/roles/old_viewer/assignments", { token: admin, payload: { userId: u.body.user.id } })).status, 200);
    const olga = await login("olga", "olga-password-1");
    const q = await req("POST", "/api/query", { token: olga, payload: { type: "task" } });
    assert.equal(q.status, 200);
    assert.equal(q.body.records[0].fields.cost, 7340129, "fields: [] still means all fields");
    assert.equal((await req("POST", "/api/query", { token: olga, payload: { type: "project" } })).status, 400, "the where: null rule grants nothing");
    const access = await req("GET", `/api/admin/users/${u.body.user.id}/access`, { token: admin });
    assert.equal(access.status, 200);
    assert.deepEqual(access.body.types, [{ key: "task", ops: { view: "all", create: "none", edit: "none", delete: "none" }, fields: { view: "all", edit: [] } }]);
    // Saving the same rules again is refused with a message, so the old shape is not written anew.
    const resave = await req("PUT", "/api/admin/roles/old_viewer", { token: admin, payload: { name: "Old viewer", rules: [{ entityType: "project", ops: ["view"], where: null }] } });
    assert.equal(resave.status, 403);
    assert.match(resave.body.error.message, /where must be a filter/);
  });

  test("API keys authenticate as their user until revoked", async () => {
    const created = await req("POST", "/api/auth/api-keys", { token: admin, payload: { name: "pipeline" } });
    assert.equal(created.status, 201);
    const key = created.body.token as string;
    assert.equal((await req("GET", "/api/auth/me", { token: key })).body.via, "api_key");
    assert.equal((await req("DELETE", `/api/auth/api-keys/${created.body.id}`, { token: admin })).status, 200);
    assert.equal((await req("GET", "/api/auth/me", { token: key })).status, 401);
  });

  test("deactivating a user ends their sessions; admins cannot lock themselves out", async () => {
    const u = await req("POST", "/api/admin/users", { token: admin, payload: { login: "zed", name: "Zed", password: "zed-password-1" } });
    const zed = await login("zed", "zed-password-1");
    assert.equal((await req("PATCH", `/api/admin/users/${u.body.user.id}`, { token: admin, payload: { active: false } })).status, 200);
    assert.equal((await req("GET", "/api/auth/me", { token: zed })).status, 401);
    const me = (await req("GET", "/api/auth/me", { token: admin })).body.user.id;
    assert.equal((await req("PATCH", `/api/admin/users/${me}`, { token: admin, payload: { isAdmin: false } })).status, 400);
  });
});
