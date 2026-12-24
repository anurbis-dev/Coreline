import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { importSchema } from "../meta/transfer.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { FAVOURITE_LIMIT, RECENT_LIMIT, parseNotice } from "./marks.ts";

const templates = new URL("../../../../templates/", import.meta.url);

test("parseNotice reads only well-formed notices", () => {
  assert.deepEqual(parseNotice(JSON.stringify({ user: 1, kind: "recents", op: "upsert", type: "task", id: 2, at: "x" })), { user: 1, kind: "recents", op: "upsert", type: "task", id: 2, at: "x" });
  for (const bad of ["", "nope", "{}", JSON.stringify({ user: 1, kind: "other", op: "upsert", type: "task", id: 2 }), JSON.stringify({ user: "1", kind: "recents", op: "remove", type: "task", id: 2 })])
    assert.equal(parseNotice(bad), null, bad);
});

describe("favourites and recents (ADR-0090)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const versions: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {}, raw: res.body };
  };
  const write = async (who: string, ops: unknown[]) => {
    const r = await call(who, "POST", "/api/batch", { ops });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    for (const rec of r.body.records) versions[`${rec.type}:${rec.id}`] = rec.version;
    return r.body.records as Array<{ id: number; version: number }>;
  };
  const names = (items: Array<{ type: string; display: string | null }>) => items.map((x) => `${x.type}:${x.display}`);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    const seeded = await write("admin", [
      { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
      { op: "create", type: "project", fields: { name: "Apollo", code: "apollo" } },
      { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "anim" } },
      { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "secret" } },
      { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "light" } },
    ]);
    ["moon", "apollo", "anim", "secret", "light"].forEach((k, i) => (ids[k] = seeded[i]!.id));
    ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
    ids.bob = (await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" })).id;
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit", "delete"] }]);
    // Bob sees projects and every task except the one named "secret".
    await perms.saveRole("no_secret", "No secret", [
      { entityType: "project", ops: ["view"] },
      { entityType: "task", ops: ["view", "edit"], where: { field: "name", op: "is_not", value: "secret" } },
    ]);
    await perms.assignRole("editor", { userId: ids.ann });
    await perms.assignRole("no_secret", { userId: ids.bob });
    for (const [who, pw] of [["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    await app.listen({ host: "127.0.0.1", port: 0 });
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("favourites: star what one sees, once, journaled; unstar always succeeds and tells nothing", async () => {
    assert.equal((await call("bob", "PUT", `/api/me/favourites/project/${ids.moon}`)).status, 204);
    assert.equal((await call("bob", "PUT", `/api/me/favourites/project/${ids.moon}`)).status, 204, "again: nothing changes");
    assert.equal((await call("bob", "PUT", `/api/me/favourites/task/${ids.anim}`)).status, 204);
    assert.equal((await call("bob", "PUT", `/api/me/favourites/task/${ids.secret}`)).status, 404, "cannot star what one cannot see");
    assert.equal((await call("bob", "PUT", "/api/me/favourites/nope/1")).status, 404);
    const list = (await call("bob", "GET", "/api/me/favourites")).body.favourites;
    assert.deepEqual(names(list), ["task:anim", "project:Moon"], "newest star first");
    assert.equal(list[0].project, ids.moon);
    assert.deepEqual((await call("ann", "GET", "/api/me/favourites")).body.favourites, [], "each person has their own");

    const events = await db.pool.query("SELECT changes FROM events WHERE entity_type = '_favourite' AND entity_id = $1 ORDER BY seq", [ids.bob]);
    assert.equal(events.rowCount, 2, "one event per real change");
    assert.deepEqual(events.rows[0].changes, { favourite: [null, { type: "project", id: ids.moon }] });

    assert.equal((await call("bob", "DELETE", `/api/me/favourites/task/${ids.anim}`)).status, 204);
    assert.equal((await call("bob", "DELETE", `/api/me/favourites/task/${ids.secret}`)).status, 204, "not starred and hidden: same answer");
    assert.deepEqual(names((await call("bob", "GET", "/api/me/favourites")).body.favourites), ["project:Moon"]);
    assert.equal((await db.pool.query("SELECT 1 FROM events WHERE entity_type = '_favourite' AND entity_id = $1", [ids.bob])).rowCount, 3);
  });

  test("favourites: a record that becomes hidden is left out, kept, and comes back", async () => {
    assert.equal((await call("bob", "PUT", `/api/me/favourites/task/${ids.light}`)).status, 204);
    await write("admin", [{ op: "update", type: "task", id: ids.light, version: versions[`task:${ids.light}`], fields: { name: "secret" } }]);
    const hidden = await call("bob", "GET", "/api/me/favourites");
    assert.deepEqual(names(hidden.body.favourites), ["project:Moon"]);
    assert.ok(!hidden.raw.includes(`"id":${ids.light}`), "not even the id");
    assert.equal((await db.pool.query("SELECT 1 FROM favourites WHERE user_id = $1 AND entity_id = $2", [ids.bob, ids.light])).rowCount, 1, "kept");
    await write("admin", [{ op: "update", type: "task", id: ids.light, version: versions[`task:${ids.light}`], fields: { name: "light" } }]);
    assert.deepEqual(names((await call("bob", "GET", "/api/me/favourites")).body.favourites), ["task:light", "project:Moon"]);
    await call("bob", "DELETE", `/api/me/favourites/task/${ids.light}`);
  });

  test(`favourites: at most ${FAVOURITE_LIMIT} that the person sees; rows of records gone make room`, async () => {
    // 499 rows of records that do not exist (purged, say), then one real star: the limit is reached.
    await db.pool.query("INSERT INTO favourites (user_id, entity_type, entity_id, created_at) SELECT $1, 'task', 100000 + g, now() - (1000 - g) * interval '1 second' FROM generate_series(1, $2) g", [ids.ann, FAVOURITE_LIMIT - 1]);
    assert.equal((await call("ann", "PUT", `/api/me/favourites/project/${ids.moon}`)).status, 204, "the last one fits");
    assert.deepEqual(names((await call("ann", "GET", "/api/me/favourites")).body.favourites), ["project:Moon"], "rows of missing records are left out");
    // Over the count, but most rows are not on her list: the oldest of those makes room, and the event says so.
    assert.equal((await call("ann", "PUT", `/api/me/favourites/project/${ids.apollo}`)).status, 204);
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM favourites WHERE user_id = $1", [ids.ann])).rows[0].n, FAVOURITE_LIMIT);
    const ev = await db.pool.query("SELECT changes FROM events WHERE entity_type = '_favourite' AND entity_id = $1 ORDER BY seq DESC LIMIT 1", [ids.ann]);
    assert.deepEqual(ev.rows[0].changes, { favourite: [null, { type: "project", id: ids.apollo }], dropped: [{ type: "task", id: 100001 }, null] });
    assert.equal((await call("ann", "PUT", `/api/me/favourites/project/${ids.moon}`)).status, 204, "starring a starred one again is fine at the limit");

    // Every row on her list: refused.
    const created = await write("admin", Array.from({ length: FAVOURITE_LIMIT - 2 }, (_, i) => ({ op: "create", type: "task", fields: { project: { type: "project", id: ids.moon }, name: `fav${i}` } })));
    await db.pool.query("DELETE FROM favourites WHERE user_id = $1 AND entity_id > 100000", [ids.ann]);
    await db.pool.query("INSERT INTO favourites (user_id, entity_type, entity_id) SELECT $1, 'task', x FROM unnest($2::bigint[]) x", [ids.ann, created.map((r) => r.id)]);
    const over = await call("ann", "PUT", `/api/me/favourites/task/${ids.anim}`);
    assert.equal(over.status, 400);
    assert.match(over.body.error.message, /at most 500/);
    await db.pool.query("DELETE FROM favourites WHERE user_id = $1", [ids.ann]);
  });

  test("recents: opened records, last first, again moves to the top; hidden and trashed ones are left out", async () => {
    for (const k of ["anim", "light", "moon"]) {
      const type = k === "moon" ? "project" : "task";
      const r = await call("bob", "PUT", `/api/me/recents/${type}/${ids[k]}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(!Number.isNaN(Date.parse(r.body.at)));
    }
    assert.equal((await call("bob", "PUT", `/api/me/recents/task/${ids.secret}`)).status, 404, "cannot record what one cannot see");
    assert.deepEqual(names((await call("bob", "GET", "/api/me/recents")).body.recents), ["project:Moon", "task:light", "task:anim"]);
    await call("bob", "PUT", `/api/me/recents/task/${ids.anim}`);
    assert.deepEqual(names((await call("bob", "GET", "/api/me/recents?limit=2")).body.recents), ["task:anim", "project:Moon"]);

    // Renamed out of Bob's sight: left out, never shown by its old or new name.
    await write("admin", [{ op: "update", type: "task", id: ids.light, version: versions[`task:${ids.light}`], fields: { name: "secret" } }]);
    const hidden = await call("bob", "GET", "/api/me/recents");
    assert.deepEqual(names(hidden.body.recents), ["task:anim", "project:Moon"]);
    assert.ok(!hidden.raw.includes("secret") && !hidden.raw.includes("light"));
    await write("admin", [{ op: "update", type: "task", id: ids.light, version: versions[`task:${ids.light}`], fields: { name: "light" } }]);

    // In the trash: left out; restored: back.
    const del = await write("ann", [{ op: "delete", type: "task", id: ids.anim, version: versions[`task:${ids.anim}`] }]);
    assert.deepEqual(names((await call("bob", "GET", "/api/me/recents")).body.recents), ["project:Moon", "task:light"]);
    await write("ann", [{ op: "restore", type: "task", id: ids.anim, version: del[0]!.version }]);
    assert.deepEqual(names((await call("bob", "GET", "/api/me/recents")).body.recents), ["task:anim", "project:Moon", "task:light"]);
    assert.equal((await db.pool.query("SELECT 1 FROM events WHERE entity_type LIKE '_recent%'")).rowCount, 0, "recents are not journaled");
  });

  test(`recents: at most ${RECENT_LIMIT} per person, the oldest dropped on write`, async () => {
    const created = await write(
      "admin",
      Array.from({ length: RECENT_LIMIT + 5 }, (_, i) => ({ op: "create", type: "task", fields: { project: { type: "project", id: ids.moon }, name: `t${i}` } })),
    );
    for (const rec of created) assert.equal((await call("ann", "PUT", `/api/me/recents/task/${rec.id}`)).status, 200);
    const count = await db.pool.query("SELECT count(*)::int AS n FROM recents WHERE user_id = $1", [ids.ann]);
    assert.equal(count.rows[0].n, RECENT_LIMIT);
    const list = (await call("ann", "GET", "/api/me/recents")).body.recents;
    assert.equal(list.length, RECENT_LIMIT);
    assert.equal(list[0].display, `t${RECENT_LIMIT + 4}`);
    assert.equal(list.at(-1).display, "t5", "the first five were dropped");
  });

  test("changes reach the person's own sockets as deltas, and no one else's", async () => {
    const port = (app.server.address() as AddressInfo).port;
    const open = (who: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { headers: { authorization: `Bearer ${tokens[who]}` } });
      const messages: Array<Record<string, any>> = [];
      ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
      return { ws, messages };
    };
    const waitFor = async (messages: Array<Record<string, any>>, pred: (m: Record<string, any>) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const m = messages.find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`no matching message: ${JSON.stringify(messages)}`);
    };
    const tabs = [open("bob"), open("bob")];
    const other = open("ann");
    try {
      for (const s of [...tabs, other]) await waitFor(s.messages, (m) => m.t === "hello");
      assert.equal((await call("bob", "PUT", `/api/me/favourites/project/${ids.apollo}`)).status, 204);
      for (const s of tabs) {
        const m = await waitFor(s.messages, (x) => x.t === "personal" && x.kind === "favourites");
        assert.deepEqual({ ...m, item: { ...m.item, at: "" } }, { t: "personal", kind: "favourites", op: "upsert", item: { type: "project", id: ids.apollo, display: "Apollo", project: null, at: "" } });
      }
      await call("bob", "PUT", `/api/me/recents/task/${ids.light}`);
      for (const s of tabs) assert.equal((await waitFor(s.messages, (x) => x.t === "personal" && x.kind === "recents")).item.display, "light");
      await call("bob", "DELETE", `/api/me/favourites/project/${ids.apollo}`);
      for (const s of tabs) assert.deepEqual(await waitFor(s.messages, (x) => x.t === "personal" && x.op === "remove"), { t: "personal", kind: "favourites", op: "remove", type: "project", id: ids.apollo });
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(!other.messages.some((m) => m.t === "personal"), "Ann hears nothing of Bob's");
    } finally {
      for (const s of [...tabs, other]) s.ws.close();
    }
  });
});
