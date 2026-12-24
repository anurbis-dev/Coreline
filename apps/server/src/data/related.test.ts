// Related records and rolled-up activity (ADR-0062): a shot's tasks, versions and the notes about them, as the
// reader may see them.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { ensureStarterSetup } from "../setup/starter.ts";

describe("related records", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const typeOf: Record<string, string> = {};
  const names = (records: Array<{ type: string; id: number }>) =>
    records.map((r) => Object.keys(ids).find((k) => typeOf[k] === r.type && ids[k] === r.id) ?? `${r.type}:${r.id}`).sort();

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    const perms = new PermissionService(db.pool);
    await ensureStarterSetup(db.pool, meta, perms);
    const auth = new AuthService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    // Ann sees everything but notes.
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await perms.saveRole("no_notes", "No notes", ["project", "shot", "task", "version", "step", "person"].map((t) => ({ entityType: t, ops: ["view"] as const })));
    await perms.assignRole("no_notes", { userId: ann.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    // The starter's review status rules (ADR-0096) would add shot and task updates to the feeds this file counts.
    for (const rule of (await call("admin", "GET", "/api/automation/rules")).body.rules as Array<{ key: string; version: number }>) {
      assert.equal((await call("admin", "PATCH", `/api/automation/rules/${rule.key}`, { version: rule.version, enabled: false })).status, 200);
    }
    const p = { type: "project", ref: "p" };
    const plan: Array<[string, string, Record<string, unknown>]> = [
      ["project", "p", { name: "Moon", code: "moon" }],
      ["shot", "sh010", { project: p, code: "sh010" }],
      ["shot", "sh020", { project: p, code: "sh020" }],
      ["task", "anim", { project: p, name: "anim", entity: { type: "shot", ref: "sh010" } }],
      ["version", "v1", { project: p, code: "v1", entity: { type: "shot", ref: "sh010" }, task: { type: "task", ref: "anim" } }],
      ["note", "n_version", { project: p, body: "fix the arm", about: { type: "version", ref: "v1" } }],
      ["note", "n_shot", { project: p, body: "shot note", about: { type: "shot", ref: "sh010" } }],
      ["note", "n_other", { project: p, body: "elsewhere", about: { type: "shot", ref: "sh020" } }],
      // Another shot's task that waits for sh010's: a dependency, not a part of sh010.
      ["task", "comp", { project: p, name: "comp", entity: { type: "shot", ref: "sh020" }, upstream_tasks: [{ type: "task", ref: "anim" }] }],
    ];
    const r = await call("admin", "POST", "/api/batch", { ops: plan.map(([type, ref, fields]) => ({ op: "create", type, ref, fields })) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    plan.forEach(([type, ref], i) => {
      ids[ref] = r.body.records[i].id;
      typeOf[ref] = type;
    });
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("a shot's tasks and versions, and the notes about them", async () => {
    const two = await call("admin", "POST", "/api/related", { type: "shot", id: ids.sh010 });
    assert.equal(two.status, 200, JSON.stringify(two.body));
    assert.deepEqual(names(two.body.records), ["anim", "n_shot", "n_version", "v1"]);
    assert.equal(two.body.truncated, false);
    assert.ok(!names(two.body.records).includes("comp"), "dependencies and the project link are not followed");
    const one = await call("admin", "POST", "/api/related", { type: "shot", id: ids.sh010, depth: 1 });
    assert.deepEqual(names(one.body.records), ["anim", "n_shot", "v1"]);
    // The notes roll-up: only notes, found through the walk.
    const notes = await call("admin", "POST", "/api/related", { type: "shot", id: ids.sh010, types: ["note"] });
    assert.deepEqual(names(notes.body.records), ["n_shot", "n_version"]);
    // A task's version and the note about it (the version links to the task too).
    assert.deepEqual(names((await call("admin", "POST", "/api/related", { type: "task", id: ids.anim })).body.records), ["n_version", "v1"]);
  });

  test("only what the reader may see; a hidden record answers 404", async () => {
    assert.deepEqual(names((await call("ann", "POST", "/api/related", { type: "shot", id: ids.sh010 })).body.records), ["anim", "v1"]);
    assert.equal((await call("ann", "POST", "/api/related", { type: "note", id: ids.n_shot })).status, 404);
    assert.equal((await call("admin", "POST", "/api/related", { type: "shot", id: 999999 })).status, 404);
  });

  test("rolled-up activity: the record's own events and its related records'", async () => {
    const task = (await call("admin", "POST", "/api/query", { type: "task", filter: { field: "id", op: "is", value: ids.anim } })).body.records[0];
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: task.id, version: task.version, fields: { status: "ip" } }] })).status, 200);
    const own = await call("admin", "GET", `/api/activity?type=shot&id=${ids.sh010}`);
    assert.deepEqual(own.body.events.map((e: { type: string }) => e.type), ["shot"]);
    const rolled = await call("admin", "GET", `/api/activity?type=shot&id=${ids.sh010}&related=true`);
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
    const seen = rolled.body.events.map((e: { type: string; id: number; op: string }) => `${e.op} ${e.type}:${e.id}`);
    assert.deepEqual(seen, [
      `update task:${ids.anim}`,
      `create note:${ids.n_shot}`,
      `create note:${ids.n_version}`,
      `create version:${ids.v1}`,
      `create task:${ids.anim}`,
      `create shot:${ids.sh010}`,
    ]);
    assert.ok(!seen.some((s: string) => s.includes(`:${ids.n_other}`)));
    const forAnn = await call("ann", "GET", `/api/activity?type=shot&id=${ids.sh010}&related=true`);
    assert.ok(!forAnn.body.events.some((e: { type: string }) => e.type === "note"), "no notes for Ann");
    assert.equal((await call("admin", "GET", "/api/activity?related=true")).status, 400, "related needs a record");
    // Through read-many, as the record page would ask.
    const many = await call("admin", "POST", "/api/read-many", { requests: [{ key: "a", read: "activity", body: { type: "shot", id: ids.sh010, related: true, limit: 2 } }] });
    assert.equal(many.body.results.a.body.events.length, 2);
    assert.equal(rolled.body.truncated, false);

    // Deleted records keep their history in the feed: a deleted version, and a deleted shot's own page.
    const v1 = (await call("admin", "POST", "/api/query", { type: "version", filter: { field: "id", op: "is", value: ids.v1 } })).body.records[0];
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "version", id: v1.id, version: v1.version }] })).status, 200);
    const afterDelete = await call("admin", "GET", `/api/activity?type=shot&id=${ids.sh010}&related=true`);
    assert.equal(afterDelete.body.events[0].op, "delete");
    assert.equal(afterDelete.body.events[0].id, ids.v1);
    assert.ok(afterDelete.body.events.some((e: { type: string; id: number }) => e.type === "note" && e.id === ids.n_version), "the note about the deleted version too");
    const sh = (await call("admin", "POST", "/api/query", { type: "shot", filter: { field: "id", op: "is", value: ids.sh020 } })).body.records[0];
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "shot", id: sh.id, version: sh.version }] })).status, 200);
    const gone = await call("admin", "GET", `/api/activity?type=shot&id=${ids.sh020}&related=true`);
    assert.deepEqual(gone.body.events.filter((e: { type: string }) => e.type === "shot").map((e: { op: string }) => e.op), ["delete", "create"]);
  });
});
