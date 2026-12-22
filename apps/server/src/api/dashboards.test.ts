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

describe("dashboards (ADR-0074)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const users: Record<string, number> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const list = async (who: string, q: string) => (await call(who, "GET", `/api/dashboards?${q}`)).body.dashboards?.map((d: { name: string }) => d.name);
  const events = async (id: number) => (await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_dashboard' AND entity_id = $1 ORDER BY seq", [id])).rows;

  const statusBars = {
    key: "by_status",
    display: "bar",
    title: "Tasks by status",
    type: "task",
    read: "aggregate",
    body: { type: "task", groupBy: [{ field: "status" }], aggregates: [{ op: "count" }] },
    grid: { x: 0, y: 0, w: 6, h: 3 },
    options: { labels: true, colors: { ip: "#3366ff" }, top: 10, others: true },
  };
  const bidSum = {
    key: "bid_by_status",
    display: "bar",
    type: "task",
    read: "aggregate",
    body: { type: "task", groupBy: [{ field: "status" }], aggregates: [{ op: "sum", field: "bid" }] },
    grid: { x: 6, y: 0, w: 6, h: 3 },
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    for (const [login, isAdmin] of [["admin", true], ["ann", false], ["bob", false], ["cat", false], ["dan", false]] as const) {
      const u = await auth.createUser({ login, name: login[0]!.toUpperCase() + login.slice(1), password: `${login}-password-1`, isAdmin });
      users[login] = u.id;
    }
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    // Bob sees tasks without their bid.
    await perms.saveRole("limited", "Limited", [
      { entityType: "project", ops: ["view"] },
      { entityType: "task", ops: ["view"], fields: { view: ["name", "status", "entity"] } },
    ]);
    await perms.saveRole("lead", "Lead", [{ entityType: "*", ops: ["view"] }]);
    await perms.assignRole("editor", { userId: users.ann! });
    await perms.assignRole("limited", { userId: users.bob! });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const who of ["admin", "ann", "bob", "cat", "dan"]) tokens[who] = (await auth.login(who, `${who}-password-1`))!.token;
    const res = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "project", fields: { name: "Sun", code: "sun" } },
      ],
    });
    ids.p1 = res.body.records[0].id;
    ids.p2 = res.body.records[1].id;
    // Cat is a lead in Moon only.
    await perms.assignRole("lead", { userId: users.cat! }, ids.p1);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("create, read, update with a version, delete; each change journaled in its transaction", async () => {
    const c = await call("ann", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: " Delivery ", definition: { widgets: [statusBars] } });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal(c.body.name, "Delivery");
    assert.equal(c.body.visibility, "private");
    assert.equal(c.body.editable, true);
    assert.deepEqual(c.body.definition.widgets[0].grid, statusBars.grid);
    const id = c.body.id as number;
    const got = await call("ann", "GET", `/api/dashboards/${id}`);
    assert.deepEqual(got.body.definition, { widgets: [statusBars] });

    const moved = { ...statusBars, grid: { x: 2, y: 1, w: 4, h: 2 } };
    const u = await call("ann", "PATCH", `/api/dashboards/${id}`, { definition: { widgets: [moved] }, version: 1 });
    assert.equal(u.status, 200);
    assert.equal(u.body.version, 2);
    // A save based on an older version is refused.
    const stale = await call("ann", "PATCH", `/api/dashboards/${id}`, { name: "Old", version: 1 });
    assert.equal(stale.status, 409);

    const evs = await events(id);
    assert.deepEqual(
      evs.map((e) => e.op),
      ["create", "update"],
    );
    assert.equal(evs[0].changes.dashboard[1].name, "Delivery");
    assert.deepEqual(evs[1].changes.dashboard[0].definition.widgets[0].grid, statusBars.grid);
    assert.deepEqual(evs[1].changes.dashboard[1].definition.widgets[0].grid, moved.grid);

    assert.equal((await call("ann", "DELETE", `/api/dashboards/${id}`)).status, 204);
    assert.equal((await call("ann", "GET", `/api/dashboards/${id}`)).status, 404);
    assert.equal((await events(id)).at(-1).op, "delete");
  });

  test("bad definitions are refused with a reason", async () => {
    const post = (definition: unknown, extra: Record<string, unknown> = {}) => call("ann", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "X", definition, ...extra });
    assert.equal((await post({ widgets: [{ ...statusBars, grid: { x: 10, y: 0, w: 4, h: 2 } }] })).status, 400, "outside the 12 columns");
    assert.equal((await post({ widgets: [{ ...statusBars, options: { bogus: true } }] })).status, 400, "unknown option");
    assert.equal((await post({ widgets: [{ ...statusBars, options: { colors: { ip: "red" } } }] })).status, 400, "colour not #rrggbb");
    assert.equal((await post({ widgets: [statusBars, statusBars] })).status, 400, "key twice");
    assert.equal((await post({ widgets: [], extra: 1 })).status, 400);
    const many = Array.from({ length: 21 }, (_, i) => ({ ...statusBars, key: `w${i}`, grid: undefined }));
    assert.match((await post({ widgets: many })).body.error?.message ?? "", /at most 20/);
    assert.equal((await post({ widgets: [] }, { scope: "studio" })).status, 400, "a studio dashboard has no project");
    assert.equal((await post({ widgets: [] }, { roles: ["nope"] })).status, 400, "unknown role");
  });

  test("who sees a dashboard: owner, shared, roles; administrators all but private ones in lists", async () => {
    const mk = async (name: string, extra: Record<string, unknown>, who = "ann") =>
      (await call(who, "POST", "/api/dashboards", { scope: "project", project: ids.p1, name, definition: { widgets: [statusBars] }, ...extra })).body.id as number;
    const priv = await mk("Mine", {});
    await mk("Team", { visibility: "shared" });
    // Ann may share only with roles she holds; an administrator with any.
    const refused = await call("ann", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "L", roles: ["lead"], definition: { widgets: [] } });
    assert.equal(refused.status, 400);
    const leads = await mk("Leads", { roles: ["lead"] }, "admin");
    await mk("Everywhere", { project: null, visibility: "shared" });
    assert.deepEqual(await list("ann", `scope=project&project=${ids.p1}`), ["Everywhere", "Team", "Mine"]);
    // The roles offered for sharing: the reader's own; every role for administrators.
    assert.deepEqual((await call("ann", "GET", `/api/dashboards?scope=project&project=${ids.p1}`)).body.roles.map((r: { key: string }) => r.key), ["editor"]);
    assert.deepEqual((await call("cat", "GET", `/api/dashboards?scope=project&project=${ids.p1}`)).body.roles.map((r: { key: string }) => r.key), ["lead"]);
    assert.ok((await call("admin", "GET", `/api/dashboards?scope=project&project=${ids.p1}`)).body.roles.length >= 3);
    assert.deepEqual(await list("ann", `scope=project&project=${ids.p2}`), ["Everywhere"]);
    // Cat holds "lead" in Moon: sees the role's dashboard there.
    assert.deepEqual(await list("cat", `scope=project&project=${ids.p1}`), ["Everywhere", "Leads", "Team"]);
    // Bob holds no lead role.
    assert.deepEqual(await list("bob", `scope=project&project=${ids.p1}`), ["Everywhere", "Team"]);
    assert.equal((await call("bob", "GET", `/api/dashboards/${leads}`)).status, 404);
    assert.equal((await call("bob", "GET", `/api/dashboards/${priv}`)).status, 404);
    // Administrators list every non-private one and open any by id.
    assert.deepEqual(await list("admin", `scope=project&project=${ids.p1}`), ["Everywhere", "Leads", "Team"]);
    assert.equal((await call("admin", "GET", `/api/dashboards/${priv}`)).status, 200);
    // Dan sees no project: the project's dashboards are not named to him.
    assert.equal((await call("dan", "GET", `/api/dashboards?scope=project&project=${ids.p1}`)).status, 404);
    assert.equal((await call("dan", "GET", `/api/dashboards/${leads}`)).status, 404);
    // Only the owner or an administrator changes one.
    const team = (await call("bob", "GET", `/api/dashboards?scope=project&project=${ids.p1}`)).body.dashboards.find((d: { name: string }) => d.name === "Team");
    assert.equal(team.editable, false);
    assert.equal((await call("bob", "PATCH", `/api/dashboards/${team.id}`, { name: "Mine now" })).status, 403);
    assert.equal((await call("admin", "PATCH", `/api/dashboards/${team.id}`, { name: "Team A" })).status, 200);
    // A roles dashboard whose roles all go away never widens to everyone.
    await db.pool.query("DELETE FROM dashboard_roles WHERE dashboard_id = $1", [leads]);
    assert.ok(!(await list("cat", `scope=project&project=${ids.p1}`)).includes("Leads"));
  });

  test("widgets naming a type or field the reader may not see are left out (rule 3)", async () => {
    const id = (
      await call("ann", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Bids", visibility: "shared", definition: { widgets: [statusBars, bidSum] } })
    ).body.id as number;
    const forAnn = await call("ann", "GET", `/api/dashboards/${id}`);
    assert.deepEqual(
      forAnn.body.definition.widgets.map((w: { key: string }) => w.key),
      ["by_status", "bid_by_status"],
    );
    const forBob = await call("bob", "GET", `/api/dashboards/${id}`);
    assert.deepEqual(
      forBob.body.definition.widgets.map((w: { key: string }) => w.key),
      ["by_status"],
    );
    assert.ok(!JSON.stringify(forBob.body).includes("bid"));
    // Made Bob's own: a save by an owner who cannot see a widget keeps that widget as it was.
    await db.pool.query("UPDATE dashboards SET owner_id = $1 WHERE id = $2", [users.bob, id]);
    const moved = { ...statusBars, grid: { x: 0, y: 2, w: 6, h: 3 } };
    const saved = await call("bob", "PATCH", `/api/dashboards/${id}`, { definition: { widgets: [moved] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.definition.widgets.map((w: { key: string }) => w.key), ["by_status"]);
    const stored = (await db.pool.query("SELECT definition FROM dashboards WHERE id = $1", [id])).rows[0].definition;
    assert.deepEqual(stored.widgets.map((w: { key: string }) => w.key), ["by_status", "bid_by_status"]);
    assert.deepEqual(stored.widgets[0].grid, moved.grid);
  });

  test("a studio dashboard shared with a role counts studio-wide holders only; a dashboard opens only where it belongs", async () => {
    const studio = (await call("admin", "POST", "/api/dashboards", { scope: "studio", name: "Leads only", roles: ["lead"], definition: { widgets: [] } })).body.id as number;
    // Cat holds "lead" only in Moon: naming Moon does not make her a studio-wide lead.
    assert.equal((await call("cat", "GET", `/api/dashboards/${studio}?project=${ids.p1}`)).status, 404);
    assert.equal((await call("cat", "GET", `/api/dashboards/${studio}`)).status, 404);
    assert.ok(!(await list("cat", `scope=studio&project=${ids.p1}`)).includes("Leads only"));
    // A dashboard of one project does not open under another.
    const moon = (await call("ann", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Moon only", visibility: "shared", definition: { widgets: [] } })).body.id as number;
    assert.equal((await call("ann", "GET", `/api/dashboards/${moon}?project=${ids.p1}`)).status, 200);
    assert.equal((await call("ann", "GET", `/api/dashboards/${moon}?project=${ids.p2}`)).status, 404);
    assert.equal((await call("admin", "GET", `/api/dashboards/${studio}?project=${ids.p1}`)).status, 404);
    // A dashboard of every project may be shared with a role held in one project; it shows to that role there.
    const every = await call("cat", "POST", "/api/dashboards", { scope: "project", project: null, name: "Every lead", roles: ["lead"], definition: { widgets: [] } });
    assert.equal(every.status, 201, JSON.stringify(every.body));
    assert.equal((await call("cat", "PATCH", `/api/dashboards/${every.body.id}`, { name: "Every lead 2", roles: ["lead"] })).status, 200);
  });

  test("a new widget whose key a hidden widget has gets another key", async () => {
    const id = (await call("admin", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Keys", definition: { widgets: [{ ...bidSum, key: "shots" }] } })).body.id as number;
    await db.pool.query("UPDATE dashboards SET owner_id = $1 WHERE id = $2", [users.bob, id]);
    const saved = await call("bob", "PATCH", `/api/dashboards/${id}`, { definition: { widgets: [{ ...statusBars, key: "shots" }] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const stored = (await db.pool.query("SELECT definition FROM dashboards WHERE id = $1", [id])).rows[0].definition;
    assert.deepEqual(stored.widgets.map((w: { key: string }) => w.key), ["shots_2", "shots"]);
    assert.equal(stored.widgets[1].body.aggregates[0].field, "bid");
  });

  test("studio dashboards and the overview's widgets with grid places", async () => {
    const s = await call("admin", "POST", "/api/dashboards", { scope: "studio", name: "Studio", visibility: "shared", definition: { widgets: [statusBars] } });
    assert.equal(s.status, 201);
    assert.deepEqual(await list("ann", "scope=studio"), ["Studio"]);
    assert.equal((await call("ann", "GET", "/api/dashboards?scope=project")).status, 400);
    // The overview list takes grid places and options too (ADR-0074).
    const o = await call("admin", "PUT", `/api/projects/${ids.p1}/overview`, { widgets: [statusBars] });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    const bad = await call("admin", "PUT", `/api/projects/${ids.p1}/overview`, { widgets: [{ ...statusBars, grid: { x: 0, y: 0, w: 0, h: 1 } }] });
    assert.equal(bad.status, 400);
  });
});
