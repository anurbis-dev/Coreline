// The project overview as data and the multi-read (ADR-0062): the starter's widgets load in one request, each read
// through its own route; readers get only the widgets they can see.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { ensureStarterSetup, STARTER_OVERVIEW } from "../setup/starter.ts";
import type { Widget } from "./overview.ts";

describe("project overview", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  let project = 0;
  const call = async (who: string | null, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  /** What the client does: the current project added to each read. */
  const inProject = (w: Widget) => {
    const body: Record<string, unknown> = { ...w.body };
    if (w.read === "activity" || w.read === "members") body.project = project;
    else {
      const own = { field: "project", op: "is", value: { type: "project", id: project } };
      body.filter = body.filter ? { and: [body.filter, own] } : own;
    }
    return { key: w.key, read: w.read, body };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const perms = new PermissionService(db.pool);
    await ensureStarterSetup(db.pool, meta, perms);
    const auth = new AuthService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    // Ann sees shots without their status, and no tasks.
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await perms.saveRole("shot_viewer", "Shot viewer", [
      { entityType: "project", ops: ["view"] },
      { entityType: "shot", ops: ["view"], fields: { view: ["code", "project"] } },
      { entityType: "asset", ops: ["view"] },
    ]);
    await perms.assignRole("shot_viewer", { userId: ann.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "step", ref: "anim", fields: { code: "anim" } },
        { op: "create", type: "shot", fields: { project: { type: "project", ref: "p" }, code: "sh010" } },
        { op: "create", type: "asset", fields: { project: { type: "project", ref: "p" }, code: "hero" } },
        { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "anim", step: { type: "step", ref: "anim" }, status: "ip" } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    project = seeded.body.records[0].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("the starter's widgets load in one request, each through its own route", async () => {
    const overview = (await call("admin", "GET", "/api/ui-settings")).body.settings["ui.overview"];
    assert.deepEqual(overview, STARTER_OVERVIEW);
    const r = await call("admin", "POST", "/api/read-many", { requests: overview.widgets.map(inProject) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    for (const w of overview.widgets as Widget[]) assert.equal(r.body.results[w.key].status, 200, `${w.key}: ${JSON.stringify(r.body.results[w.key].body)}`);
    assert.deepEqual(r.body.results.shots.body.groups, [{ value: "wtg", count: 1 }]);
    assert.equal(r.body.results.steps.body.groups.length, 1);
    assert.ok(Array.isArray(r.body.results.team.body.members));
    assert.ok(r.body.results.activity.body.events.length > 0);
  });

  test("a reader gets only the widgets they can see; reads keep their own permissions", async () => {
    const overview = (await call("ann", "GET", "/api/ui-settings")).body.settings["ui.overview"];
    // No tasks, notes, versions; shot status hidden; assets and the project-wide widgets stay.
    assert.deepEqual(
      overview.widgets.map((w: Widget) => w.key),
      ["assets", "activity", "team"],
    );
    assert.doesNotMatch(JSON.stringify(overview), /"task"|"shot"/);
    // Asking for what the widget list left out answers as its route does.
    const r = await call("ann", "POST", "/api/read-many", {
      requests: [
        { key: "assets", read: "group-counts", body: { type: "asset", field: "status" } },
        { key: "tasks", read: "count", body: { type: "task" } },
      ],
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.results.assets.status, 200);
    assert.equal(r.body.results.tasks.status, (await call("ann", "POST", "/api/count", { type: "task" })).status);
    assert.notEqual(r.body.results.tasks.status, 200);
  });

  test("bad requests and settings", async () => {
    assert.equal((await call(null, "POST", "/api/read-many", { requests: [{ key: "a", read: "count", body: { type: "asset" } }] })).status, 401);
    const two = { key: "a", read: "count", body: { type: "asset" } };
    assert.equal((await call("admin", "POST", "/api/read-many", { requests: [two, two] })).status, 400, "keys are unique");
    assert.equal((await call("admin", "POST", "/api/read-many", { requests: Array.from({ length: 21 }, (_, i) => ({ ...two, key: `k${i}` })) })).status, 400);
    assert.equal((await call("admin", "POST", "/api/read-many", { requests: [{ key: "a", read: "batch", body: {} }] })).status, 400, "reads only");
    const bad = async (v: unknown) => (await call("admin", "PATCH", "/api/settings", { "ui.overview": v })).status;
    assert.equal(await bad({ widgets: [{ key: "x", display: "list", read: "delete", body: {} }], projects: {} }), 400);
    assert.equal(await bad({ widgets: [], projects: { abc: { widgets: [] } } }), 400);
    assert.equal(await bad({ widgets: [{ key: "x", display: "list", read: "count", body: {} }, { key: "x", display: "list", read: "count", body: {} }], projects: {} }), 400);
    // A project override replaces the list for that project.
    const custom = { widgets: STARTER_OVERVIEW.widgets, projects: { [String(project)]: { widgets: [STARTER_OVERVIEW.widgets[1]] } } };
    assert.equal(await bad(custom), 200);
    assert.deepEqual((await call("admin", "GET", "/api/ui-settings")).body.settings["ui.overview"].projects[String(project)].widgets, [STARTER_OVERVIEW.widgets[1]]);
  });
});
