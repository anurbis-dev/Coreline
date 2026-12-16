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

describe("record page and create form layouts per project and role (ADR-0069)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let perms: PermissionService;
  const tokens: Record<string, string> = {};
  const users: Record<string, number> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "PUT", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const put = (who: string, body: Record<string, unknown>) => call(who, "PUT", "/api/record-layouts", { entityType: "task", kind: "page", ...body });
  const mine = async (who: string, project: number | null) => (await call(who, "GET", `/api/record-layout?type=task${project === null ? "" : `&project=${project}`}`)).body;
  const seq = async () => Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s);

  const full = { headerFields: ["status", "bid"], tabs: ["activity", "link:version:task", "fields"], sections: [{ title: "Work", fields: ["name", "bid", "entity"] }, { title: "Notes", fields: ["description"], collapsed: true }] };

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
    // Bob sees tasks without their bid and description, and no versions.
    await perms.saveRole("limited", "Limited", [
      { entityType: "project", ops: ["view"] },
      { entityType: "task", ops: ["view"], fields: { view: ["name", "status", "entity"] } },
    ]);
    await perms.saveRole("lead", "Lead", [{ entityType: "*", ops: ["view"] }], ["project_layouts"]);
    // Holding project_views alone does not let anyone set layouts.
    await perms.saveRole("viewlead", "View lead", [{ entityType: "*", ops: ["view"] }], ["project_views"]);
    await perms.assignRole("editor", { userId: users.ann! });
    await perms.assignRole("limited", { userId: users.bob! });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const who of ["admin", "ann", "bob", "cat"]) tokens[who] = (await auth.login(who, `${who}-password-1`))!.token;
    const p = await call("admin", "PUT", "/api/record-layouts", { entityType: "nope", kind: "page", layout: null });
    assert.equal(p.status, 404);
    const res = await app.inject({
      method: "POST",
      url: "/api/batch",
      headers: { authorization: `Bearer ${tokens.admin}` },
      payload: { ops: [{ op: "create", type: "project", fields: { name: "Moon", code: "moon" } }, { op: "create", type: "project", fields: { name: "Sun", code: "sun" } }] },
    });
    ids.p1 = res.json().records[0].id;
    ids.p2 = res.json().records[1].id;
    await perms.assignRole("lead", { userId: users.cat! }, ids.p1);
    await perms.assignRole("viewlead", { userId: users.ann! }, ids.p2);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("a reader gets, per kind, the first slot that applies: project before studio, role before everyone", async () => {
    assert.deepEqual(await mine("ann", ids.p1!), { page: null, form: null, canSet: false });
    assert.equal((await put("admin", { layout: full })).status, 200);
    assert.deepEqual((await mine("ann", ids.p1!)).page, { layout: full, role: null, project: null });
    assert.equal((await put("admin", { project: ids.p1, role: "editor", layout: { sections: [{ title: "Comp", fields: ["name"] }] } })).status, 200);
    assert.equal((await mine("ann", ids.p1!)).page.layout.sections[0].title, "Comp");
    assert.equal((await mine("ann", ids.p2!)).page.layout.sections[0].title, "Work");
    assert.equal((await mine("ann", null)).page.project, null);
    // The form is resolved on its own.
    assert.equal((await mine("ann", ids.p1!)).form, null);
    assert.equal((await put("admin", { kind: "form", layout: { sections: [{ title: null, fields: ["name", "entity", "step"] }] } })).status, 200);
    assert.deepEqual((await mine("ann", ids.p1!)).form.layout, { sections: [{ title: null, fields: ["name", "entity", "step"] }] });
    // A role Bob does not hold does not reach him.
    assert.equal((await mine("bob", ids.p1!)).page.role, null);
  });

  test("a reader gets the layout cut down to what they may see (rule 3)", async () => {
    // Bob cannot see the bid, the description or versions.
    const bob = (await mine("bob", ids.p2!)).page.layout;
    assert.deepEqual(bob, { headerFields: ["status"], tabs: ["activity", "fields"], sections: [{ title: "Work", fields: ["name", "entity"] }] });
    const check = await call("admin", "GET", `/api/record-layouts/check?type=task&project=${ids.p2}&user=${users.bob}`);
    assert.equal(check.status, 200, JSON.stringify(check.body));
    assert.deepEqual(check.body.page.hidden, ["bid", "description"]);
    assert.deepEqual(check.body.form.hidden, ["step"]);
    assert.equal((await call("admin", "GET", `/api/record-layouts/check?type=task&user=999999`)).status, 404);
  });

  test("a layout is checked against the schema and what the person saving may see", async () => {
    const bad = async (layout: unknown, kind = "page") => (await put("admin", { kind, project: ids.p2, layout })).status;
    assert.equal(await bad({ sections: [{ fields: ["nope"] }] }), 400);
    assert.equal(await bad({ sections: [{ fields: ["name"] }, { fields: ["name"] }] }), 400);
    assert.equal(await bad({ headerFields: ["name"] }, "form"), 400);
    assert.equal(await bad({ tabs: ["link:version:artist"] }), 400);
    assert.equal(await bad({ tabs: ["link:shot:sequence"] }), 400);
    assert.equal(await bad({ tabs: [] }), 400);
    assert.equal(await bad({ extra: 1 }), 400);
    assert.equal(await bad({ sections: [{ title: "x".repeat(101), fields: [] }] }), 400);
    assert.equal(await bad({ sections: [{ fields: ["name"], color: "red" }] }), 400);
    assert.equal((await put("admin", { project: ids.p2, role: "nobody", layout: {} })).status, 400);
    assert.equal((await call("admin", "PUT", "/api/record-layouts", { entityType: "task", kind: "grid", layout: {} })).status, 400);
    // Cat leads project 1 and, for now, cannot see the bid: a layout naming it is refused.
    await perms.saveRole("lead", "Lead", [{ entityType: "task", ops: ["view"], fields: { view: ["name", "status"] } }, { entityType: "project", ops: ["view"] }], ["project_layouts"]);
    assert.equal((await put("cat", { project: ids.p1, layout: { sections: [{ fields: ["bid"] }] } })).status, 400);
    assert.equal((await put("cat", { project: ids.p1, layout: { sections: [{ title: "  Main  ", fields: ["name"] }] } })).status, 200);
    assert.deepEqual((await mine("cat", ids.p1!)).page.layout, { sections: [{ title: "Main", fields: ["name"] }] });
    // The list shows the studio-wide layout as Cat may see it.
    const list = await call("cat", "GET", `/api/record-layouts?type=task&project=${ids.p1}`);
    assert.equal(list.status, 200);
    assert.equal(list.body.studio, false);
    const studio = list.body.layouts.find((l: { project: number | null; kind: string }) => l.project === null && l.kind === "page");
    assert.deepEqual(studio.layout.headerFields, ["status"]);
    assert.deepEqual(
      list.body.layouts.map((l: { kind: string; project: number | null; role: { key: string } | null }) => [l.kind, l.project, l.role?.key ?? null]),
      [
        ["form", null, null],
        ["page", ids.p1, "editor"],
        ["page", ids.p1, null],
        ["page", null, null],
      ],
    );
    // A layout set by someone who sees more keeps what Cat cannot see when Cat saves it.
    const wide = { headerFields: ["status", "bid"], tabs: ["fields", "link:version:task"], sections: [{ title: "Work", fields: ["name", "bid"] }, { title: "Money", fields: ["description"] }] };
    assert.equal((await put("admin", { project: ids.p1, role: "limited", layout: wide })).status, 200);
    assert.equal((await put("cat", { project: ids.p1, role: "limited", layout: { headerFields: ["name", "status"], tabs: ["activity", "fields"], sections: [{ title: "Work", fields: ["status", "name"] }] } })).status, 200);
    const stored = (await db.pool.query("SELECT layout FROM record_layouts WHERE project_id = $1 AND role_id = (SELECT id FROM roles WHERE key = 'limited')", [ids.p1])).rows[0].layout;
    assert.deepEqual(stored, {
      headerFields: ["name", "status", "bid"],
      tabs: ["activity", "fields", "link:version:task"],
      sections: [
        { title: "Work", fields: ["status", "name", "bid"] },
        { title: "Money", fields: ["description"] },
      ],
    });
    // "View as user" shows Cat only what Cat may see, even of a person who sees more.
    await db.pool.query("INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)", [ids.p1, users.ann]);
    const check = await call("cat", "GET", `/api/record-layouts/check?type=task&project=${ids.p1}&user=${users.ann}`);
    assert.equal(check.status, 200, JSON.stringify(check.body));
    assert.deepEqual(check.body.page.layout, { sections: [{ title: "Comp", fields: ["name"] }] });
    assert.equal((await put("admin", { project: ids.p1, role: "editor", layout: { headerFields: ["bid", "status"], sections: [{ title: "Comp", fields: ["name"] }] } })).status, 200);
    const again = await call("cat", "GET", `/api/record-layouts/check?type=task&project=${ids.p1}&user=${users.ann}`);
    assert.deepEqual(again.body.page.layout.headerFields, ["status"]);
    assert.equal((await put("admin", { project: ids.p1, role: "limited", layout: null })).status, 200);
    await perms.saveRole("lead", "Lead", [{ entityType: "*", ops: ["view"] }], ["project_layouts"]);
  });

  test("only administrators and holders of project_layouts may set, list or check, where they hold it", async () => {
    assert.equal((await put("ann", { project: ids.p2, layout: {} })).status, 403);
    assert.equal((await call("ann", "GET", `/api/record-layouts?type=task&project=${ids.p2}`)).status, 403);
    assert.equal((await call("ann", "GET", `/api/record-layouts/check?type=task&project=${ids.p2}&user=999999`)).status, 403);
    assert.equal((await mine("cat", ids.p1!)).canSet, true);
    assert.equal((await mine("cat", ids.p2!)).canSet, false);
    assert.equal((await put("cat", { project: ids.p2, layout: {} })).status, 403);
    assert.equal((await put("cat", { project: null, layout: {} })).status, 403);
    // A project lead checks only people of the project.
    assert.equal((await call("cat", "GET", `/api/record-layouts/check?type=task&project=${ids.p1}&user=${users.bob}`)).status, 404);
    await db.pool.query("INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)", [ids.p1, users.bob]);
    assert.equal((await call("cat", "GET", `/api/record-layouts/check?type=task&project=${ids.p1}&user=${users.bob}`)).status, 200);
    // The Administrator role held in one project covers that project.
    await perms.assignRole("admin", { userId: users.ann! }, ids.p2);
    assert.equal((await put("ann", { project: ids.p2, kind: "form", layout: { sections: [] } })).status, 200);
    await perms.unassignRole("admin", { userId: users.ann! }, ids.p2);
  });

  test("set, change and clear are journaled on the slot; an unchanged save writes nothing; a deleted role frees its slots", async () => {
    const mark = await seq();
    const slot = { entityType: "task", kind: "page", project: ids.p2, role: "limited" };
    assert.equal((await put("admin", { project: ids.p2, role: "limited", layout: { headerFields: ["status"] } })).status, 200);
    assert.equal((await put("admin", { project: ids.p2, role: "limited", layout: { headerFields: ["status"] } })).status, 200);
    assert.equal((await put("admin", { project: ids.p2, role: "limited", layout: { headerFields: ["name"] } })).status, 200);
    assert.equal((await put("admin", { project: ids.p2, role: "limited", layout: null })).status, 200);
    assert.equal((await put("admin", { project: ids.p2, role: "limited", layout: null })).status, 200);
    const events = (await db.pool.query("SELECT entity_type, entity_id, op, project_id, changes FROM events WHERE seq > $1 ORDER BY seq", [mark])).rows;
    assert.deepEqual(
      events.map((e) => [e.entity_type, e.op, Number(e.project_id), e.changes]),
      [
        ["_record_layout", "create", ids.p2, { layout: [null, { headerFields: ["status"] }], slot }],
        ["_record_layout", "update", ids.p2, { layout: [{ headerFields: ["status"] }, { headerFields: ["name"] }], slot }],
        ["_record_layout", "delete", ids.p2, { layout: [{ headerFields: ["name"] }, null], slot }],
      ],
    );
    assert.equal(new Set(events.map((e) => Number(e.entity_id))).size, 1);
    // A layout of several keys saved again unchanged writes nothing either, whatever order jsonb keeps its keys in.
    assert.equal((await put("admin", { project: ids.p2, role: "limited", layout: full })).status, 200);
    const once = await seq();
    assert.equal((await put("admin", { project: ids.p2, role: "limited", layout: full })).status, 200);
    assert.equal(await seq(), once);
    assert.equal((await put("admin", { project: ids.p2, role: "limited", layout: null })).status, 200);
    // The reader's feed does not show layout events.
    const feed = await call("admin", "GET", `/api/activity?project=${ids.p2}`);
    assert.ok(!feed.body.events.some((e: { type: string }) => e.type === "_record_layout"));
    await perms.saveRole("temp", "Temp", [{ entityType: "*", ops: ["view"] }]);
    assert.equal((await put("admin", { role: "temp", layout: {} })).status, 200);
    await db.pool.query("DELETE FROM roles WHERE key = 'temp'");
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM record_layouts WHERE role_id IS NOT NULL AND role_id NOT IN (SELECT id FROM roles)")).rows[0].n, 0);
  });
});
