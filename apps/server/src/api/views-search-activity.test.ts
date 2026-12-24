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

describe("saved views, global search, activity", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    // Bob sees projects and in-progress tasks only, without their bid.
    await perms.saveRole("limited", "Limited", [
      { entityType: "project", ops: ["view"] },
      { entityType: "task", ops: ["view"], where: { field: "status", op: "is", value: "ip" }, fields: { view: ["name", "status", "entity"] } },
    ]);
    await perms.assignRole("editor", { userId: 2 });
    await perms.assignRole("limited", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const p1 = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Moon", code: "moon" } }, { op: "create", type: "project", fields: { name: "Sun", code: "sun" } }] });
    ids.p1 = p1.body.records[0].id;
    ids.p2 = p1.body.records[1].id;
    const P = (id: number | undefined) => ({ type: "project", id: id! });
    const seeded = await call("ann", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "shot", ref: "a", fields: { project: P(ids.p1), code: "sh010" } },
        { op: "create", type: "shot", ref: "b", fields: { project: P(ids.p1), code: "sh020" } },
        { op: "create", type: "shot", fields: { project: P(ids.p2), code: "sh010" } },
        { op: "create", type: "asset", fields: { project: P(ids.p1), code: "hero_sh010" } },
        { op: "create", type: "task", ref: "t1", fields: { project: P(ids.p1), name: "anim sh010", status: "ip", bid: 3, entity: { type: "shot", ref: "a" } } },
        { op: "create", type: "task", ref: "t2", fields: { project: P(ids.p1), name: "comp sh010", status: "wtg", bid: 2, entity: { type: "shot", ref: "a" } } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    ids.t1 = seeded.body.records[4].id;
    ids.t1v = seeded.body.records[4].version;
    ids.t2 = seeded.body.records[5].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("views are personal until shared, editable by their owner or an admin, and checked when saved", async () => {
    const definition = {
      filter: { and: [{ field: "status", op: "in", value: ["ip", "wtg"] }, { search: "sh010" }] },
      sort: [{ field: "name" }],
      fields: ["name", "status", "entity"],
      columns: [{ path: "entity:shot.code" }],
      groupBy: "status",
    };
    const created = await call("ann", "POST", "/api/views", { entityType: "task", project: ids.p1, name: "My shots", definition });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const v = created.body;
    assert.deepEqual([v.shared, v.editable, v.owner.name, v.definition.groupBy], [false, true, "Ann", "status"]);
    assert.deepEqual((await call("bob", "GET", `/api/views?type=task&project=${ids.p1}`)).body.views, []);
    assert.equal((await call("bob", "GET", `/api/views/${v.id}`)).status, 404);

    const shared = await call("ann", "PATCH", `/api/views/${v.id}`, { shared: true, version: v.version });
    assert.equal(shared.status, 200);
    const bobs = (await call("bob", "GET", `/api/views?type=task&project=${ids.p1}`)).body.views;
    assert.deepEqual(bobs.map((x: { name: string; editable: boolean }) => [x.name, x.editable]), [["My shots", false]]);
    assert.equal((await call("bob", "PATCH", `/api/views/${v.id}`, { name: "mine" })).status, 403);
    assert.equal((await call("ann", "PATCH", `/api/views/${v.id}`, { name: "stale", version: v.version })).status, 409);
    assert.equal((await call("admin", "PATCH", `/api/views/${v.id}`, { name: "Shots in progress" })).body.name, "Shots in progress");
    assert.deepEqual((await call("ann", "GET", `/api/views?type=task&project=${ids.p2}`)).body.views, [], "another project");

    const everywhere = await call("ann", "POST", "/api/views", { entityType: "task", name: "All tasks", shared: true, definition: {} });
    assert.equal((await call("ann", "GET", `/api/views?type=task&project=${ids.p2}`)).body.views[0].id, everywhere.body.id);

    for (const bad of [{ fields: ["nope"] }, { filter: { field: "nope", op: "is", value: 1 } }, { columns: [{ path: "nope.x" }] }, { sort: [{ field: "nope" }] }, { groupBy: "nope" }, { colour: "red" }])
      assert.equal((await call("ann", "POST", "/api/views", { entityType: "task", name: "bad", definition: bad })).status, 400, JSON.stringify(bad));
    assert.equal((await call("bob", "POST", "/api/views", { entityType: "shot", name: "x", definition: {} })).status, 400, "Bob cannot see shots");

    // Several group levels and the page layout (ADR-0021 amendment).
    const layout = {
      viewMode: "table",
      columns: [{ key: "@thumbnail", width: 62, pinned: true, visible: true }, { key: "name", width: 200, pinned: true, visible: true }, { key: "@step:3", width: 120, pinned: false, visible: true }],
      summaries: { "entity:shot.code": { op: "count_distinct" } },
      filterSections: [{ field: "status" }, "entity", { field: "entity:shot>code" }],
      group: [{ field: "status", dir: "asc" }],
      facets: { status: ["ip"], "entity:shot>code": [{ level: 0, value: "sh010" }] },
      filter: { field: "name", op: "contains", value: "lay" },
      board: { field: "status", lanes: "entity:shot.code", collapsed: ["fin", ""], collapsedLanes: ["x"], showEmptyLanes: true },
      highlights: [
        { filter: { field: "status", op: "is", value: "ip" }, color: "red", target: "row", bold: true },
        { filter: { field: "entity:shot.code", op: "contains", value: "secret" }, color: "blue", target: "row" },
        { filter: { field: "status", op: "is", value: "fin" }, color: "green", target: "entity:shot.code" },
        { filter: { field: "status", op: "is", value: "fin" }, color: "teal", target: "@thumbnail" },
      ],
    };
    const paged = await call("ann", "POST", "/api/views", { entityType: "task", name: "Layout", definition: { groupBy: [{ field: "status", dir: "desc" }, { field: "entity:shot.code", dir: "asc" }], layout } });
    assert.equal(paged.status, 201, JSON.stringify(paged.body));
    assert.deepEqual((await call("ann", "GET", `/api/views/${paged.body.id}`)).body.definition.layout, layout, "stored as given");
    const badLayouts = [
      { layout: [] },
      { layout: { summaries: { nope: { op: "sum" } } } },
      { layout: { filterSections: [{ field: "nope.x" }] } },
      { layout: { filterSections: [{ field: "entity:shot>nope" }] } },
      { layout: { facets: { "entity:shot>nope": [{ level: 0, value: 1 }] } } },
      { layout: { group: [{ field: "nope" }] } },
      { layout: { columns: [{ key: "nope" }] } },
      { layout: { columns: [{ key: "@step:x" }] } },
      { layout: { columns: [{ key: "@rollup:nope" }] } },
      { layout: { columns: [{ key: "@rollup:status" }] } },
      { layout: { columns: [{ key: "@rollup:entity.code" }] } },
      { layout: { summaries: { "@step:3": { op: "count_value" } } } },
      { layout: { group: [{ field: "@step:3", dir: "asc" }] } },
      { layout: { facets: { nope: ["x"] } } },
      { layout: { filter: { field: "nope", op: "is", value: 1 } } },
      { layout: { big: "x".repeat(33 * 1024) } },
      { layout: { formats: { nope: { wrap: true } } } },
      { layout: { cardFields: ["nope"] } },
      { layout: { sort: [{ field: "nope", dir: "asc" }] } },
      { layout: { board: [] } },
      { layout: { board: { field: "nope" } } },
      { layout: { board: { field: "status", lanes: "nope" } } },
      { layout: { board: { field: 3 } } },
      { layout: { board: { field: "status", collapsed: [1] } } },
      { layout: { board: { field: "status", collapsedLanes: "x" } } },
      { layout: { board: { field: "status", showEmptyLanes: "yes" } } },
      { layout: { highlights: {} } },
      { layout: { highlights: [{ filter: { field: "nope", op: "is", value: 1 }, color: "red", target: "row" }] } },
      { layout: { highlights: [{ filter: { field: "status", op: "is", value: "ip" }, color: "#f00", target: "row" }] } },
      { layout: { highlights: [{ filter: { field: "status", op: "is", value: "ip" }, color: "red", target: "nope" }] } },
      { layout: { highlights: [{ filter: { field: "status", op: "is", value: "ip" }, color: "red", target: "row", bold: "yes" }] } },
      { layout: { highlights: Array.from({ length: 21 }, () => ({ filter: { and: [] }, color: "red", target: "row" })) } },
      { groupBy: [{ field: "status", dir: "up" }] },
      { groupBy: [{ field: "status", dir: "asc" }, { field: "name", dir: "asc" }, { field: "entity", dir: "asc" }, { field: "step", dir: "asc" }] },
    ];
    for (const bad of badLayouts) assert.equal((await call("ann", "POST", "/api/views", { entityType: "task", name: "bad", definition: bad })).status, 400, JSON.stringify(bad).slice(0, 80));
    // A field the author cannot see may not be named in the layout either (rule 3).
    assert.equal((await call("bob", "POST", "/api/views", { entityType: "task", name: "x", definition: { layout: { summaries: { "entity:shot.code": { op: "count_distinct" } } } } })).status, 400, "Bob cannot see shots");
    // Shared, the view tells a reader nothing about fields hidden from them.
    assert.equal((await call("ann", "PATCH", `/api/views/${paged.body.id}`, { shared: true })).status, 200);
    const bobsView = (await call("bob", "GET", `/api/views/${paged.body.id}`)).body.definition;
    assert.deepEqual(bobsView.groupBy, [{ field: "status", dir: "desc" }]);
    assert.deepEqual(bobsView.layout.summaries, {});
    assert.deepEqual(bobsView.layout.filterSections, [{ field: "status" }, "entity"]);
    assert.deepEqual(bobsView.layout.board, { field: "status", lanes: null, collapsed: ["fin", ""], collapsedLanes: [], showEmptyLanes: true }, "a lane field the reader cannot see goes, with its collapsed lanes");
    assert.deepEqual(bobsView.layout.highlights, [layout.highlights[0], layout.highlights[3]], "formatting rules that name a hidden field go (ADR-0089)");
    assert.equal(JSON.stringify(bobsView).includes("secret"), false);
    assert.deepEqual((await call("ann", "GET", `/api/views/${paged.body.id}`)).body.definition.layout.summaries, layout.summaries, "the author still sees all");
    assert.equal((await call("bob", "GET", `/api/views/${paged.body.id}`)).body.fits, true);
    // A filter through a field the reader cannot see is not sent to them at all.
    const hidden = await call("ann", "POST", "/api/views", { entityType: "task", name: "Secret", shared: true, definition: { filter: { field: "entity:shot.code", op: "contains", value: "secret" }, columns: [{ key: "n", path: "entity:shot.code" }] } });
    assert.equal(hidden.status, 201, JSON.stringify(hidden.body));
    const bobsHidden = (await call("bob", "GET", `/api/views/${hidden.body.id}`)).body;
    assert.deepEqual([bobsHidden.fits, bobsHidden.definition.filter, bobsHidden.definition.columns], [false, undefined, []]);
    assert.equal(JSON.stringify(bobsHidden).includes("secret"), false);
    const hiddenBoard = await call("ann", "POST", "/api/views", { entityType: "task", name: "Board", shared: true, definition: { layout: { viewMode: "board", board: { field: "entity:shot.code", lanes: "status", collapsed: ["x"] } } } });
    assert.equal(hiddenBoard.status, 201, JSON.stringify(hiddenBoard.body));
    assert.deepEqual((await call("bob", "GET", `/api/views/${hiddenBoard.body.id}`)).body.definition.layout.board, { field: null, lanes: "status", collapsed: [] }, "nor a column field");

    assert.equal((await call("bob", "DELETE", `/api/views/${v.id}`)).status, 403);
    assert.equal((await call("ann", "DELETE", `/api/views/${v.id}`)).status, 204);
    assert.equal((await call("ann", "GET", `/api/views/${v.id}`)).status, 404);
    const journal = await db.pool.query("SELECT count(*)::int AS n FROM events WHERE entity_type = '_view' AND entity_id = $1", [v.id]);
    assert.equal(journal.rows[0].n, 4, "create, share, rename, delete");
  });

  test("global search finds every part in display fields, by project, without excluded types", async () => {
    const groups = async (q: string, who = "ann", extra = "") => {
      const r = await call(who, "GET", `/api/search?q=${encodeURIComponent(q)}${extra}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return Object.fromEntries(r.body.results.map((g: { type: string; records: Array<{ display: string }> }) => [g.type, g.records.map((x) => x.display)]));
    };
    assert.deepEqual(await groups("sh010"), { asset: ["hero_sh010"], shot: ["sh010", "sh010"], task: ["anim sh010", "comp sh010"] });
    assert.deepEqual(await groups("sh010 ANIM"), { task: ["anim sh010"] }, "every part, any case");
    assert.deepEqual(await groups("sh010", "ann", `&project=${ids.p2}`), { shot: ["sh010"] });
    assert.deepEqual(await groups("sh010", "ann", "&types=task"), { task: ["anim sh010", "comp sh010"] });
    assert.deepEqual(await groups("sh010", "bob"), { task: ["anim sh010"] }, "only what the reader may see");
    assert.deepEqual(await groups("   "), {});
    // An administrator takes shots out of global search.
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/shot", { searchable: false })).status, 200);
    assert.deepEqual(Object.keys(await groups("sh010")), ["asset", "task"]);
  });

  test("the activity feed shows what the reader may see, newest first, in pages", async () => {
    await call("ann", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: ids.t1, version: ids.t1v, fields: { bid: 4 } }] });
    await call("ann", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: ids.t1, version: ids.t1v! + 1, fields: { name: "anim sh010 v2" } }] });
    const feed = await call("ann", "GET", `/api/activity?project=${ids.p1}`);
    assert.equal(feed.status, 200, JSON.stringify(feed.body));
    const e = feed.body.events;
    assert.deepEqual([e[0].type, e[0].id, e[0].op, e[0].display, e[0].actor.name], ["task", ids.t1, "update", "anim sh010 v2", "Ann"]);
    assert.deepEqual(e[0].changes, { name: ["anim sh010", "anim sh010 v2"] });
    assert.ok(e.every((x: { project: number }) => x.project === ids.p1));
    assert.ok(e.every((x: { seq: number }, i: number) => i === 0 || x.seq < e[i - 1].seq));

    const bob = (await call("bob", "GET", `/api/activity?project=${ids.p1}`)).body.events;
    assert.ok(bob.every((x: { type: string; id: number }) => x.type === "task" && x.id === ids.t1), "only the in-progress task");
    assert.ok(!bob.some((x: { changes: object }) => "bid" in x.changes), "hidden fields are stripped");
    assert.equal(bob.filter((x: { op: string }) => x.op === "update").length, 1, "the bid-only update is left out");

    const one = (await call("ann", "GET", `/api/activity?type=task&id=${ids.t2}`)).body.events;
    assert.deepEqual(one.map((x: { op: string }) => x.op), ["create"]);
    const page1 = (await call("ann", "GET", `/api/activity?project=${ids.p1}&limit=2`)).body;
    assert.equal(page1.events.length, 2);
    const page2 = (await call("ann", "GET", `/api/activity?project=${ids.p1}&limit=2&before=${page1.nextBefore}`)).body;
    assert.ok(page2.events[0].seq < page1.events[1].seq);
    const all = (await call("ann", "GET", `/api/activity?project=${ids.p1}&limit=200`)).body;
    assert.equal(all.nextBefore, null);
  });

  test("the reader's journal: by whom, which kind, when, and one field's history (ADR-0068)", async () => {
    const me = (await call("ann", "GET", "/api/auth/me")).body.user.id;
    const byAnn = (await call("ann", "GET", `/api/activity?project=${ids.p1}&actor=${me}&limit=200`)).body.events;
    assert.ok(byAnn.length > 0 && byAnn.every((x: { actor: { name: string } }) => x.actor.name === "Ann"));
    const creates = (await call("ann", "GET", `/api/activity?project=${ids.p1}&op=create&limit=200`)).body.events;
    assert.ok(creates.length > 0 && creates.every((x: { op: string }) => x.op === "create"));
    // A time window: nothing in the future, everything since a minute ago.
    const later = new Date(Date.now() + 3600e3).toISOString();
    assert.deepEqual((await call("ann", "GET", `/api/activity?project=${ids.p1}&from=${encodeURIComponent(later)}`)).body.events, []);
    const recent = (await call("ann", "GET", `/api/activity?project=${ids.p1}&from=${encodeURIComponent(new Date(Date.now() - 60e3).toISOString())}&to=${encodeURIComponent(later)}`)).body.events;
    assert.ok(recent.length > 0);
    // One field's history: the events that changed it (the create included), with that field's change only.
    const bid = (await call("ann", "GET", `/api/activity?type=task&id=${ids.t1}&field=bid`)).body.events;
    assert.deepEqual(bid.map((x: { op: string }) => x.op), ["update", "create"]);
    assert.deepEqual(bid[0].changes, { bid: [3, 4] });
    assert.ok(bid.every((x: { changes: object }) => Object.keys(x.changes).join() === "bid"));
    // A field the reader may not see is unknown to them (rule 3): Bob does not see `bid`.
    assert.equal((await call("bob", "GET", `/api/activity?type=task&id=${ids.t1}&field=bid`)).status, 400);
    assert.equal((await call("ann", "GET", `/api/activity?project=${ids.p1}&field=bid`)).status, 400, "a field needs its type");
    assert.equal((await call("ann", "GET", `/api/activity?op=schema`)).status, 400, "record events only");
    // With related records, an event naming the field only where the reader may not see it is left out (rule 3).
    const related = (await call("bob", "GET", `/api/activity?type=task&id=${ids.t1}&related=true&field=status`)).body.events;
    assert.ok(related.every((x: { changes: object }) => Object.keys(x.changes).join() === "status"));
  });
});
