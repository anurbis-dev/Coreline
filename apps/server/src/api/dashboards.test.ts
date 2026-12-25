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

  test("linked widgets (ADR-0103): follows checked on save, cut per reader, the view read narrowed", async () => {
    const view = await call("admin", "POST", "/api/views", { entityType: "task", project: ids.p1, name: "All tasks", shared: true, definition: { fields: ["name", "status"] } });
    assert.equal(view.status, 201, JSON.stringify(view.body));
    const shots = { key: "shots", display: "grid", read: "view", type: "shot", body: { view: 999 } };
    const byStatus = { key: "shot_status", display: "pie", read: "aggregate", type: "shot", body: { type: "shot", groupBy: ["status"], aggregates: [{ op: "count" }] } };
    const tasks = { ...statusBars, key: "tasks", follow: { source: "shots", path: "entity:shot" } };
    const rows = { key: "task_rows", display: "grid", read: "view", type: "task", body: { view: view.body.id }, follow: { source: "shots", path: "entity:shot" } };
    const post = (widgets: unknown[], who = "ann") => call(who, "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Linked", visibility: "shared", definition: { widgets } });
    const ok = await post([shots, tasks, rows, byStatus, { ...statusBars, key: "by_shot_status", follow: { source: "shot_status", path: "entity:shot" } }]);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const refused = async (widgets: unknown[], re: RegExp) => {
      const r = await post(widgets);
      assert.equal(r.status, 400, JSON.stringify(widgets));
      assert.match(r.body.error?.message ?? "", re);
    };
    await refused([tasks], /not a widget of this dashboard/);
    await refused([shots, { ...tasks, follow: { source: "shots", path: "entity:asset" } }], /leads to "asset", not "shot"/);
    await refused([shots, { ...tasks, follow: { source: "shots", path: "entity" } }], /several types/);
    await refused([shots, { ...tasks, follow: { source: "shots", path: "nope" } }], /unknown field/);
    const kpi = { key: "kpi", display: "kpi", read: "aggregate", type: "task", body: { type: "task", aggregates: [{ op: "count" }] } };
    await refused([kpi, { ...tasks, follow: { source: "kpi", path: "" } }], /cannot be a source/);
    await refused([shots, { key: "n", display: "note", read: "none", body: {}, follow: { source: "shots", path: "" } }], /cannot follow/);
    // A cycle: two grids of the same type following each other.
    const a = { key: "a", display: "grid", read: "view", type: "shot", body: { view: 1 }, follow: { source: "b", path: "" } };
    const b = { key: "b", display: "grid", read: "view", type: "shot", body: { view: 2 }, follow: { source: "a", path: "" } };
    await refused([a, b], /cycle/);
    // Following itself is not a widget's shape.
    assert.equal((await post([{ ...shots, follow: { source: "shots", path: "" } }])).status, 400);
    // The built-in overview takes no follow.
    assert.equal((await call("admin", "PUT", `/api/projects/${ids.p1}/overview`, { widgets: [shots, tasks] })).status, 400);

    // Bob sees tasks but not shots: the shots grid is left out, and every widget following it with it.
    const id = ok.body.id as number;
    const forBob = await call("bob", "GET", `/api/dashboards/${id}`);
    assert.deepEqual(forBob.body.definition.widgets.map((w: { key: string }) => w.key), []);
    const forAnn = await call("ann", "GET", `/api/dashboards/${id}`);
    assert.deepEqual(forAnn.body.definition.widgets.map((w: { key: string }) => w.key), ["shots", "tasks", "task_rows", "shot_status", "by_shot_status"]);

    // The view read takes a narrowing, checked as the reader.
    const made = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "shot", fields: { project: { type: "project", id: ids.p1 }, code: "SH010" } },
        { op: "create", type: "shot", fields: { project: { type: "project", id: ids.p1 }, code: "SH020" } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const [s1, s2] = made.body.records.map((r: { id: number }) => r.id);
    const t = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "task", fields: { project: { type: "project", id: ids.p1 }, name: "Anim", entity: { type: "shot", id: s1 } } },
        { op: "create", type: "task", fields: { project: { type: "project", id: ids.p1 }, name: "Comp", entity: { type: "shot", id: s2 } } },
      ],
    });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    const narrowed = await call("ann", "POST", "/api/view", { view: view.body.id, project: ids.p1, filter: { field: "entity", op: "in", value: [{ type: "shot", id: s1 }] } });
    assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
    assert.deepEqual(narrowed.body.records.map((r: { fields: { name: string } }) => r.fields.name), ["Anim"]);
    assert.equal(JSON.stringify(narrowed.body.filter).includes(`"id":${s1}`), true);
    // Bob may not filter by a field he cannot see.
    assert.equal((await call("bob", "POST", "/api/view", { view: view.body.id, filter: { field: "bid", op: "gt", value: 1 } })).status, 400);
  });

  test("record context (ADR-0103): placeholders need a context type, fit their link, and the list is per type", async () => {
    const onShot = { ...statusBars, key: "shot_tasks", filter: { field: "entity", op: "is", value: { context: "record" } }, body: { ...statusBars.body, filter: { field: "entity", op: "is", value: { context: "record" } } } };
    const post = (definition: unknown) => call("ann", "POST", "/api/dashboards", { scope: "project", project: null, name: "Shot page", visibility: "shared", definition });
    assert.match((await post({ widgets: [onShot] })).body.error?.message ?? "", /about no type/);
    assert.match((await post({ widgets: [onShot], context: { type: "nope" } })).body.error?.message ?? "", /unknown entity type/);
    // A placeholder on a link that cannot point at the context type.
    assert.equal((await post({ widgets: [onShot], context: { type: "sequence" } })).status, 400);
    const ok = await post({ widgets: [onShot], context: { type: "shot" } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.definition.context, { type: "shot" });
    assert.equal(ok.body.context, "shot");
    // Pages about a record are listed for their type only.
    assert.ok((await list("ann", `scope=project&project=${ids.p1}&context=shot`)).includes("Shot page"));
    assert.ok(!(await list("ann", `scope=project&project=${ids.p1}`)).includes("Shot page"));
    assert.ok(!(await list("ann", `scope=project&project=${ids.p1}&context=asset`)).includes("Shot page"));
    // Bob cannot see shots: not listed for him, and the widget is not his.
    assert.ok(!(await list("bob", `scope=project&project=${ids.p1}&context=shot`)).includes("Shot page"));
    // A record page layout may name the dashboard as a tab.
    const layout = await call("admin", "PUT", "/api/record-layouts", { entityType: "shot", project: null, role: null, kind: "page", layout: { tabs: ["activity", `dashboard:${ok.body.id}`] } });
    assert.equal(layout.status, 200, JSON.stringify(layout.body));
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

  test("a grid set up in place: checked as the saver, cut per reader, read and paged as the reader (ADR-0103 slice 2)", async () => {
    const grid = (body: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ key: "open", display: "grid", read: "query", type: "task", body: { type: "task", ...body }, ...extra });
    const post = (who: string, widgets: unknown[], extra: Record<string, unknown> = {}) => call(who, "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Grid", definition: { widgets }, ...extra });
    const refused = async (w: unknown, re: RegExp, who = "ann") => {
      const r = await post(who, [w]);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.match(r.body.error?.message ?? "", re);
    };
    // Shape: columns, their count, sort and group keys, page size, the type in step with the widget's.
    await refused(grid({ columns: [] }), /not a valid widget/);
    await refused(grid({ columns: Array.from({ length: 13 }, (_, i) => `f${i}`) }), /not a valid widget/);
    await refused(grid({ columns: ["name", "name"] }), /not a valid widget/);
    await refused(grid({ columns: ["name"], limit: 51 }), /not a valid widget/);
    await refused(grid({ columns: ["name"], groupBy: [{ field: "status" }, { field: "due" }] }), /not a valid widget/);
    await refused(grid({ columns: ["name"] }, { type: "shot" }), /not a valid widget/);
    await refused(grid({ columns: ["name"], extra: 1 }), /not a valid widget/);
    // What the paths name, as the saver: unknown, hidden from them, through a multi-link, not sortable.
    await refused(grid({ columns: ["name", "nope"] }), /column "nope"/);
    await refused(grid({ columns: ["name", "assignees.name"] }), /column "assignees.name"/);
    await refused(grid({ columns: ["name"], sort: [{ field: "entity" }] }), /cannot sort/);
    await refused(grid({ columns: ["name"], groupBy: [{ field: "tags" }] }), /group "tags"/);
    await refused(grid({ columns: ["name"], filter: { field: "nope", op: "is", value: 1 } }), /filter/);
    await refused(grid({ columns: ["name", "bid"] }), /column "bid"/, "bob");
    await refused(grid({ columns: ["name"], filter: { field: "entity", op: "is", value: { context: "record" } } }), /about no type/);

    // Tasks of Moon to page through: 7 of them, two statuses.
    const shot = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "shot", fields: { code: "SH010", project: { type: "project", id: ids.p1 } } }] });
    const shotId = shot.body.records[0].id as number;
    const created = await call("admin", "POST", "/api/batch", {
      ops: [
        ...Array.from({ length: 7 }, (_, i) => ({
          op: "create",
          type: "task",
          fields: { name: `T${i}`, status: i < 3 ? "ip" : "wtg", bid: i, project: { type: "project", id: ids.p1 }, entity: { type: "shot", id: shotId } },
        })),
      ],
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const ok = await post("ann", [grid({ columns: ["name", "status", "entity:shot.code", "bid"], groupBy: [{ field: "status" }], sort: [{ field: "name", dir: "desc" }], limit: 3 })], { visibility: "shared" });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const id = ok.body.id as number;
    // Bob may not see the bid: the grid is not on his page, so the hidden field is never named to him.
    assert.deepEqual((await call("bob", "GET", `/api/dashboards/${id}`)).body.definition.widgets, []);
    const mine = (await call("ann", "GET", `/api/dashboards/${id}`)).body.definition.widgets[0];
    // The read the client composes (the shared gridReadBody), through read-many in the project.
    const { gridReadBody } = await import("@coreline/shared");
    const page = async (more: { cursor?: string | null; limit?: number } = {}) => {
      const r = await call("ann", "POST", "/api/read-many", { project: ids.p1, requests: [{ key: "g", read: "query", body: gridReadBody(mine.body, more) }] });
      assert.equal(r.body.results.g.status, 200, JSON.stringify(r.body.results.g.body));
      return r.body.results.g.body as { records: Array<{ fields: Record<string, unknown>; columns?: Record<string, unknown> }>; nextCursor: string | null };
    };
    const first = await page();
    // Grouped by status in its choices' order (ip before wtg), then by name, descending.
    assert.deepEqual(first.records.map((r) => r.fields.name), ["T2", "T1", "T0"]);
    assert.equal(first.records[0]!.fields.status, "ip");
    assert.equal(first.records[0]!.columns?.["entity:shot.code"], "SH010");
    assert.ok(first.nextCursor);
    const second = await page({ cursor: first.nextCursor });
    assert.deepEqual(second.records.map((r) => r.fields.name), ["T6", "T5", "T4"]);
    // A refresh keeps the rows held in one read.
    assert.deepEqual((await page({ limit: 6 })).records.map((r) => r.fields.name), ["T2", "T1", "T0", "T6", "T5", "T4"]);
    // The same read by Bob of a body naming the bid is refused by the route as the reader.
    const bobRead = await call("bob", "POST", "/api/read-many", { project: ids.p1, requests: [{ key: "g", read: "query", body: gridReadBody({ ...mine.body, sort: [{ field: "bid" }] }) }] });
    assert.equal(bobRead.body.results.g.status, 400);
    // On a page about a shot, the record placeholder is checked with a stand-in shot.
    const onShot = grid({ columns: ["name"], filter: { field: "entity", op: "is", value: { context: "record" } } });
    const shotPage = await call("ann", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Shot grid", definition: { widgets: [onShot], context: { type: "shot" } } });
    assert.equal(shotPage.status, 201, JSON.stringify(shotPage.body));
    // A follower of an in-place grid of shots: the grid is a source of rows.
    const shots = { key: "shots", display: "grid", read: "query", type: "shot", body: { type: "shot", columns: ["code"] } };
    const follower = { ...grid({ columns: ["name"] }), follow: { source: "shots", path: "entity:shot" } };
    assert.equal((await post("ann", [shots, follower])).status, 201);
    // Studio-wide types too.
    assert.equal((await post("ann", [{ key: "people", display: "grid", read: "query", type: "person", body: { type: "person", columns: ["name", "department.name"] } }])).status, 201);
  });

  test("slice 4 widgets (ADR-0103): a web page, an activity feed, a record's fields, a strip of media", async () => {
    const post = (who: string, widgets: unknown[], extra: Record<string, unknown> = {}) => call(who, "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Slice 4", visibility: "shared", definition: { widgets, ...extra } });
    const refused = async (widgets: unknown[], re: RegExp, extra: Record<string, unknown> = {}) => {
      const r = await post("ann", widgets, extra);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.match(r.body.error?.message ?? "", re);
    };
    const web = (url: string, extra: Record<string, unknown> = {}) => ({ key: "wiki", display: "web", read: "none", body: {}, options: { url }, ...extra });
    const tasks = { key: "tasks", display: "grid", read: "query", type: "task", body: { type: "task", columns: ["name"] } };
    const byStatus = { ...statusBars, key: "by_status" };
    const shotCtx = { context: { type: "shot" } };

    // A web page: https only, tokens after the host, known tokens, a record token on a page about a type, a selection
    // token with a follow, fields that exist.
    await refused([web("http://wiki.example.com/")], /only https/);
    await refused([web("https://{record.code}.example.com/")], /follow the host/);
    await refused([web("https://wiki.example.com/{shot.id}")], /unknown token/);
    await refused([web("https://wiki.example.com/{record.id}")], /about no type/);
    await refused([web("https://wiki.example.com/{selection.id}")], /must follow a grid or a strip/);
    await refused([web("https://wiki.example.com/{record.nope}")], /not a field of shot/, shotCtx);
    await refused([tasks, web("https://wiki.example.com/{selection.nope}", { follow: { source: "tasks", path: "" } })], /not a field of task/);
    await refused([byStatus, web("https://wiki.example.com/{selection.id}", { follow: { source: "by_status", path: "" } })], /not a chart/);
    await refused([tasks, web("https://wiki.example.com/{selection.id}", { follow: { source: "tasks", path: "entity:shot" } })], /path ""/);
    await refused([web("https://wiki.example.com/", { type: "task" })], /not a valid widget/);
    const page = await post("ann", [web("https://wiki.example.com/s/{record.code}?id={record.id}&p={project.id}")], shotCtx);
    assert.equal(page.status, 201, JSON.stringify(page.body));

    // A record's fields: a record to show (followed or this page's), its own fields; cut per reader, kept on save.
    const fields = (extra: Record<string, unknown> = {}) => ({ key: "info", display: "fields", read: "query", type: "task", body: { type: "task", limit: 1 }, options: { fields: ["name", "bid", "status"] }, ...extra });
    await refused([fields()], /must follow a grid or a strip of media, or show this page's record/);
    await refused([tasks, fields({ follow: { source: "tasks", path: "" }, options: { fields: ["name", "nope"] } })], /unknown field "nope"/);
    await refused([tasks, fields({ follow: { source: "tasks", path: "" }, options: { fields: [] } })], /not a valid widget/);
    const shotsGrid = { key: "shots", display: "grid", read: "query", type: "shot", body: { type: "shot", columns: ["code"] } };
    await refused([shotsGrid, fields({ follow: { source: "shots", path: "" } })], /shows task fields but follows "shots"/);
    const linked = await post("ann", [tasks, fields({ follow: { source: "tasks", path: "" } }), web("https://wiki.example.com/t/{selection.bid}", { follow: { source: "tasks", path: "" } })]);
    assert.equal(linked.status, 201, JSON.stringify(linked.body));
    // Bob may not see the bid: the fields widget lists name and status for him, and the web page naming the bid is not his.
    const asBob = await call("bob", "GET", `/api/dashboards/${linked.body.id}`);
    assert.deepEqual(asBob.body.definition.widgets.map((w: { key: string }) => w.key), ["tasks", "info"]);
    assert.deepEqual(asBob.body.definition.widgets[1].options.fields, ["name", "status"]);
    // A save by Bob keeps the field he cannot see: an administrator added it to Bob's own dashboard.
    const bobs = await post("bob", [tasks, fields({ follow: { source: "tasks", path: "" }, options: { fields: ["name"] } })]);
    assert.equal(bobs.status, 201, JSON.stringify(bobs.body));
    await call("admin", "PATCH", `/api/dashboards/${bobs.body.id}`, { definition: { widgets: [tasks, fields({ follow: { source: "tasks", path: "" }, options: { fields: ["name", "bid"] } })] } });
    const bobGot = await call("bob", "GET", `/api/dashboards/${bobs.body.id}`);
    assert.deepEqual(bobGot.body.definition.widgets[1].options.fields, ["name"]);
    const bobSaved = await call("bob", "PATCH", `/api/dashboards/${bobs.body.id}`, { definition: bobGot.body.definition });
    assert.equal(bobSaved.status, 200, JSON.stringify(bobSaved.body));
    const stored = (await db.pool.query("SELECT definition FROM dashboards WHERE id = $1", [bobs.body.id])).rows[0].definition;
    assert.deepEqual(stored.widgets[1].options.fields, ["name", "bid"]);
    const onPage = { ...fields({ body: { type: "task", limit: 1, filter: { field: "id", op: "is", value: { context: "record" } } } }) };
    assert.equal((await post("ann", [onPage], { context: { type: "task" } })).status, 201);

    // A strip of media is a row source: a record's fields and an activity feed follow its tile.
    const strip = { key: "media", display: "strip", read: "query", type: "version", body: { type: "version", sort: [{ field: "id", dir: "desc" }], limit: 12, columns: [{ key: "thumb", thumbnail: true }] } };
    const versionInfo = { key: "vinfo", display: "fields", read: "query", type: "version", body: { type: "version", limit: 1 }, options: { fields: ["code"] }, follow: { source: "media", path: "" } };
    const feed = (extra: Record<string, unknown> = {}) => ({ key: "feed", display: "activity", read: "activity", body: { types: ["task"], show: "changes", limit: 20 }, ...extra });
    const withStrip = await post("ann", [strip, versionInfo, feed({ follow: { source: "media", path: "" } })]);
    assert.equal(withStrip.status, 201, JSON.stringify(withStrip.body));
    // An activity feed: known types and kinds, one record at a time.
    await refused([feed({ body: { types: ["nope"] } })], /unknown entity type "nope"/);
    await refused([feed({ body: { show: "everything" } })], /not a valid widget/);
    await refused([tasks, feed({ body: { of: "record" }, follow: { source: "tasks", path: "" } })], /choose one/, { context: { type: "task" } });
    await refused([feed({ body: { of: "record" } })], /about no type/);

    // The feed's read narrows to its types: a task change shows, a shot change does not.
    const made = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "shot", fields: { code: "SH900", project: { type: "project", id: ids.p1 } } },
        { op: "create", type: "task", fields: { name: "Feed task", project: { type: "project", id: ids.p1 } } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const read = await call("ann", "POST", "/api/read-many", { project: ids.p1, requests: [{ key: "f", read: "activity", body: { types: ["task"], limit: 50 } }] });
    assert.equal(read.body.results.f.status, 200, JSON.stringify(read.body));
    const kinds = new Set(read.body.results.f.body.events.map((e: { type: string }) => e.type));
    assert.deepEqual([...kinds], ["task"]);
    const taskId = made.body.records[1].id as number;
    const recordFeed = await call("ann", "POST", "/api/read-many", { project: ids.p1, requests: [{ key: "f", read: "activity", body: { types: ["task"], type: "task", id: taskId, related: true } }] });
    assert.ok(recordFeed.body.results.f.body.events.every((e: { type: string; id: number }) => e.type === "task" && e.id === taskId));
    assert.equal((await call("ann", "GET", "/api/activity?types=Task")).status, 400);
  });

  test("the hosts web pages may embed: read by everyone, changed by administrators, journaled (ADR-0103 slice 4)", async () => {
    assert.deepEqual((await call("ann", "GET", "/api/embed-hosts")).body, { hosts: [] });
    assert.equal((await call("ann", "POST", "/api/embed-hosts", { host: "wiki.example.com" })).status, 403);
    const added = await call("admin", "POST", "/api/embed-hosts", { host: " https://Wiki.Example.com/page " });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual(added.body, { hosts: ["wiki.example.com"], added: true });
    assert.deepEqual((await call("admin", "POST", "/api/embed-hosts", { host: "wiki.example.com" })).body.added, false);
    assert.equal((await call("admin", "POST", "/api/embed-hosts", { host: "*.com" })).status, 400);
    await call("admin", "POST", "/api/embed-hosts", { host: "*.grafana.net" });
    assert.deepEqual((await call("ann", "GET", "/api/ui-settings")).body.settings["ui.embedHosts"], ["*.grafana.net", "wiki.example.com"]);
    assert.equal((await call("ann", "DELETE", "/api/embed-hosts/wiki.example.com")).status, 403);
    assert.equal((await call("admin", "DELETE", "/api/embed-hosts/nope.example.com")).status, 404);
    assert.deepEqual((await call("admin", "DELETE", "/api/embed-hosts/wiki.example.com")).body, { hosts: ["*.grafana.net"] });
    const evs = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_settings' ORDER BY seq")).rows.map((r) => r.changes["ui.embedHosts"]).filter(Boolean);
    assert.deepEqual(evs.at(-1), [["*.grafana.net", "wiki.example.com"], ["*.grafana.net"]]);
  });
});
