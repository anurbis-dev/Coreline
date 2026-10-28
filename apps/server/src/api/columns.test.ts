import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { SchemaCache } from "./schema-cache.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("linked columns", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let base = "";
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, url: string, json: unknown) => {
    const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: json as object });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const shots = async (columns: unknown[], who = "admin") => {
    const r = await call(who, "/api/query", { type: "shot", sort: [{ field: "code" }], columns });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return Object.fromEntries(r.body.records.map((x: { fields: { code: string }; columns: Record<string, unknown> }) => [x.fields.code, x.columns]));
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
    // Ann sees everything except waiting tasks; Bob cannot see sequences.
    await perms.saveRole("no_waiting", "No waiting", [
      ...["project", "episode", "sequence", "shot", "asset", "step", "version"].map((t) => ({ entityType: t, ops: ["view"] as const })),
      { entityType: "task", ops: ["view"], where: { field: "status", op: "is_not", value: "wtg" } },
    ]);
    await perms.saveRole("no_seq", "No sequences", ["project", "shot", "task", "step", "version"].map((t) => ({ entityType: t, ops: ["view"] as const })));
    await perms.assignRole("no_waiting", { userId: 2 });
    await perms.assignRole("no_seq", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;

    const first = await call("admin", "/api/batch", { ops: [{ op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } }] });
    await meta.setProjectEntityTypes(null, first.body.records[0].id, { episode: true });
    const seeded = await call("admin", "/api/batch", {
      ops: [
        { op: "create", type: "episode", ref: "ep", fields: { project: { type: "project", id: first.body.records[0].id }, code: "ep01" } },
        { op: "create", type: "sequence", ref: "sq", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sq010", episode: { type: "episode", ref: "ep" } } },
        { op: "create", type: "shot", ref: "sh1", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh010", sequence: { type: "sequence", ref: "sq" } } },
        { op: "create", type: "shot", ref: "sh2", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh020", sequence: { type: "sequence", ref: "sq" } } },
        { op: "create", type: "shot", ref: "sh3", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh030" } },
        { op: "create", type: "step", ref: "anim", fields: { code: "anim" } },
        { op: "create", type: "step", ref: "comp", fields: { code: "comp" } },
        { op: "create", type: "task", ref: "t1", fields: { project: { type: "project", id: first.body.records[0].id }, name: "animate", entity: { type: "shot", ref: "sh1" }, step: { type: "step", ref: "anim" }, status: "ip", bid: 3 } },
        { op: "create", type: "task", ref: "t2", fields: { project: { type: "project", id: first.body.records[0].id }, name: "comp", entity: { type: "shot", ref: "sh1" }, step: { type: "step", ref: "comp" }, status: "wtg", bid: 2 } },
        { op: "create", type: "task", ref: "t3", fields: { project: { type: "project", id: first.body.records[0].id }, name: "animate", entity: { type: "shot", ref: "sh2" }, step: { type: "step", ref: "anim" }, status: "fin", bid: 5 } },
        { op: "create", type: "version", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh010_v001", entity: { type: "shot", ref: "sh1" } } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    // A later version, so "latest" has something to choose.
    await new Promise((r) => setTimeout(r, 5));
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "version", fields: { project: { type: "project", id: first.body.records[0].id }, code: "sh010_v002", entity: { type: "shot", id: seeded.body.records[2].id } } }] });
    ids.project = first.body.records[0].id;
    ids.sh010 = seeded.body.records[2].id;
    ids.t1 = seeded.body.records[7].id;
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("fields up the links", async () => {
    const c = await shots([{ path: "sequence.code" }, { path: "sequence.episode.code", key: "episode" }]);
    assert.deepEqual(c.sh010, { "sequence.code": "sq010", episode: "ep01" });
    assert.deepEqual(c.sh030, { "sequence.code": null, episode: null }, "no link, no value");
  });

  test("summaries of records that link down, and pivots", async () => {
    const c = await shots([
      { key: "tasks", summary: { type: "task", via: "entity", op: "count" } },
      { key: "statuses", summary: { type: "task", via: "entity", op: "breakdown", field: "status" } },
      { key: "bid", summary: { type: "task", via: "entity", op: "sum", field: "bid" } },
      { key: "names", summary: { type: "task", via: "entity", op: "list", field: "name" } },
      { key: "anim", summary: { type: "task", via: "entity", op: "latest", field: "status", filter: { field: "step.code", op: "is", value: "anim" } } },
      { key: "last_version", summary: { type: "version", via: "entity", op: "latest", field: "code" } },
      { key: "first_version", summary: { type: "version", via: "entity", op: "latest", field: "code", sort: [{ field: "created_at", dir: "asc" }] } },
    ]);
    assert.equal(c.sh010.tasks, 2);
    assert.deepEqual(c.sh010.statuses, { ip: 1, wtg: 1 });
    assert.equal(c.sh010.bid, 5);
    assert.deepEqual(c.sh010.names, ["animate", "comp"]);
    assert.deepEqual(c.sh010.anim, { id: ids.t1, value: "ip" });
    assert.equal(c.sh010.last_version.value, "sh010_v002");
    assert.equal(c.sh010.first_version.value, "sh010_v001");
    assert.deepEqual([c.sh020.tasks, c.sh020.anim.value, c.sh020.last_version], [1, "fin", null]);
    assert.deepEqual([c.sh030.tasks, c.sh030.statuses, c.sh030.bid, c.sh030.names], [0, {}, null, []]);
  });

  test("summaries through a multi link", async () => {
    const asset = await call("admin", "/api/batch", { ops: [{ op: "create", type: "asset", fields: { project: { type: "project", id: ids.project }, code: "hero" } }] });
    const hero = asset.body.records[0].id;
    const s = (await call("admin", "/api/query", { type: "shot", filter: { field: "code", op: "in", value: ["sh010", "sh020"] } })).body.records;
    await call("admin", "/api/bulk/update", { type: "shot", ids: s.map((x: { id: number }) => x.id), compute: { assets: { append: [{ type: "asset", id: hero }] } } });
    const r = await call("admin", "/api/query", { type: "asset", columns: [{ key: "shots", summary: { type: "shot", via: "assets", op: "count" } }] });
    assert.equal(r.body.records[0].columns.shots, 2);
  });

  test("every record a column touches goes through the reader's permissions", async () => {
    const c = await shots([{ key: "tasks", summary: { type: "task", via: "entity", op: "count" } }, { key: "statuses", summary: { type: "task", via: "entity", op: "breakdown", field: "status" } }], "ann");
    assert.equal(c.sh010.tasks, 1, "Ann does not see the waiting task");
    assert.deepEqual(c.sh010.statuses, { ip: 1 });
    const hidden = await call("bob", "/api/query", { type: "shot", columns: [{ path: "sequence.code" }] });
    assert.equal(hidden.status, 400, "Bob cannot see sequences, so the path is unknown to him");
    assert.equal((await call("bob", "/api/query", { type: "shot", columns: [{ summary: { type: "asset", via: "shots", op: "count" } }] })).status, 400);
  });

  test("bad column specs are refused", async () => {
    const bad = [
      { path: "code" },
      { path: "sequence.nope" },
      { summary: { type: "task", via: "name", op: "count" } },
      { summary: { type: "task", via: "entity", op: "sum", field: "name" } },
      { summary: { type: "task", via: "entity", op: "median", field: "bid" } },
      { summary: { type: "task", via: "entity", op: "breakdown" } },
      { summary: { type: "task", via: "entity", op: "count", filter: { field: "nope", op: "is", value: 1 } } },
    ];
    for (const spec of bad) assert.equal((await call("admin", "/api/query", { type: "shot", columns: [spec] })).status, 400, JSON.stringify(spec));
    assert.equal((await call("admin", "/api/query", { type: "shot", columns: [{ path: "sequence.code" }, { path: "sequence.code" }] })).status, 400, "duplicate keys");
  });

  test("columns refresh for some rows, and realtime tells when they are stale", async () => {
    const columns = [{ key: "tasks", summary: { type: "task", via: "entity", op: "count" } }];
    const fresh = await call("admin", "/api/columns", { type: "shot", ids: [ids.sh010], columns });
    assert.deepEqual(fresh.body.values, { [String(ids.sh010)]: { tasks: 2 } });

    const ws = new WebSocket(`ws://${base}/api/ws`, { headers: { authorization: `Bearer ${tokens.admin}` } });
    const inbox: Array<Record<string, any>> = [];
    ws.on("message", (d) => inbox.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once("open", r));
    const waitFor = async (pred: (m: Record<string, any>) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const m = inbox.find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`no matching message in ${JSON.stringify(inbox)}`);
    };
    ws.send(JSON.stringify({ t: "sub", sub: "shots", type: "shot", columns }));
    await waitFor((m) => m.t === "view");
    await call("admin", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: { type: "project", id: ids.project }, name: "light", entity: { type: "shot", id: ids.sh010 } } }] });
    const stale = await waitFor((m) => m.t === "columns_stale");
    assert.deepEqual(stale, { t: "columns_stale", sub: "shots", types: ["task"] });
    assert.equal((await call("admin", "/api/columns", { type: "shot", ids: [ids.sh010], columns })).body.values[String(ids.sh010)].tasks, 3);
    ws.close();
  });
});
