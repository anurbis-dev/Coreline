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

describe("default views per project and role (ADR-0065)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let perms: PermissionService;
  const tokens: Record<string, string> = {};
  const users: Record<string, number> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const view = async (name: string, project: number | null, definition: unknown, shared = true) => {
    const r = await call("admin", "POST", "/api/views", { entityType: "task", project, name, shared, definition });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as number;
  };
  const put = (who: string, body: Record<string, unknown>) => call(who, "PUT", "/api/view-defaults", { entityType: "task", ...body });
  const defaultOf = async (who: string, project: number | null) => (await call(who, "GET", `/api/views?type=task${project === null ? "" : `&project=${project}`}`)).body.default;

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    for (const [login, isAdmin] of [["admin", true], ["ann", false], ["bob", false], ["cat", false]] as const) {
      const u = await auth.createUser({ login, name: login[0]!.toUpperCase() + login.slice(1), password: `${login}-password-1`, isAdmin });
      users[login] = u.id;
    }
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    // Bob sees tasks without their bid.
    await perms.saveRole("limited", "Limited", [
      { entityType: "project", ops: ["view"] },
      { entityType: "task", ops: ["view"], fields: { view: ["name", "status", "entity"] } },
    ]);
    // A lead may set default views where the role is held.
    await perms.saveRole("lead", "Lead", [{ entityType: "*", ops: ["view"] }], ["project_views"]);
    await perms.assignRole("editor", { userId: users.ann! });
    await perms.assignRole("limited", { userId: users.bob! });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const who of ["admin", "ann", "bob", "cat"]) tokens[who] = (await auth.login(who, `${who}-password-1`))!.token;
    const p = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Moon", code: "moon" } }, { op: "create", type: "project", fields: { name: "Sun", code: "sun" } }] });
    ids.p1 = p.body.records[0].id;
    ids.p2 = p.body.records[1].id;
    await perms.assignRole("lead", { userId: users.cat! }, ids.p1);
    ids.all = await view("All tasks", null, { fields: ["name", "status", "bid"] });
    ids.comp = await view("Comp", ids.p1!, { fields: ["name", "status"] });
    ids.bid = await view("Bid check", null, { filter: { field: "bid", op: "gt", value: 0 }, fields: ["name", "bid"] });
    ids.sun = await view("Sun only", ids.p2!, { fields: ["name"] });
    ids.mine = await view("Private", null, { fields: ["name"] }, false);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("a reader gets the first slot that applies: project before studio, role before everyone", async () => {
    assert.equal(await defaultOf("ann", ids.p1!), null);
    assert.equal((await put("admin", { project: null, role: null, view: ids.all })).status, 200);
    assert.deepEqual(await defaultOf("ann", ids.p1!), { view: ids.all, name: "All tasks", role: null, project: null });
    // Outside projects, only studio-wide slots count.
    assert.equal((await defaultOf("ann", null)).view, ids.all);
    assert.equal((await put("admin", { project: ids.p1, role: "editor", view: ids.comp })).status, 200);
    assert.deepEqual(await defaultOf("ann", ids.p1!), { view: ids.comp, name: "Comp", role: "editor", project: ids.p1 });
    assert.equal((await defaultOf("ann", ids.p2!)).view, ids.all);
    // A role Bob does not hold does not reach him.
    assert.equal((await defaultOf("bob", ids.p1!)).view, ids.all);
  });

  test("a view the reader cannot use is skipped, and the check says why", async () => {
    // Bob cannot see the bid: the view whose filter goes through it does not fit him.
    assert.equal((await put("admin", { project: ids.p1, role: "limited", view: ids.bid })).status, 200);
    assert.equal((await defaultOf("bob", ids.p1!)).view, ids.all);
    const check = await call("admin", "GET", `/api/view-defaults/check?type=task&project=${ids.p1}&user=${users.bob}`);
    assert.equal(check.status, 200, JSON.stringify(check.body));
    assert.equal(check.body.default.view, ids.all);
    assert.deepEqual(check.body.skipped.map((s: { view: number; reason: string }) => [s.view, s.reason]), [[ids.bid, "unfit"]]);
    assert.deepEqual(check.body.hidden, ["bid"]);
    // The view as Bob gets it leaves the bid out (rule 3).
    const bobsViews = (await call("bob", "GET", `/api/views?type=task&project=${ids.p1}`)).body.views;
    assert.deepEqual(bobsViews.find((v: { id: number }) => v.id === ids.all).definition.fields, ["name", "status"]);
    // A view no longer shared is skipped and not named.
    const all = (await call("admin", "GET", `/api/views/${ids.all}`)).body;
    assert.equal((await call("admin", "PATCH", `/api/views/${ids.all}`, { shared: false, version: all.version })).status, 200);
    assert.equal(await defaultOf("bob", ids.p1!), null);
    const unshared = await call("admin", "GET", `/api/view-defaults/check?type=task&project=${ids.p1}&user=${users.bob}`);
    assert.deepEqual(unshared.body.skipped.map((s: { name: string | null; reason: string }) => [s.name, s.reason]), [["Bid check", "unfit"], [null, "unshared"]]);
    assert.equal((await call("admin", "PATCH", `/api/views/${ids.all}`, { shared: true, version: all.version + 1 })).status, 200);
    assert.equal((await call("admin", "GET", `/api/view-defaults/check?type=task&user=999999`)).status, 404);
  });

  test("only administrators and holders of project_views may set or list slots, where they hold it", async () => {
    assert.equal((await put("ann", { project: ids.p1, role: null, view: ids.comp })).status, 403);
    assert.equal((await call("ann", "GET", `/api/views?type=task&project=${ids.p1}`)).body.canSetDefaults, false);
    assert.equal((await call("cat", "GET", `/api/views?type=task&project=${ids.p1}`)).body.canSetDefaults, true);
    assert.equal((await call("cat", "GET", `/api/views?type=task&project=${ids.p2}`)).body.canSetDefaults, false);
    assert.equal((await call("ann", "GET", `/api/view-defaults?type=task&project=${ids.p1}`)).status, 403);
    assert.equal((await call("ann", "GET", `/api/view-defaults/check?type=task&project=${ids.p1}&user=${users.bob}`)).status, 403);
    // Refused before the person is looked up: a missing person reads the same.
    assert.equal((await call("ann", "GET", `/api/view-defaults/check?type=task&project=${ids.p1}&user=999999`)).status, 403);
    // A project lead checks only people of the project: Bob, until he is a member of project 1.
    assert.equal((await call("cat", "GET", `/api/view-defaults/check?type=task&project=${ids.p1}&user=${users.bob}`)).status, 404);
    await db.pool.query("INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)", [ids.p1, users.bob]);
    assert.equal((await call("cat", "GET", `/api/view-defaults/check?type=task&project=${ids.p1}&user=${users.bob}`)).status, 200);
    // Cat leads project 1 only.
    assert.equal((await put("cat", { project: ids.p1, role: null, view: ids.comp })).status, 200);
    assert.equal((await put("cat", { project: ids.p2, role: null, view: ids.sun })).status, 403);
    assert.equal((await put("cat", { project: null, role: null, view: ids.all })).status, 403);
    const list = await call("cat", "GET", `/api/view-defaults?type=task&project=${ids.p1}`);
    assert.equal(list.status, 200);
    assert.equal(list.body.studio, false);
    assert.deepEqual(
      list.body.defaults.map((d: { project: number | null; role: { key: string } | null; view: { id: number } }) => [d.project, d.role?.key ?? null, d.view.id]),
      [
        [ids.p1, "editor", ids.comp],
        [ids.p1, "limited", ids.bid],
        [ids.p1, null, ids.comp],
        [null, null, ids.all],
      ],
    );
    assert.ok(list.body.roles.some((r: { key: string }) => r.key === "lead"));
  });

  test("a slot takes only a shared view of its type and project", async () => {
    assert.equal((await put("admin", { project: ids.p1, role: null, view: ids.mine })).status, 400);
    assert.equal((await put("ann", { project: ids.p1, role: null, view: ids.mine })).status, 403);
    assert.equal((await put("cat", { project: ids.p1, role: null, view: ids.mine })).status, 404);
    assert.equal((await put("admin", { project: ids.p1, role: null, view: ids.sun })).status, 400);
    assert.equal((await put("admin", { project: null, role: "editor", view: ids.comp })).status, 400);
    assert.equal((await put("admin", { project: ids.p1, role: "nobody", view: ids.comp })).status, 400);
    assert.equal((await call("admin", "PUT", "/api/view-defaults", { entityType: "shot", project: ids.p1, role: null, view: ids.comp })).status, 400);
  });

  test("setting, replacing and clearing a slot is journaled on the views concerned; a deleted view frees its slots", async () => {
    const before = Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s);
    assert.equal((await put("admin", { project: ids.p1, role: null, view: ids.all })).status, 200);
    const events = (await db.pool.query("SELECT entity_type, entity_id, changes FROM events WHERE seq > $1 ORDER BY seq", [before])).rows;
    const slot = { entityType: "task", project: ids.p1, role: null };
    assert.deepEqual(
      events.map((e) => [e.entity_type, Number(e.entity_id), e.changes.default]),
      [
        ["_view", ids.comp, [slot, null]],
        ["_view", ids.all, [null, slot]],
      ],
    );
    // Setting the same view again changes nothing and writes nothing.
    const mark = Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s);
    assert.equal((await put("admin", { project: ids.p1, role: null, view: ids.all })).status, 200);
    assert.equal(Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s), mark);
    assert.equal((await put("admin", { project: ids.p1, role: null, view: null })).status, 200);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM view_defaults WHERE project_id = $1 AND role_id IS NULL", [ids.p1])).rows[0].n, 0);
    assert.equal((await call("admin", "DELETE", `/api/views/${ids.comp}`)).status, 204);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM view_defaults WHERE view_id = $1", [ids.comp])).rows[0].n, 0);
    assert.equal((await defaultOf("ann", ids.p1!)).view, ids.all);
  });

  test("the Administrator role held in one project may set that project's defaults", async () => {
    await perms.assignRole("admin", { userId: users.ann! }, ids.p2);
    assert.equal((await put("ann", { project: ids.p2, role: null, view: ids.sun })).status, 200);
    assert.equal((await put("ann", { project: ids.p1, role: null, view: ids.all })).status, 403);
    await perms.unassignRole("admin", { userId: users.ann! }, ids.p2);
  });

  test("role abilities are checked, listed, journaled, and kept when a role is saved without them", async () => {
    assert.equal((await call("admin", "PUT", "/api/admin/roles/lead", { name: "Lead", rules: [{ entityType: "*", ops: ["view"] }], abilities: ["fly"] })).status, 400);
    assert.equal((await call("admin", "PUT", "/api/admin/roles/lead", { name: "Lead 2", rules: [{ entityType: "*", ops: ["view"] }] })).status, 200);
    const roles = (await call("admin", "GET", "/api/admin/roles")).body.roles;
    assert.deepEqual(roles.find((r: { key: string }) => r.key === "lead").abilities, ["project_views"]);
    assert.deepEqual(roles.find((r: { key: string }) => r.key === "editor").abilities, []);
    const mark = Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s);
    assert.equal((await call("admin", "PUT", "/api/admin/roles/lead", { name: "Lead", rules: [{ entityType: "*", ops: ["view"] }], abilities: [] })).status, 200);
    const events = (await db.pool.query("SELECT entity_type, actor_id, changes FROM events WHERE seq > $1", [mark])).rows;
    assert.deepEqual(events.map((e) => [e.entity_type, Number(e.actor_id), e.changes]), [["_role", users.admin, { abilities: [["project_views"], []] }]]);
    assert.equal((await put("cat", { project: ids.p1, role: null, view: ids.all })).status, 403);
  });
});
