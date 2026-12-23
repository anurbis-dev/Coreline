// Permanent delete from the Trash (ADR-0081): administrators only, what goes along, `purge` events with past events
// kept, no undo, projects that still hold records, the file cleanup, retention, and a purged record's 404.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { cleanupFiles } from "../files/cleanup.ts";
import { purgeExpired } from "./trash-purge.ts";

type Body = Record<string, any>;

describe("trash purge", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  const tokens: Record<string, string> = {};
  let sent = 0;

  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Body };
  };
  const batch = async (ops: unknown[]) => {
    const r = await call("admin", "POST", "/api/batch", { ops });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records as Array<{ id: number; type: string }>;
  };
  const trash = async (type: string, ids: number[]) => assert.equal((await call("admin", "POST", "/api/bulk/delete", { type, ids })).status, 200);
  const file = async (name: string) =>
    Number((await db.pool.query("INSERT INTO files (storage, key, name, size, mime, sha256, status) VALUES ('disk', $1, $1, 1, 'image/png', 'x', 'ready') RETURNING id", [`k/${name}`])).rows[0].id);
  const exists = async (table: string, id: number) => (await db.pool.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).rowCount === 1;
  const P = (id: number) => ({ type: "project", id });

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "shot", label: "Shot", labelPlural: "Shots" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "thumb", label: "Picture", type: "image" });
    await meta.updateEntityType(null, "shot", { displayField: "code" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot", "task"] } });
    await meta.createField(null, "task", { key: "attachment", label: "File", type: "file" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await perms.saveRole("lead", "Lead", [{ entityType: "*", ops: ["view", "create", "edit", "delete"] }]);
    await perms.assignRole("lead", { userId: 2 });
    // Bob sees only shots of his own projects (he is in none): a row condition the purged row can no longer answer.
    await perms.saveRole("member", "Member", [{ entityType: "shot", ops: ["view"], where: { field: "project", op: "in", value: { myProjects: true } } }]);
    await perms.assignRole("member", { userId: 3 });
    app = buildApp({
      checkDatabase: async () => {},
      version: "test",
      api: { pool: db.pool, meta, auth, perms, secureCookies: false, cleanupQueue: { enqueueCleanup: async () => void sent++ } },
    });
    await app.ready();
    for (const [who, pw] of [
      ["admin", "admin-password"],
      ["ann", "ann-password-1"],
      ["bob", "bob-password-1"],
    ] as const)
      tokens[who] = (await auth.login(who, pw))!.token;
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": { type: "task", link: "entity", name: "name" } })).status, 200);
    await batch([
      { op: "create", type: "project", fields: { name: "One" } },
      { op: "create", type: "project", fields: { name: "Empty" } },
    ]);
  });

  after(async () => {
    await app.close();
    await db.drop();
  });

  test("an administrator purges a trashed shot with its tasks; events stay and a purge event is appended", async () => {
    const pic = await file("sh010.png");
    const [shot] = await batch([{ op: "create", type: "shot", fields: { project: P(1), code: "SH010", thumb: { id: pic } } }]);
    const [t1, t2] = await batch([
      { op: "create", type: "task", fields: { project: P(1), name: "Anim", entity: { type: "shot", id: shot!.id } } },
      { op: "create", type: "task", fields: { project: P(1), name: "Comp", entity: { type: "shot", id: shot!.id } } },
    ]);
    await trash("shot", [shot!.id]);
    const before = Number((await db.pool.query("SELECT count(*) FROM events")).rows[0].count);

    // Not an administrator: refused, nothing deleted.
    const ann = await call("ann", "POST", "/api/trash/purge", { items: [{ type: "shot", id: shot!.id }] });
    assert.equal(ann.status, 403);
    assert.equal(await exists("e_shot", shot!.id), true);

    sent = 0;
    const res = await call("admin", "POST", "/api/trash/purge", { items: [{ type: "shot", id: shot!.id }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual({ purged: res.body.purged, files: res.body.files }, { purged: 3, files: 1 });
    assert.equal(sent, 1, "the cleanup job is sent after the commit");
    for (const [table, id] of [
      ["e_shot", shot!.id],
      ["e_task", t1!.id],
      ["e_task", t2!.id],
    ] as const)
      assert.equal(await exists(table, id), false);
    // Past events are all there; three purge events in one transaction, the shot's carrying its name.
    const events = (await db.pool.query("SELECT entity_type, entity_id, op, tx_seq, changes FROM events WHERE seq > (SELECT max(seq) FROM events) - 3 ORDER BY seq")).rows;
    assert.equal(Number((await db.pool.query("SELECT count(*) FROM events")).rows[0].count), before + 3);
    assert.deepEqual(
      events.map((e) => [e.entity_type, Number(e.entity_id), e.op]),
      [
        ["shot", shot!.id, "purge"],
        ["task", t1!.id, "purge"],
        ["task", t2!.id, "purge"],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0])) || Number(a[1]) - Number(b[1])),
    );
    assert.deepEqual(events.find((e) => e.entity_type === "shot")!.changes, { code: ["SH010", null] });
    assert.equal(new Set(events.map((e) => e.tx_seq)).size, 1);
    assert.ok((await db.pool.query("SELECT 1 FROM events WHERE entity_type = 'shot' AND entity_id = $1 AND op = 'create'", [shot!.id])).rowCount);
    // Cannot be undone.
    const undo = await call("admin", "POST", "/api/undo", { tx: res.body.tx });
    assert.equal(undo.status, 400);
    assert.match(undo.body.error.message, /cannot be undone/);
    // The record's page learns it was deleted for good, with its name.
    const page = await call("ann", "GET", `/api/records/shot/${shot!.id}`);
    assert.equal(page.status, 404);
    assert.equal(page.body.error.details.purged.name, "SH010");
    assert.equal((await call("ann", "GET", "/api/records/shot/999999")).body.error.details, undefined);
    // A reader whose view of shots has a row condition learns nothing: the row cannot be checked any more.
    const bob = await call("bob", "GET", `/api/records/shot/${shot!.id}`);
    assert.equal(bob.status, 404);
    assert.equal(bob.body.error.details, undefined);
    assert.doesNotMatch(bob.body.error.message, /permanently/);
    // The history stays readable: the purge and the earlier events, named by the purge event.
    const feed = await call("ann", "GET", `/api/activity?type=shot&id=${shot!.id}`);
    assert.equal(feed.status, 200, JSON.stringify(feed.body));
    assert.deepEqual(
      feed.body.events.map((e: Body) => [e.op, e.display]),
      [
        ["purge", "SH010"],
        ["delete", "SH010"],
        ["create", "SH010"],
      ],
    );
    assert.deepEqual(
      (await call("ann", "GET", "/api/activity?op=purge&type=shot")).body.events.map((e: Body) => e.id),
      [shot!.id],
    );
    assert.deepEqual((await call("bob", "GET", `/api/activity?type=shot&id=${shot!.id}`)).body.events, []);
    // Unreferenced now: the cleanup removes the file row and hands its object to the storage trash.
    assert.deepEqual(await cleanupFiles(db.pool), { removed: 1, kept: 0 });
    assert.equal(await exists("files", pic), false);
    assert.ok((await db.pool.query("SELECT 1 FROM storage_trash WHERE key = 'k/sh010.png'")).rowCount);
    assert.equal(Number((await db.pool.query("SELECT count(*) FROM file_cleanup")).rows[0].count), 0);
  });

  test("a live record, an unknown one and a record that went along are told apart", async () => {
    const [shot] = await batch([{ op: "create", type: "shot", fields: { project: P(1), code: "SH020" } }]);
    const [task] = await batch([{ op: "create", type: "task", fields: { project: P(1), name: "Anim", entity: { type: "shot", id: shot!.id } } }]);
    const live = await call("admin", "POST", "/api/trash/purge", { items: [{ type: "shot", id: shot!.id }] });
    assert.equal(live.status, 400);
    assert.match(live.body.error.message, /not in the Trash/);
    assert.equal((await call("admin", "POST", "/api/trash/purge", { items: [{ type: "shot", id: 999999 }] })).status, 404);
    await trash("shot", [shot!.id]);
    // The task went with the shot: it may be purged alone; the shot stays in the Trash.
    const alone = await call("admin", "POST", "/api/trash/purge", { items: [{ type: "task", id: task!.id }] });
    assert.equal(alone.status, 200, JSON.stringify(alone.body));
    assert.equal(alone.body.purged, 1);
    assert.equal(await exists("e_shot", shot!.id), true);
  });

  test("a file another record still references is kept", async () => {
    const shared = await file("shared.png");
    const [a, b] = await batch([
      { op: "create", type: "shot", fields: { project: P(1), code: "SH030", thumb: { id: shared } } },
      { op: "create", type: "shot", fields: { project: P(1), code: "SH040", thumb: { id: shared } } },
    ]);
    await trash("shot", [a!.id, b!.id]);
    assert.equal((await call("admin", "POST", "/api/trash/purge", { items: [{ type: "shot", id: a!.id }] })).status, 200);
    // b, in the Trash, still holds it.
    assert.deepEqual(await cleanupFiles(db.pool), { removed: 0, kept: 1 });
    assert.equal(await exists("files", shared), true);
    assert.equal((await call("admin", "POST", "/api/trash/purge", { items: [{ type: "shot", id: b!.id }] })).status, 200);
    assert.deepEqual(await cleanupFiles(db.pool), { removed: 1, kept: 0 });
  });

  test("a file held only in a retired field is queued too, and files still processing do not hold up the rest", async () => {
    await meta.createField(null, "shot", { key: "old_pic", label: "Old picture", type: "image" });
    const oldPic = await file("old.png");
    const [shot] = await batch([{ op: "create", type: "shot", fields: { project: P(1), code: "SH050", old_pic: { id: oldPic } } }]);
    await meta.retireField(null, "shot", "old_pic");
    await trash("shot", [shot!.id]);
    // Earlier in the list: files a job is still processing, more than one cleanup batch of them.
    const busy: number[] = [];
    for (let i = 0; i < 3; i++) busy.push(await file(`busy${i}.png`));
    await db.pool.query("UPDATE files SET status = 'processing' WHERE id = ANY($1::bigint[])", [busy]);
    await db.pool.query("INSERT INTO file_cleanup (file_id, queued_at) SELECT unnest($1::bigint[]), now() - interval '1 day'", [busy]);
    const res = await call("admin", "POST", "/api/trash/purge", { items: [{ type: "shot", id: shot!.id }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.files, 1);
    assert.deepEqual(await cleanupFiles(db.pool, 2), { removed: 1, kept: 0 });
    assert.equal(await exists("files", oldPic), false);
    assert.equal(Number((await db.pool.query("SELECT count(*) FROM file_cleanup")).rows[0].count), 3, "busy files wait for a later run");
    await db.pool.query("UPDATE files SET status = 'ready' WHERE id = ANY($1::bigint[])", [busy]);
    assert.deepEqual(await cleanupFiles(db.pool, 2), { removed: 3, kept: 0 });
  });

  test("a project is purged only when it holds no records", async () => {
    const [proj] = await batch([{ op: "create", type: "project", fields: { name: "Doomed" } }]);
    const [shot] = await batch([{ op: "create", type: "shot", fields: { project: P(proj!.id), code: "D010" } }]);
    await trash("shot", [shot!.id]);
    await trash("project", [proj!.id]);
    const held = await call("admin", "POST", "/api/trash/purge", { items: [{ type: "project", id: proj!.id }] });
    assert.equal(held.status, 409);
    assert.match(held.body.error.message, /still holds 1 Shot/);
    // With its records in the same request it goes.
    const both = await call("admin", "POST", "/api/trash/purge", {
      items: [
        { type: "shot", id: shot!.id },
        { type: "project", id: proj!.id },
      ],
    });
    assert.equal(both.status, 200, JSON.stringify(both.body));
    assert.equal(await exists("e_project", proj!.id), false);
  });

  test("retention purges what has been in the Trash longer than the setting, and skips projects that hold records", async () => {
    const [old, fresh] = await batch([
      { op: "create", type: "shot", fields: { project: P(1), code: "OLD" } },
      { op: "create", type: "shot", fields: { project: P(1), code: "FRESH" } },
    ]);
    const [proj] = await batch([{ op: "create", type: "project", fields: { name: "Held" } }]);
    const [kept] = await batch([{ op: "create", type: "shot", fields: { project: P(proj!.id), code: "KEPT" } }]);
    await trash("shot", [old!.id, fresh!.id]);
    await trash("project", [proj!.id]);
    await db.pool.query("UPDATE e_shot SET deleted_at = now() - interval '40 days' WHERE id = $1", [old!.id]);
    await db.pool.query("UPDATE e_project SET deleted_at = now() - interval '40 days' WHERE id = $1", [proj!.id]);
    const schema = await meta.load();
    assert.equal(await purgeExpired(db.pool, schema, 0), 0, "0 is off");
    assert.equal(await purgeExpired(db.pool, schema, 30), 1);
    assert.equal(await exists("e_shot", old!.id), false);
    assert.equal(await exists("e_shot", fresh!.id), true);
    assert.equal(await exists("e_project", proj!.id), true, "a project that still holds a live shot is skipped");
    assert.equal(await exists("e_shot", kept!.id), true);
    const ev = (await db.pool.query("SELECT actor_id FROM events WHERE entity_type = 'shot' AND entity_id = $1 AND op = 'purge'", [old!.id])).rows[0];
    assert.equal(ev.actor_id, null, "purged by the system");
    // One entry that cannot go (too much went with it) does not stop the others in its batch.
    const [big, small] = await batch([
      { op: "create", type: "shot", fields: { project: P(1), code: "BIG" } },
      { op: "create", type: "shot", fields: { project: P(1), code: "SMALL" } },
    ]);
    const [stuck] = await batch([{ op: "create", type: "project", fields: { name: "Stuck" } }]);
    await batch([{ op: "create", type: "shot", fields: { project: P(stuck!.id), code: "STUCK" } }]);
    await trash("shot", [big!.id, small!.id]);
    await db.pool.query("UPDATE e_shot SET deleted_at = now() - interval '40 days' WHERE id = ANY($1::bigint[])", [[big!.id, small!.id]]);
    // Stands in for any refusal of one entry: a project that went along with BIG still holds a live shot.
    await db.pool.query("UPDATE e_project SET deleted_at = now(), deleted_via = $1 WHERE id = $2", [`shot:${big!.id}`, stuck!.id]);
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => void warned.push(m);
    try {
      assert.equal(await purgeExpired(db.pool, await meta.load(), 30), 1);
    } finally {
      console.warn = warn;
    }
    assert.equal(await exists("e_shot", big!.id), true);
    assert.match(warned.join("\n"), new RegExp(`kept shot ${big!.id}: project ${stuck!.id} still holds`));
    assert.equal(await exists("e_shot", small!.id), false);
  });

  test("the retention setting is checked", async () => {
    assert.equal((await call("admin", "PATCH", "/api/settings", { "trash.retentionDays": -1 })).status, 400);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "trash.retentionDays": 30 })).status, 200);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "trash.retentionDays": null })).status, 200);
  });
});
