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

describe("dashboard tabs, pins and default dashboards (ADR-0103 slice 3)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let perms: PermissionService;
  const tokens: Record<string, string> = {};
  const users: Record<string, number> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const events = async (id: number) => (await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_dashboard' AND entity_id = $1 ORDER BY seq", [id])).rows;

  const bars = (key: string, extra: Record<string, unknown> = {}) => ({
    key,
    display: "bar",
    type: "task",
    read: "aggregate",
    body: { type: "task", groupBy: [{ field: "status" }], aggregates: [{ op: "count" }] },
    ...extra,
  });
  const bidBars = (key: string) => ({ key, display: "bar", type: "task", read: "aggregate", body: { type: "task", groupBy: [{ field: "status" }], aggregates: [{ op: "sum", field: "bid" }] } });
  const mk = async (who: string, name: string, extra: Record<string, unknown> = {}) => {
    const r = await call(who, "POST", "/api/dashboards", { scope: "project", project: ids.p1, name, visibility: "shared", definition: { widgets: [bars("w")] }, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as number;
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    for (const [login, isAdmin] of [["admin", true], ["ann", false], ["bob", false], ["cat", false], ["dan", false]] as const) {
      users[login] = (await auth.createUser({ login, name: login[0]!.toUpperCase() + login.slice(1), password: `${login}-password-1`, isAdmin })).id;
    }
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    // Bob sees tasks without their bid.
    await perms.saveRole("limited", "Limited", [
      { entityType: "project", ops: ["view"] },
      { entityType: "task", ops: ["view"], fields: { view: ["name", "status", "entity"] } },
    ]);
    await perms.saveRole("lead", "Lead", [{ entityType: "*", ops: ["view"] }], ["project_dashboards"]);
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
    // Cat leads Moon only: she manages Moon's pins and defaults.
    await perms.assignRole("lead", { userId: users.cat! }, ids.p1);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("tabs: shape and limits refused with a reason; 20 widgets a tab, not a dashboard", async () => {
    const post = (definition: unknown) => call("ann", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "T", definition });
    const two = { widgets: [bars("a"), bars("b")], tabs: [{ key: "one", title: "One", widgets: ["a"] }, { key: "two", title: "Two", widgets: ["b"] }] };
    const ok = await post(two);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.definition.tabs, two.tabs);
    assert.match((await post({ ...two, tabs: [{ key: "one", title: "One", widgets: ["a"] }] })).body.error.message, /"b" is in no tab/);
    assert.match((await post({ widgets: [bars("a"), bars("b", { follow: { source: "a", path: "" } })], tabs: [{ key: "one", title: "1", widgets: ["a"] }, { key: "two", title: "2", widgets: ["b"] }] })).body.error.message, /another tab/);
    // 30 widgets in two tabs of 15: fine; 21 in one tab: refused.
    const many = Array.from({ length: 30 }, (_, i) => bars(`w${i}`));
    const fine = await post({ widgets: many, tabs: [{ key: "a", title: "A", widgets: many.slice(0, 15).map((w) => w.key) }, { key: "b", title: "B", widgets: many.slice(15).map((w) => w.key) }] });
    assert.equal(fine.status, 201, JSON.stringify(fine.body));
    assert.match((await post({ widgets: many.slice(0, 21), tabs: [{ key: "a", title: "A", widgets: many.slice(0, 21).map((w) => w.key) }] })).body.error.message, /at most 20/);
    assert.match((await post({ widgets: many.slice(0, 21) })).body.error.message, /at most 20/);
  });

  test("tabs per reader: a tab of hidden widgets is left out; a save keeps hidden widgets in their tab", async () => {
    const id = (
      await call("admin", "POST", "/api/dashboards", {
        scope: "project",
        project: ids.p1,
        name: "Money",
        visibility: "shared",
        definition: {
          widgets: [bars("a"), bidBars("bid"), bidBars("bid2"), bars("c")],
          tabs: [
            { key: "main", title: "Main", widgets: ["a", "bid2"] },
            { key: "money", title: "Money", widgets: ["bid"] },
            { key: "empty", title: "Later", widgets: [] },
            { key: "last", title: "Last", widgets: ["c"] },
          ],
        },
      })
    ).body.id as number;
    const forBob = (await call("bob", "GET", `/api/dashboards/${id}`)).body.definition;
    assert.deepEqual(
      forBob.tabs.map((t: { key: string; widgets: string[] }) => [t.key, t.widgets]),
      [
        ["main", ["a"]],
        ["empty", []],
        ["last", ["c"]],
      ],
    );
    assert.deepEqual(
      forBob.widgets.map((w: { key: string }) => w.key),
      ["a", "c"],
    );
    // Bob owns it now and saves without the "last" tab and with a new tab: the hidden widgets stay where they were.
    await db.pool.query("UPDATE dashboards SET owner_id = $1 WHERE id = $2", [users.bob, id]);
    const saved = await call("bob", "PATCH", `/api/dashboards/${id}`, {
      definition: { widgets: [bars("a"), bars("n")], tabs: [{ key: "main", title: "Main", widgets: ["a"] }, { key: "new", title: "New", widgets: ["n"] }] },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const stored = (await db.pool.query("SELECT definition FROM dashboards WHERE id = $1", [id])).rows[0].definition;
    assert.deepEqual(
      stored.tabs.map((t: { key: string; widgets: string[] }) => [t.key, t.widgets]),
      [
        ["main", ["a", "bid2"]],
        ["new", ["n"]],
        ["money", ["bid"]],
      ],
    );
  });

  test("pins: who may pin, where, no private or record pages, order, journal, and readers never get a dead tab", async () => {
    const shared = await mk("ann", "Delivery");
    const leadsOnly = await call("admin", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Leads", roles: ["lead"], definition: { widgets: [] } });
    const priv = await mk("ann", "Mine", { visibility: "private" });
    const record = await mk("ann", "Shot page", { definition: { widgets: [], context: { type: "shot" } } });
    const every = await mk("ann", "Everywhere", { project: null });
    const studio = (await call("admin", "POST", "/api/dashboards", { scope: "studio", name: "Studio", visibility: "shared", definition: { widgets: [] } })).body.id as number;

    // Ann holds no ability; Cat holds it in Moon only.
    assert.equal((await call("ann", "PUT", `/api/dashboards/${shared}/pin`, { project: ids.p1 })).status, 403);
    assert.equal((await call("cat", "PUT", `/api/dashboards/${every}/pin`, { project: null })).status, 403, "every project needs the ability studio-wide");
    assert.equal((await call("cat", "PUT", `/api/dashboards/${studio}/pin`, { project: null })).status, 403);
    assert.equal((await call("cat", "PUT", `/api/dashboards/${shared}/pin`, { project: ids.p2 })).status, 404, "she cannot see Sun");
    assert.equal((await call("cat", "PUT", `/api/dashboards/${priv}/pin`, { project: ids.p1 })).status, 404, "someone else's private one does not exist for her");
    assert.match((await call("admin", "PUT", `/api/dashboards/${priv}/pin`, { project: ids.p1 })).body.error?.message ?? "", /private|does not exist/);
    assert.match((await call("cat", "PUT", `/api/dashboards/${record}/pin`, { project: ids.p1 })).body.error.message, /record/);
    assert.match((await call("admin", "PUT", `/api/dashboards/${shared}/pin`, { project: ids.p2 })).body.error.message, /belongs to project/);
    assert.match((await call("admin", "PUT", `/api/dashboards/${studio}/pin`, { project: ids.p1 })).body.error.message, /top bar/);

    assert.equal((await call("cat", "PUT", `/api/dashboards/${shared}/pin`, { project: ids.p1 })).status, 200);
    assert.equal((await call("cat", "PUT", `/api/dashboards/${leadsOnly.body.id}/pin`, { project: ids.p1 })).status, 200);
    assert.equal((await call("cat", "PUT", `/api/dashboards/${every}/pin`, { project: ids.p1, position: 0 })).status, 200);
    assert.equal((await call("admin", "PUT", `/api/dashboards/${studio}/pin`, { project: null })).status, 200);

    const nav = async (who: string, project?: number) => (await call(who, "GET", `/api/dashboards/nav${project ? `?project=${project}` : ""}`)).body;
    assert.deepEqual(
      (await nav("cat", ids.p1)).pins.map((p: { name: string }) => p.name),
      ["Everywhere", "Delivery", "Leads"],
    );
    // Bob does not hold "lead": that pin is not his.
    assert.deepEqual(
      (await nav("bob", ids.p1)).pins.map((p: { name: string }) => p.name),
      ["Everywhere", "Delivery"],
    );
    assert.equal((await nav("bob", ids.p1)).canManage, false);
    assert.equal((await nav("cat", ids.p1)).canManage, true);
    assert.deepEqual((await nav("bob", ids.p2)).pins, []);
    assert.deepEqual(
      (await nav("bob")).pins.map((p: { name: string }) => p.name),
      ["Studio"],
    );
    // Dan sees no project.
    assert.equal((await call("dan", "GET", `/api/dashboards/nav?project=${ids.p1}`)).status, 404);
    // Made private later: only its owner still has the tab.
    await call("ann", "PATCH", `/api/dashboards/${shared}`, { visibility: "private" });
    assert.ok(!(await nav("bob", ids.p1)).pins.some((p: { name: string }) => p.name === "Delivery"));
    assert.ok((await nav("ann", ids.p1)).pins.some((p: { name: string }) => p.name === "Delivery"));
    await call("ann", "PATCH", `/api/dashboards/${shared}`, { visibility: "shared" });

    // Moved to the end, then unpinned; each journaled on the dashboard.
    assert.equal((await call("cat", "PUT", `/api/dashboards/${every}/pin`, { project: ids.p1, position: 9 })).body.position, 2);
    assert.equal((await call("cat", "DELETE", `/api/dashboards/${every}/pin?project=${ids.p1}`)).status, 204);
    assert.equal((await call("cat", "DELETE", `/api/dashboards/${every}/pin?project=${ids.p1}`)).status, 404);
    const pinEvents = (await events(every)).filter((e) => e.changes.pin).map((e) => e.changes.pin);
    assert.deepEqual(pinEvents, [
      [null, { project: ids.p1, position: 0 }],
      [
        { project: ids.p1, position: 0 },
        { project: ids.p1, position: 2 },
      ],
      [{ project: ids.p1, position: 2 }, null],
    ]);

    // The managers' list names someone else's private dashboard by id only.
    const slots = await call("cat", "GET", `/api/dashboards/slots?project=${ids.p1}`);
    assert.equal(slots.status, 200);
    assert.deepEqual(
      slots.body.pins.map((p: { dashboard: { name: string } }) => p.dashboard.name),
      ["Delivery", "Leads"],
    );
    assert.equal((await call("bob", "GET", `/api/dashboards/slots?project=${ids.p1}`)).status, 403);

    // A deleted dashboard frees its pins by cascade: no dead tab.
    assert.equal((await call("admin", "DELETE", `/api/dashboards/${leadsOnly.body.id}`)).status, 204);
    assert.deepEqual(
      (await nav("cat", ids.p1)).pins.map((p: { name: string }) => p.name),
      ["Delivery"],
    );

    // At most six a bar.
    for (let i = 0; i < 5; i++) assert.equal((await call("cat", "PUT", `/api/dashboards/${await mk("ann", `D${i}`)}/pin`, { project: ids.p1 })).status, 200);
    assert.match((await call("cat", "PUT", `/api/dashboards/${await mk("ann", "D7")}/pin`, { project: ids.p1 })).body.error.message, /at most 6/);
  });

  test("default dashboards: resolve this project before every project, a role before everyone; skipped when not visible", async () => {
    const team = await mk("ann", "Team page");
    const leads = (await call("admin", "POST", "/api/dashboards", { scope: "project", project: ids.p1, name: "Lead page", roles: ["lead"], definition: { widgets: [] } })).body.id as number;
    const every = await mk("ann", "Every page", { project: null });
    const studio = (await call("admin", "POST", "/api/dashboards", { scope: "studio", name: "S", visibility: "shared", definition: { widgets: [] } })).body.id as number;
    const landing = async (who: string, project = ids.p1) => (await call(who, "GET", `/api/dashboards/nav?project=${project}`)).body.landing;

    assert.equal(await landing("bob"), null);
    assert.equal((await call("ann", "PUT", "/api/dashboard-defaults", { project: ids.p1, role: null, dashboard: team })).status, 403);
    assert.equal((await call("cat", "PUT", "/api/dashboard-defaults", { project: null, role: null, dashboard: every })).status, 403);
    assert.match((await call("admin", "PUT", "/api/dashboard-defaults", { project: ids.p1, role: null, dashboard: studio })).body.error.message, /studio/);
    assert.match((await call("admin", "PUT", "/api/dashboard-defaults", { project: null, role: null, dashboard: team })).body.error.message, /every project/);
    assert.match((await call("admin", "PUT", "/api/dashboard-defaults", { project: ids.p1, role: "nope", dashboard: team })).body.error.message, /unknown role/);

    assert.equal((await call("admin", "PUT", "/api/dashboard-defaults", { project: null, role: null, dashboard: every })).status, 200);
    assert.equal((await landing("bob", ids.p2)).name, "Every page");
    assert.equal((await call("cat", "PUT", "/api/dashboard-defaults", { project: ids.p1, role: null, dashboard: team })).status, 200);
    assert.equal((await call("cat", "PUT", "/api/dashboard-defaults", { project: ids.p1, role: "lead", dashboard: leads })).status, 200);
    assert.deepEqual(await landing("cat"), { dashboard: leads, name: "Lead page", role: "lead", project: ids.p1 });
    assert.equal((await landing("bob")).name, "Team page");
    // Team page made private: Bob falls back to every project's default.
    await call("ann", "PATCH", `/api/dashboards/${team}`, { visibility: "private" });
    assert.equal((await landing("bob")).name, "Every page");
    await call("ann", "PATCH", `/api/dashboards/${team}`, { visibility: "shared" });

    // Replacing writes one event on each dashboard; clearing one on the old.
    assert.equal((await call("cat", "PUT", "/api/dashboard-defaults", { project: ids.p1, role: null, dashboard: every })).status, 200);
    assert.deepEqual((await events(team)).filter((e) => e.changes.default).map((e) => e.changes.default), [
      [null, { project: ids.p1, role: null }],
      [{ project: ids.p1, role: null }, null],
    ]);
    assert.equal((await call("cat", "PUT", "/api/dashboard-defaults", { project: ids.p1, role: "lead", dashboard: null })).status, 200);
    assert.deepEqual((await events(leads)).filter((e) => e.changes.default).at(-1).changes.default, [{ project: ids.p1, role: "lead" }, null]);
    const slots = (await call("admin", "GET", "/api/dashboards/slots")).body;
    assert.deepEqual(
      slots.defaults.map((d: { role: unknown; dashboard: { name: string } }) => [d.role, d.dashboard.name]),
      [[null, "Every page"]],
    );
  });
});
