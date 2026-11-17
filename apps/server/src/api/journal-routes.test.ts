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

describe("journal audit view", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const journal = async (query: string) => {
    const r = await call("admin", "GET", `/api/journal${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { events: any[]; next: string | null };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    ids.admin = (await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true })).id;
    ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit", "delete"] }]);
    await perms.assignRole("editor", { userId: ids.ann });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;

    // Importing the schema journaled over a hundred events; the tests look at what comes after.
    ids.base = Number((await db.pool.query("SELECT max(seq) AS seq FROM events")).rows[0].seq);
    const p = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Moon", code: "moon" } }, { op: "create", type: "project", fields: { name: "Sun", code: "sun" } }] });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    ids.p1 = p.body.records[0].id;
    ids.p2 = p.body.records[1].id;
    const s = await call("ann", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "shot", fields: { project: { type: "project", id: ids.p1 }, code: "sh010" } },
        { op: "create", type: "shot", fields: { project: { type: "project", id: ids.p2 }, code: "sh020" } },
      ],
    });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    ids.shot = s.body.records[0].id;
    const u = await call("ann", "POST", "/api/batch", { ops: [{ op: "update", type: "shot", id: ids.shot, version: s.body.records[0].version, fields: { code: "sh011" } }] });
    assert.equal(u.status, 200, JSON.stringify(u.body));
    // A system event: a server setting changed by the admin.
    assert.equal((await call("admin", "PATCH", "/api/settings", { "uploads.maxActivePerUser": 30 })).status, 200);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("administrators only", async () => {
    const r = await call("ann", "GET", "/api/journal");
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "forbidden");
    assert.equal((await app.inject({ method: "GET", url: "/api/journal" })).statusCode, 401);
  });

  test("lists every event newest first, system events included, with actor and changes as stored", async () => {
    const page = await journal("");
    assert.equal(page.events.length, 100, "100 events by default");
    assert.equal(page.next, String(page.events[99].seq));
    const events = page.events.filter((e) => e.seq > ids.base!);
    assert.equal(events.length, 6);
    const seqs = events.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => b - a));
    const settings = events[0];
    assert.deepEqual([settings.entityType, settings.op, settings.actor.login, settings.projectId], ["_settings", "update", "admin", null]);
    assert.deepEqual(settings.changes, { "uploads.maxActivePerUser": [20, 30] });
    const update = events[1];
    assert.deepEqual([update.entityType, update.entityId, update.op, update.projectId, update.actor], ["shot", ids.shot, "update", ids.p1, { id: ids.ann, login: "ann", name: "Ann" }]);
    assert.deepEqual(update.changes.code, ["sh010", "sh011"]);
    assert.ok(!Number.isNaN(Date.parse(update.at)) && update.at.endsWith("Z"));
    assert.equal(typeof update.tx, "number");
  });

  test("filters by actor, type, id, project, op, and time", async () => {
    const byAnn = await journal(`?actor=${ids.ann}`);
    assert.equal(byAnn.events.length, 3);
    assert.ok(byAnn.events.every((e) => e.actor.id === ids.ann));
    assert.deepEqual((await journal("?type=_settings")).events.map((e) => e.entityType), ["_settings"]);
    assert.deepEqual((await journal(`?type=shot&id=${ids.shot}`)).events.map((e) => e.op), ["update", "create"]);
    const inP2 = await journal(`?project=${ids.p2}`);
    assert.deepEqual(inP2.events.map((e) => [e.entityType, e.op]), [["shot", "create"]]);
    assert.deepEqual((await journal("?op=update&type=shot")).events.map((e) => e.entityId), [ids.shot]);
    const creates = await journal(`?op=create&project=${ids.p1}`);
    assert.equal(creates.events.length, 1);
    assert.ok(creates.events.every((e) => e.op === "create"));
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    assert.equal((await journal(`?from=${encodeURIComponent(future)}`)).events.length, 0);
    assert.equal((await journal(`?to=${encodeURIComponent(past)}`)).events.length, 0);
    assert.equal((await journal(`?actor=${ids.ann}&from=${encodeURIComponent(past)}&to=${encodeURIComponent(future)}`)).events.length, 3);
  });

  test("pages with before and next", async () => {
    const all = (await journal(`?actor=${ids.ann}`)).events.map((e) => e.seq);
    assert.equal(all.length, 3);
    const first = await journal(`?actor=${ids.ann}&limit=2`);
    assert.deepEqual(first.events.map((e) => e.seq), all.slice(0, 2));
    assert.equal(first.next, String(all[1]));
    const second = await journal(`?actor=${ids.ann}&limit=2&before=${first.next}`);
    assert.deepEqual(second.events.map((e) => e.seq), all.slice(2));
    assert.equal(second.next, null);
    // Exactly a full last page still ends the list.
    assert.equal((await journal(`?actor=${ids.ann}&limit=3`)).next, null);
  });

  test("time-filtered pages go by event time, then seq, with a time cursor", async () => {
    const from = encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString());
    const all = (await journal(`?actor=${ids.ann}`)).events.map((e) => e.seq);
    const seen: number[] = [];
    let before: string | null = null;
    // Ann's two creates share one transaction and so one time: the cursor tells them apart by seq.
    for (let i = 0; i < 4; i++) {
      const page: { events: any[]; next: string | null } = await journal(`?actor=${ids.ann}&from=${from}&limit=1${before ? `&before=${encodeURIComponent(before)}` : ""}`);
      seen.push(...page.events.map((e) => e.seq));
      if (!page.next) break;
      assert.match(page.next, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\|\d+$/);
      before = page.next;
    }
    assert.deepEqual(seen, all);
    // A plain seq still works as a cursor on a time-filtered list.
    assert.deepEqual((await journal(`?actor=${ids.ann}&from=${from}&before=${all[0]}`)).events.map((e) => e.seq), all.slice(1));
  });

  test("rejects bad parameters", async () => {
    const huge = "9".repeat(20);
    for (const q of [
      "?id=1",
      "?op=frob",
      "?limit=501",
      "?from=yesterday",
      "?type=Bad-Type",
      "?actor=0",
      "?from=0000-01-01T00:00:00Z",
      "?to=2026-02-30T00:00:00Z",
      `?before=${huge}`,
      `?actor=${huge}`,
      `?type=shot&id=${huge}`,
      `?project=${huge}`,
      "?before=nope",
      "?before=2026-01-01|5",
    ]) {
      const r = await call("admin", "GET", `/api/journal${q}`);
      assert.equal(r.status, 400, `${q}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, "invalid", q);
    }
  });
});
