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
import { isWidget, type Widget } from "./overview.ts";

test("chart shapes (ADR-0074): each display's groupings and measures are checked when saved", () => {
  const w = (display: string, groupBy: unknown[] | undefined, aggregates: unknown[], options?: Record<string, unknown>) =>
    isWidget({ key: "c", display, read: "aggregate", type: "shot", body: { type: "shot", ...(groupBy ? { groupBy } : {}), aggregates }, ...(options ? { options } : {}) });
  const count = [{ key: "m", op: "count" }];
  const week = { field: "created_at", bucket: "week" };
  // Bars: one or two groupings, buckets allowed; every measure.
  assert.equal(w("bar", ["status", "sequence"], count, { stacked: true, percent: true }), true);
  assert.equal(w("bar", [week, "status"], [{ key: "m", op: "max", field: "cut_in" }]), true);
  assert.equal(w("bar", ["status", "sequence", "code"], count), false);
  assert.equal(isWidget({ key: "c", display: "bar", read: "aggregate", body: { type: "shot", groupBy: ["status", "sequence"], aggregates: count, order: "count" } }), false, "count order on one level only");
  assert.equal(isWidget({ key: "c", display: "bar", read: "aggregate", body: { type: "shot", groupBy: ["status"], aggregates: count, order: "count" } }), true);
  assert.equal(w("bar", ["status"], [{ key: "m", op: "median", field: "cut_in" }]), false);
  assert.equal(w("bar", ["status"], [{ key: "m", op: "min" }]), false, "min needs a field");
  // Pies: one plain grouping, a count or a sum; a donut is an option.
  assert.equal(w("pie", ["status"], count, { donut: true }), true);
  assert.equal(w("pie", ["status"], [{ key: "m", op: "min", field: "cut_in" }]), false);
  assert.equal(w("pie", ["status", "sequence"], count), false);
  assert.equal(w("pie", [week], count), false);
  // Lines: a date bucket first, an optional plain series grouping.
  assert.equal(w("line", [week, "status"], count, { cumulative: true, area: true }), true);
  assert.equal(w("line", ["status", week], count), false);
  assert.equal(w("line", [week, week], count), false);
  // KPI: nothing, or one date bucket.
  assert.equal(w("kpi", undefined, count), true);
  assert.equal(w("kpi", [], [{ key: "m", op: "sum", field: "cut_in" }]), true);
  assert.equal(w("kpi", [week], count, { compare: "previous" }), true);
  assert.equal(w("kpi", ["status"], count), false);
  assert.equal(w("kpi", undefined, [...count, ...count]), false);
  // Pivot: two groupings.
  assert.equal(w("pivot", ["sequence", "status"], [{ key: "m", op: "avg", field: "cut_in" }]), true);
  assert.equal(w("pivot", ["status"], count), false);
  // Burn charts: a date bucket, the scope count, an optional percent of done values.
  const done = { key: "done", op: "percent", field: "status", values: ["fin"] };
  assert.equal(w("burnup", [week], [...count, done]), true);
  assert.equal(w("burndown", [week], count), true);
  assert.equal(w("burnup", ["status"], [...count, done]), false);
  assert.equal(w("burnup", [week], [{ key: "m", op: "sum", field: "cut_in" }]), false);
  assert.equal(w("burnup", [week], [...count, { key: "done", op: "percent", field: "status", values: [] }]), false);
  assert.equal(w("burnup", [week], [...count, { key: "done", op: "count" }]), false);
  // A saved view's grid and a note (ADR-0074): each tied to its own read.
  assert.equal(isWidget({ key: "g", display: "grid", read: "view", type: "shot", body: { view: 3, limit: 25 } }), true);
  assert.equal(isWidget({ key: "g", display: "grid", read: "view", body: { view: 3 } }), false, "a grid names its view's type");
  assert.equal(isWidget({ key: "g", display: "grid", read: "view", type: "shot", body: { view: 3, limit: 100 } }), false);
  assert.equal(isWidget({ key: "g", display: "grid", read: "view", type: "shot", body: { view: 2.5 } }), false);
  assert.equal(isWidget({ key: "g", display: "grid", read: "view", type: "shot", body: { view: 3, sort: [] } }), false);
  assert.equal(isWidget({ key: "g", display: "grid", read: "query", body: { type: "shot" } }), false);
  assert.equal(isWidget({ key: "g", display: "list", read: "view", body: { view: 3 } }), false);
  assert.equal(isWidget({ key: "g", display: "grid", read: "view", body: {} }), false);
  assert.equal(isWidget({ key: "n", display: "note", read: "none", body: {}, options: { text: "# Notes\n**bold**" } }), true);
  assert.equal(isWidget({ key: "n", display: "note", read: "none", body: { type: "shot" } }), false);
  assert.equal(isWidget({ key: "n", display: "list", read: "none", body: {} }), false);
  assert.equal(isWidget({ key: "n", display: "note", read: "none", body: {}, options: { text: "x".repeat(4001) } }), false);
  // The workload heatmap: weeks, a start relative to this week, a group.
  assert.equal(isWidget({ key: "w", display: "workload", read: "workload", body: { weeks: 8 } }), true);
  assert.equal(isWidget({ key: "w", display: "workload", read: "workload", body: { weeks: 8, start: -2, group: 4 } }), true);
  assert.equal(isWidget({ key: "w", display: "workload", read: "workload", body: { weeks: 27 } }), false);
  assert.equal(isWidget({ key: "w", display: "workload", read: "workload", body: { weeks: 8, from: "2026-01-01" } }), false, "a fixed date is not stored");
  assert.equal(isWidget({ key: "w", display: "list", read: "workload", body: { weeks: 8 } }), false);
  // Reads other than aggregate never draw a chart.
  assert.equal(isWidget({ key: "c", display: "kpi", read: "count", body: { type: "shot" } }), false);
});

