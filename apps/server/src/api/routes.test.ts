import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

let TOKEN = "";

describe("HTTP API", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const call = async (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, token: string | null = TOKEN) => {
    const res = await app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { status: res.statusCode, body: res.json() };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const auth = new AuthService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms: new PermissionService(db.pool), secureCookies: false } });
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { login: "admin", password: "admin-password", returnToken: true } });
    TOKEN = login.json().token;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("every API route needs a signed-in user", async () => {
    assert.equal((await call("GET", "/api/schema", undefined, null)).status, 401);
    assert.equal((await call("GET", "/api/schema", undefined, "x".repeat(40))).status, 401);
    assert.equal((await call("POST", "/api/query", { type: "project" }, null)).status, 401);
    assert.equal((await call("GET", "/health", undefined, null)).status, 200);
  });

  test("builds a schema, writes, reads, and reports conflicts", async () => {
    assert.equal((await call("POST", "/api/schema/status-lists", { key: "st", label: "Status", statuses: [{ key: "ip", label: "In progress" }, { key: "fin", label: "Final" }] })).status, 201);
    assert.equal((await call("POST", "/api/schema/entity-types", { key: "shot", label: "Shot", labelPlural: "Shots" })).status, 201);
    assert.equal((await call("POST", "/api/schema/entity-types/shot/fields", { key: "code", label: "Code", type: "text", required: true, filterable: true })).status, 201);
    const s = await call("POST", "/api/schema/entity-types/shot/fields", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    assert.equal(s.status, 201);
    const shot = s.body.entityTypes.find((t: { key: string }) => t.key === "shot");
    assert.deepEqual(shot.fields.map((f: { key: string }) => f.key), ["id", "created_at", "updated_at", "project", "thumbnail", "code", "status"]);

    const w = await call("POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon" } },
        { op: "create", type: "shot", fields: { project: { type: "project", ref: "p" }, code: "sh010", status: "ip" } },
        { op: "create", type: "shot", fields: { project: { type: "project", ref: "p" }, code: "sh020", status: "fin" } },
      ],
    });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal(w.body.records.length, 3);
    const sh010 = w.body.records[1];

    const q = await call("POST", "/api/query", { type: "shot", filter: { field: "status", op: "is", value: "ip" }, sort: [{ field: "code" }] });
    assert.equal(q.status, 200);
    assert.deepEqual(q.body.records.map((r: { fields: { code: string } }) => r.fields.code), ["sh010"]);
    assert.equal(q.body.nextCursor, null);

    assert.deepEqual((await call("POST", "/api/count", { type: "shot" })).body, { count: 2 });
    assert.deepEqual((await call("POST", "/api/group-counts", { type: "shot", field: "status" })).body.groups, [
      { value: "fin", count: 1 },
      { value: "ip", count: 1 },
    ]);
    // The panel's sections in one round (ADR-0045): a section's counts ignore its own selection.
    const facets = await call("POST", "/api/group-counts", { type: "shot", sections: [{ field: "status", selection: { field: "status", op: "is", value: "ip" } }, { key: "codes", field: "code" }] });
    assert.equal(facets.status, 200, JSON.stringify(facets.body));
    assert.deepEqual(facets.body.sections.status, { groups: [{ value: "fin", count: 1 }, { value: "ip", count: 1 }], total: 2, truncated: false });
    assert.deepEqual(facets.body.sections.codes.groups, [{ value: "sh010", count: 1 }]);
    assert.equal((await call("POST", "/api/group-counts", { type: "shot" })).status, 400, "field or sections");
    assert.equal((await call("POST", "/api/group-counts", { type: "shot", field: "status" })).body.truncated, false);
    assert.equal((await call("POST", "/api/group-counts", { type: "shot", sections: [{ field: "created_at" }] })).body.error.message, 'section 0: group date-times by a bucket (day, week, month, year)');
    // Summaries (ADR-0048): totals, and per group with `groupBy`.
    const summary = await call("POST", "/api/aggregate", {
      type: "shot",
      groupBy: ["status"],
      aggregates: [{ op: "count" }, { op: "breakdown", field: "status" }, { key: "final", op: "percent", field: "status", values: ["fin"] }, { op: "max", field: "code" }],
    });
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.equal(summary.body.count, 2);
    assert.deepEqual(summary.body.values, { count: 2, "status:breakdown": [{ value: "fin", count: 1 }, { value: "ip", count: 1 }], final: 50, "code:max": "sh020" });
    assert.deepEqual(summary.body.groups.map((g: { by: unknown[]; count: number }) => [g.by, g.count]), [[["fin"], 1], [["ip"], 1]]);
    assert.equal(summary.body.truncated, false);
    assert.equal("groups" in (await call("POST", "/api/aggregate", { type: "shot", aggregates: [{ op: "count" }] })).body, false, "no groups without groupBy");
    assert.equal((await call("POST", "/api/aggregate", { type: "shot", aggregates: [{ op: "median", field: "code" }] })).status, 400);
    assert.equal((await call("POST", "/api/aggregate", { type: "shot", aggregates: [{ op: "sum", field: "code" }] })).status, 400);
    assert.equal((await call("POST", "/api/aggregate", { type: "shot", groupBy: ["a", "b", "c", "d"], aggregates: [] })).status, 400);
    assert.equal((await call("POST", "/api/aggregate", { type: "shot", groupBy: ["status", "code"], order: "count", aggregates: [] })).status, 400, "count order on one level only");
    assert.equal((await call("POST", "/api/aggregate", { type: "shot", aggregates: [{ key: "__proto__", op: "count" }] })).status, 400);
    assert.equal((await call("POST", "/api/aggregate", { type: "shot", aggregates: [{ op: "max", field: "code", values: ["x"] }] })).status, 400);
    // Default sections a reader cannot count are left out, and a type left with none falls back to the client's ranking.
    // A tree needs a link and a parent field to group by (ADR-0094): the project's phase.
    assert.equal((await call("POST", "/api/schema/entity-types/project/fields", { key: "phase", label: "Phase", type: "status", settings: { statusList: "st" } })).status, 201);
    const saved = await call("PATCH", "/api/settings", {
      "ui.filterSections": { shot: [{ field: "status" }, { field: "created_at" }, { field: "status", bucket: "week" }, { field: "nope" }, { field: "project>phase" }, { field: "project>name" }, { field: "project>nope" }], project: [{ field: "created_at" }] },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual((await call("GET", "/api/ui-settings")).body.settings["ui.filterSections"], { shot: [{ field: "status" }, { field: "project>phase" }] }, "a tree is kept when every level can be counted, and its top is a link, status, choice or checkbox (ADR-0094)");
    assert.equal((await call("PATCH", "/api/settings", { "ui.filterSections": { shot: [{ field: "project>phase", bucket: "week" }] } })).status, 400, "a tree takes no bucket");
    // A tree's pieces (ADR-0094): one level under a node, in a group that ignores its own selection.
    const pieces = await call("POST", "/api/group-counts", {
      type: "shot",
      sections: [
        { key: "tree", field: "project.name", group: "tree", selection: { field: "code", op: "is", value: "sh010" } },
        { key: "tree#1", field: "code", group: "tree", within: { field: "project.name", op: "is_null" } },
      ],
    });
    assert.equal(pieces.status, 200, JSON.stringify(pieces.body));
    assert.deepEqual(pieces.body.sections["tree#1"].groups, [], "the group's selection does not narrow its other pieces; within does");
    assert.equal((await call("POST", "/api/group-counts", { type: "shot", field: "status", sections: [{ field: "code" }] })).status, 400);
    assert.equal((await call("POST", "/api/group-counts", { type: "shot", sections: [{ field: "code", bucket: "day" }] })).status, 400);
    assert.equal((await call("GET", `/api/records/shot/${sh010.id}`)).body.fields.code, "sh010");
    assert.equal((await call("GET", "/api/records/shot/999999")).status, 404);

    const u = await call("POST", "/api/batch", { ops: [{ op: "update", type: "shot", id: sh010.id, version: 1, fields: { status: "fin" } }] });
    assert.equal(u.status, 200);
    const conflict = await call("POST", "/api/batch", { ops: [{ op: "update", type: "shot", id: sh010.id, version: 1, fields: { status: "ip" } }] });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "conflict");
    assert.equal(conflict.body.error.current.version, 2);
    assert.equal(conflict.body.error.current.fields.status, "fin");
  });

  test("invalid requests get 400 with a reason", async () => {
    const cases: Array<[string, unknown]> = [
      ["/api/batch", { ops: [{ op: "create", type: "shot", fields: { code: "x" } }] }],
      ["/api/batch", { ops: [] }],
      ["/api/query", { type: "shot", filter: { field: "nope", op: "is", value: 1 } }],
      ["/api/query", { type: "shot", limit: 100000 }],
      ["/api/query", { type: "Shot!" }],
      ["/api/schema/entity-types", { key: "shot", label: "Again" }],
      ["/api/schema/entity-types/shot/fields", { key: "x", label: "X", type: "nope" }],
    ];
    for (const [url, body] of cases) {
      const r = await call("POST", url, body);
      assert.equal(r.status, 400, `${url} ${JSON.stringify(body)} -> ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, "invalid");
      assert.ok(r.body.error.message.length > 0);
    }
  });

  test("schema export and dry-run import", async () => {
    const exp = await call("GET", "/api/schema/export");
    assert.equal(exp.status, 200);
    assert.equal(exp.body.format, "cuetrack-schema");
    const dry = await call("POST", "/api/schema/import", { document: exp.body, dryRun: true });
    assert.deepEqual(dry.body, { plan: { statusLists: [], entityTypes: [], fields: [], conflicts: [], names: [] }, applied: false });
    assert.equal((await call("POST", "/api/schema/import", { document: { format: "other" } })).status, 400);
  });

  test("making an existing field filterable runs as a background job", async () => {
    assert.equal((await call("POST", "/api/schema/entity-types/shot/fields", { key: "notes", label: "Notes", type: "text" })).status, 201);
    const started = await call("POST", "/api/schema/entity-types/shot/fields/notes/filterable", { filterable: true });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    let job = started.body;
    for (let i = 0; i < 400 && job.state !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      job = (await call("GET", `/api/schema/jobs/${job.id}`)).body;
    }
    assert.equal(job.state, "done");
    assert.equal(job.progress, 1);
    const schema = (await call("GET", "/api/schema")).body;
    const notes = schema.entityTypes.find((t: { key: string }) => t.key === "shot").fields.find((f: { key: string }) => f.key === "notes");
    assert.equal(notes.filterable, true);
    assert.equal((await call("POST", "/api/schema/entity-types/shot/fields/notes/filterable", { filterable: true })).status, 400);

    // The admin panel finds the newest job of each field of a type.
    const back = await call("POST", "/api/schema/entity-types/shot/fields/notes/filterable", { filterable: false });
    assert.equal(back.status, 202);
    const listed = await call("GET", "/api/schema/jobs?entityType=shot");
    assert.equal(listed.status, 200);
    const forNotes = listed.body.jobs.filter((j: { field: string }) => j.field === "notes");
    assert.equal(forNotes.length, 1);
    assert.equal(forNotes[0].id, back.body.id);
    assert.equal(forNotes[0].action, "demote");
    assert.deepEqual((await call("GET", "/api/schema/jobs?entityType=nothing_here")).body, { jobs: [] });
    assert.equal((await call("GET", "/api/schema/jobs")).status, 400);
    for (let i = 0; i < 400 && (await call("GET", `/api/schema/jobs/${back.body.id}`)).body.state !== "done"; i++) await new Promise((r) => setTimeout(r, 50));
  });

  test("a schema change made elsewhere is picked up without a restart", async () => {
    const other = new MetaService(db.pool);
    await other.createEntityType(null, { key: "asset", label: "Asset" });
    const s = await call("GET", "/api/schema");
    assert.ok(s.body.entityTypes.some((t: { key: string }) => t.key === "asset"));
    const w = await call("POST", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: 1 } } }] });
    assert.equal(w.status, 200, JSON.stringify(w.body));
  });
});