describe("project overview", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  let project = 0;
  const call = async (who: string | null, method: "GET" | "POST" | "PATCH" | "PUT", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const asRequests = (widgets: Widget[]) => widgets.map((w) => ({ key: w.key, read: w.read, body: w.body }));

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
    // Bo sees only the project "moon".
    const bo = await auth.createUser({ login: "bo", name: "Bo", password: "bo-password-12" });
    await perms.saveRole("moon_only", "Moon only", [
      { entityType: "project", ops: ["view"], where: { field: "code", op: "is", value: "moon" } },
      { entityType: "asset", ops: ["view"] },
    ]);
    await perms.assignRole("moon_only", { userId: bo.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bo", "bo-password-12"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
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
    const r = await call("admin", "POST", "/api/read-many", { project, timeZone: "Europe/Berlin", requests: asRequests(overview.widgets) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    for (const w of overview.widgets as Widget[]) assert.equal(r.body.results[w.key].status, 200, `${w.key}: ${JSON.stringify(r.body.results[w.key].body)}`);
    assert.deepEqual(r.body.results.shots.body.groups, [{ value: "wtg", count: 1 }]);
    assert.equal(r.body.results.steps.body.groups.length, 1);
    assert.ok(Array.isArray(r.body.results.team.body.members));
    assert.ok(r.body.results.activity.body.events.length > 0);
    // The project is applied by the server: another project's records are not counted.
    const other = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "q", fields: { name: "Sun", code: "sun" } },
        { op: "create", type: "shot", fields: { project: { type: "project", ref: "q" }, code: "sh999" } },
      ],
    });
    assert.equal(other.status, 200);
    const again = await call("admin", "POST", "/api/read-many", { project, requests: [{ key: "shots", read: "group-counts", body: { type: "shot", field: "status" } }, { key: "steps", read: "count", body: { type: "step" } }] });
    assert.deepEqual(again.body.results.shots.body.groups, [{ value: "wtg", count: 1 }]);
    assert.equal(again.body.results.steps.status, 200, "studio-wide types are not limited to the project");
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

  test("nothing hidden is named: field paths anywhere in a read, column specs, other projects' overrides", async () => {
    const w = (key: string, read: string, body: Record<string, unknown>) => ({ key, display: "list", read, body });
    const widgets = [
      w("group_string", "aggregate", { type: "shot", groupBy: ["status"], aggregates: [{ op: "count" }] }),
      w("summary_hidden_type", "query", { type: "asset", columns: [{ summary: { type: "task", via: "entity", op: "count" } }] }),
      w("sorted_hidden", "query", { type: "shot", sort: [{ field: "status" }] }),
      w("unknown_key", "count", { type: "asset", extra: "status" }),
      w("ok", "count", { type: "asset" }),
    ];
    const secret = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Secret", code: "secret" } }] });
    assert.equal((await call("admin", "PATCH", "/api/settings", { "ui.overview": { widgets, projects: { [String(secret.body.records[0].id)]: { widgets: [w("x", "count", { type: "asset" })] } } } })).status, 200);
    try {
      const seen = (await call("ann", "GET", "/api/ui-settings")).body.settings["ui.overview"];
      assert.deepEqual(seen.widgets.map((x: Widget) => x.key), ["ok"]);
      assert.doesNotMatch(JSON.stringify(seen.widgets), /status|task/);
      assert.equal(Object.keys(seen.projects).length, 1, "Ann sees every project");
      assert.deepEqual((await call("bo", "GET", "/api/ui-settings")).body.settings["ui.overview"].projects, {}, "Bo does not learn the secret project exists");
    } finally {
      assert.equal((await call("admin", "PATCH", "/api/settings", { "ui.overview": STARTER_OVERVIEW })).status, 200);
    }
  });

  test("a saved view's grid widget (ADR-0074): the reader's rows and columns, 404 when not visible, 403 when it does not fit", async () => {
    const shared = await call("admin", "POST", "/api/views", {
      entityType: "shot",
      name: "Shots",
      shared: true,
      definition: { fields: ["code", "status"], sort: [{ field: "code", dir: "asc" }], layout: { columns: [{ key: "status" }, { key: "code" }] } },
    });
    assert.equal(shared.status, 201, JSON.stringify(shared.body));
    const byStatus = await call("admin", "POST", "/api/views", { entityType: "shot", name: "Waiting", shared: true, definition: { filter: { field: "status", op: "is", value: "wtg" } } });
    const own = await call("admin", "POST", "/api/views", { entityType: "shot", name: "Mine", definition: { fields: ["code"] } });
    const req = (id: number, more: Record<string, unknown> = {}) => ({ key: "g", read: "view", body: { view: id, ...more } });
    // The admin gets the page's column order; the project of the read narrows the rows (another project has sh999).
    const a = await call("admin", "POST", "/api/read-many", { project, requests: [req(shared.body.id, { limit: 5 })] });
    assert.equal(a.body.results.g.status, 200, JSON.stringify(a.body));
    assert.deepEqual(a.body.results.g.body.columns, [{ key: "status" }, { key: "code" }]);
    assert.deepEqual(a.body.results.g.body.records.map((r: { fields: { code: string } }) => r.fields.code), ["sh010"]);
    assert.equal(a.body.results.g.body.view.name, "Shots");
    // Without a project every visible project's rows come, paged.
    const all = await call("admin", "POST", "/api/view", { view: shared.body.id, limit: 1 });
    assert.equal(all.body.records.length, 1);
    assert.ok(all.body.nextCursor);
    // Ann cannot see shot status: the column is gone and no record carries it.
    const ann = await call("ann", "POST", "/api/read-many", { project, requests: [req(shared.body.id), { ...req(byStatus.body.id), key: "w" }, { ...req(own.body.id), key: "o" }] });
    assert.equal(ann.body.results.g.status, 200);
    assert.deepEqual(ann.body.results.g.body.columns, [{ key: "code" }]);
    assert.doesNotMatch(JSON.stringify(ann.body.results.g.body), /status|wtg/);
    assert.equal(ann.body.results.w.status, 403, "a view filtering by a hidden field");
    const named = await call("admin", "POST", "/api/view", { view: byStatus.body.id });
    assert.deepEqual(named.body.columns, [{ key: "code" }], "a view without columns shows the record's name");
    assert.equal(ann.body.results.o.status, 404, "someone's private view");
    assert.equal((await call("ann", "POST", "/api/view", { view: 999999 })).status, 404);
    assert.equal((await call("admin", "POST", "/api/view", { view: shared.body.id, limit: 51 })).status, 400);
    // The widget is saved in the overview and reaches Ann (the view is checked when read).
    const grid = { key: "grid", display: "grid", read: "view", type: "shot", body: { view: shared.body.id, limit: 25 }, title: "Shots" };
    const note = { key: "note", display: "note", read: "none", body: {}, options: { text: "Read **this**" } };
    assert.equal((await call("admin", "PUT", `/api/projects/${project}/overview`, { widgets: [grid, note] })).status, 200);
    try {
      const seen = (await call("ann", "GET", "/api/ui-settings")).body.settings["ui.overview"].projects[String(project)];
      assert.deepEqual(seen.widgets.map((x: Widget) => x.key), ["grid", "note"]);
      assert.equal((await call("admin", "POST", "/api/read-many", { requests: [{ key: "n", read: "none", body: {} }] })).status, 400, "a note is never read");
    } finally {
      assert.equal((await call("admin", "PUT", `/api/projects/${project}/overview`, { widgets: null })).status, 200);
    }
  });

  test("a workload heatmap widget reads the grid's sums in the project (ADR-0074)", async () => {
    const r = await call("admin", "POST", "/api/read-many", { project, timeZone: "Europe/Berlin", requests: [{ key: "w", read: "workload", body: { from: "2026-12-21", weeks: 2 } }] });
    assert.equal(r.body.results.w.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.results.w.body.weeks, ["2026-12-21", "2026-12-28"]);
    assert.ok(Array.isArray(r.body.results.w.body.people));
    const w = { key: "load", display: "workload", read: "workload", body: { weeks: 4, start: -1 } };
    assert.equal((await call("admin", "PUT", `/api/projects/${project}/overview`, { widgets: [w] })).status, 200);
    try {
      assert.deepEqual((await call("ann", "GET", "/api/ui-settings")).body.settings["ui.overview"].projects[String(project)].widgets, [w]);
    } finally {
      assert.equal((await call("admin", "PUT", `/api/projects/${project}/overview`, { widgets: null })).status, 200);
    }
  });

  test("bad requests and settings", async () => {
    assert.equal((await call("admin", "POST", "/api/read-many", { requests: [{ key: "__proto__", read: "count", body: { type: "asset" } }] })).status, 400, "keys are plain names");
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

  test("charts: aggregate widgets with one grouping and one measure, saved in a project's own list", async () => {
    const bar: Widget = { key: "by_status", display: "bar", read: "aggregate", type: "shot", title: "Shots by status", body: { type: "shot", groupBy: ["status"], aggregates: [{ key: "m", op: "count" }], order: "count", limit: 20 } };
    const line: Widget = { key: "made", display: "line", read: "aggregate", type: "shot", body: { type: "shot", groupBy: [{ field: "created_at", bucket: "week" }], aggregates: [{ key: "m", op: "count" }] } };
    const put = (widgets: unknown, id = project) => call("admin", "PUT", `/api/projects/${id}/overview`, { widgets });
    // The shape of a chart is checked when saved.
    for (const wrong of [
      { ...bar, read: "group-counts" },
      { ...bar, body: { ...bar.body, groupBy: ["status", "code", "sequence"] } },
      { ...bar, body: { ...bar.body, groupBy: [] } },
      { ...bar, body: { ...bar.body, aggregates: [{ key: "m", op: "breakdown", field: "status" }] } },
      { ...bar, body: { ...bar.body, aggregates: [{ key: "m", op: "sum" }] } },
      { ...bar, body: { ...bar.body, aggregates: [{ key: "m", op: "count" }, { key: "n", op: "count" }] } },
      { ...bar, body: { ...bar.body, groupBy: [{ field: "created_at", bucket: "hour" }] } },
      { ...line, body: { ...line.body, groupBy: ["status"] } },
      { ...line, body: { ...line.body, groupBy: [{ field: "created_at" }] } },
      { ...bar, display: "pie", body: { ...bar.body, aggregates: [{ key: "m", op: "avg", field: "cut_in" }] } },
    ])
      assert.equal((await put([wrong])).status, 400, JSON.stringify(wrong.body));
    assert.equal((await put([bar], 999999)).status, 404);
    assert.equal((await call("ann", "PUT", `/api/projects/${project}/overview`, { widgets: [bar] })).status, 403);
    // Another project's own list is kept: only this project's entry changes.
    const before = (await call("admin", "GET", "/api/ui-settings")).body.settings["ui.overview"];
    const other = Object.keys(before.projects).find((id) => id !== String(project));
    const saved = await put([bar, line]);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const after = (await call("admin", "GET", "/api/ui-settings")).body.settings["ui.overview"];
    assert.deepEqual(after.projects[String(project)].widgets, [bar, line]);
    assert.deepEqual(after.widgets, before.widgets, "the studio's list is untouched");
    if (other) assert.deepEqual(after.projects[other], before.projects[other]);
    // Both load through the aggregate read.
    const r = await call("admin", "POST", "/api/read-many", { project, timeZone: "Europe/Berlin", requests: asRequests([bar, line]) });
    assert.equal(r.body.results.by_status.status, 200, JSON.stringify(r.body.results.by_status.body));
    assert.deepEqual(r.body.results.by_status.body.groups.map((g: any) => [g.by, g.values.m]), [[["wtg"], 1]]);
    assert.equal(r.body.results.made.status, 200, JSON.stringify(r.body.results.made.body));
    assert.equal(r.body.results.made.body.groups.length, 1);
    // A chart on a field the reader may not see is not shown to them (Ann does not see shot status).
    assert.deepEqual((await call("ann", "GET", "/api/ui-settings")).body.settings["ui.overview"].projects[String(project)]?.widgets.map((w: Widget) => w.key), ["made"]);
    // The change is journaled; null returns the project to the studio's list.
    assert.equal((await put(null)).status, 200);
    assert.equal((await call("admin", "GET", "/api/ui-settings")).body.settings["ui.overview"].projects[String(project)], undefined);
    const journal = await db.pool.query("SELECT count(*)::int AS n FROM events WHERE entity_type = '_settings'");
    assert.ok(journal.rows[0].n >= 2);
  });
});
