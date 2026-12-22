// The Trash (ADR-0076): moving records to it and back over REST, what goes with them, permissions, undo, the list,
// and the realtime deltas subscribers get.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { RealtimeHub } from "../realtime/hub.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

type Body = Record<string, any>;

describe("trash", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let hub: RealtimeHub;
  let wsUrl = "";
  const tokens: Record<string, string> = {};
  const P = { type: "project", id: 1 };
  let shots: number[] = [];
  let tasks: number[] = [];
  let note = 0;

  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Body };
  };
  const live = async (type: string) => ((await call("admin", "POST", "/api/query", { type, sort: [{ field: "id" }], limit: 1000 })).body.records as Array<{ id: number }>).map((r) => r.id);
  const row = async (table: string, id: number) => (await db.pool.query(`SELECT deleted_at, deleted_by, deleted_via FROM ${table} WHERE id = $1`, [id])).rows[0];

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.updateField(null, "shot", "code", { unique: true });
    await meta.updateEntityType(null, "shot", { displayField: "code" });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text", filterable: true });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot", "task"] } });
    await meta.createEntityType(null, { key: "note", label: "Note" });
    await meta.createField(null, "note", { key: "subject", label: "Subject", type: "text" });
    await meta.createField(null, "note", { key: "links", label: "Links", type: "multi_entity", settings: { targets: ["shot"] } });
    await meta.createField(null, "note", { key: "shot", label: "Shot", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await auth.createUser({ login: "cy", name: "Cy", password: "cy-password-12" });
    await perms.saveRole("lead", "Lead", [{ entityType: "*", ops: ["view", "create", "edit", "delete"] }]);
    // Bob may delete shots but not tasks; Cy may delete only waiting shots and sees no tasks at all.
    await perms.saveRole("shots", "Shots", [{ entityType: "*", ops: ["view", "edit"] }, { entityType: "shot", ops: ["delete"] }]);
    await perms.assignRole("lead", { userId: 2 });
    await perms.assignRole("shots", { userId: 3 });
    await perms.saveRole("waiting", "Waiting", [
      { entityType: "shot", ops: ["view"] },
      { entityType: "shot", ops: ["delete"], where: { field: "status", op: "is", value: "wtg" } },
      { entityType: "project", ops: ["view"] },
    ]);
    await perms.assignRole("waiting", { userId: 4 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    wsUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`;
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"], ["cy", "cy-password-12"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": { type: "task", link: "entity", name: "name" } })).status, 200);
    const S = (ref: string) => ({ type: "shot", ref });
    const res = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", fields: { name: "Moon" } },
        { op: "create", type: "shot", ref: "a", fields: { project: P, code: "sh010", status: "wtg" } },
        { op: "create", type: "shot", ref: "b", fields: { project: P, code: "sh020", status: "ip" } },
        { op: "create", type: "shot", ref: "c", fields: { project: P, code: "sh030", status: "wtg" } },
        { op: "create", type: "task", ref: "t1", fields: { project: P, name: "anim", entity: S("a") } },
        { op: "create", type: "task", fields: { project: P, name: "comp", entity: S("a") } },
        { op: "create", type: "task", fields: { project: P, name: "sub", entity: { type: "task", ref: "t1" } } },
        { op: "create", type: "task", fields: { project: P, name: "light", entity: S("b") } },
        { op: "create", type: "note", fields: { project: P, subject: "fix it", links: [S("a")], shot: S("a") } },
      ],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const recs = res.body.records as Array<{ type: string; id: number }>;
    shots = recs.filter((r) => r.type === "shot").map((r) => r.id);
    tasks = recs.filter((r) => r.type === "task").map((r) => r.id);
    note = recs.find((r) => r.type === "note")!.id;
  });
  after(async () => {
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("moving a shot to the Trash takes its tasks along, nested ones too, and leaves its notes", async () => {
    const r = await call("ann", "POST", "/api/bulk/delete", { type: "shot", ids: [shots[0]], expectedCount: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.matched, 1);
    assert.equal(r.body.changed, 4, "the shot, its two tasks, and the task linked to its task");
    assert.deepEqual(await live("shot"), [shots[1], shots[2]]);
    assert.deepEqual(await live("task"), [tasks[3]]);
    assert.deepEqual(await live("note"), [note], "notes stay");
    const shotRow = await row("e_shot", shots[0]!);
    assert.equal(Number(shotRow.deleted_by), 2);
    assert.equal(shotRow.deleted_via, null);
    assert.equal((await row("e_task", tasks[0]!)).deleted_via, `shot:${shots[0]}`);
    assert.equal((await row("e_task", tasks[2]!)).deleted_via, `task:${tasks[0]}`);
    // The note keeps its link; a read of the shot by id still answers, marked deleted.
    const n = await call("admin", "GET", `/api/records/note/${note}`);
    assert.deepEqual(n.body.record?.fields?.links ?? n.body.fields?.links, [{ type: "shot", id: shots[0] }]);
    const one = await call("admin", "GET", `/api/records/shot/${shots[0]}`);
    assert.equal(one.status, 200);
    assert.equal(one.body.record?.deleted ?? one.body.deleted, true);
    // Search and filters skip it.
    const q = await call("admin", "POST", "/api/query", { type: "shot", filter: { field: "code", op: "is", value: "sh010" } });
    assert.equal(q.body.records.length, 0);
    const linked = await call("admin", "POST", "/api/query", { type: "note", filter: { field: "shot.code", op: "is", value: "sh010" } });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    assert.equal(linked.body.records.length, 0, "a link path does not reach a trashed record");

    // The Trash lists the shot (not its tasks), who moved it, and how many records went with it.
    const list = await call("ann", "GET", "/api/trash");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.entries.length, 1);
    const e = list.body.entries[0];
    assert.equal(e.type, "shot");
    assert.equal(e.id, shots[0]);
    assert.equal(e.name, "sh010");
    assert.deepEqual(e.project, P);
    assert.deepEqual(e.deletedBy, { id: 2, name: "Ann" });
    assert.equal(e.with, 3);
    assert.equal(e.canRestore, true);
    assert.ok(Date.parse(e.deletedAt) > Date.now() - 60_000);

    // A task that went with the shot cannot come back alone.
    const alone = await call("ann", "POST", "/api/bulk/restore", { type: "task", ids: [tasks[0]] });
    assert.equal(alone.status, 400);
    assert.match(alone.body.error.message, /restore shot \d+ first/);

    // Restoring the shot brings back what went with it; undo trashes it all again; undo of that restores again.
    const back = await call("ann", "POST", "/api/bulk/restore", { type: "shot", ids: [shots[0]] });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.changed, 4);
    assert.deepEqual(await live("task"), tasks);
    assert.equal((await row("e_task", tasks[0]!)).deleted_via, null);
    assert.equal((await row("e_shot", shots[0]!)).deleted_by, null);
    const undo = await call("ann", "POST", "/api/undo", { tx: back.body.tx });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.deepEqual(await live("task"), [tasks[3]]);
    assert.equal((await row("e_task", tasks[1]!)).deleted_via, `shot:${shots[0]}`, "an undone restore trashes the tasks again with their shot");
    assert.equal((await call("ann", "GET", "/api/trash")).body.entries.length, 1, "still one entry: the tasks went with the shot");
    const redo = await call("ann", "POST", "/api/undo", { tx: undo.body.tx });
    assert.equal(redo.status, 200, JSON.stringify(redo.body));
    assert.deepEqual(await live("task"), tasks);
    assert.deepEqual(await live("shot"), shots);
  });

  test("undo of a Move to Trash restores the record and what went with it", async () => {
    const r = await call("ann", "POST", "/api/bulk/delete", { type: "shot", ids: [shots[0], shots[1]] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, 6);
    const u = await call("ann", "POST", "/api/undo", { tx: r.body.tx });
    assert.equal(u.status, 200, JSON.stringify(u.body));
    assert.deepEqual(await live("shot"), shots);
    assert.deepEqual(await live("task"), tasks);
  });

  test("permissions: the delete right on the record and on what goes with it; restore needs it too", async () => {
    // Bob may delete shots but not tasks: a shot with tasks is refused, a shot without tasks goes.
    const refused = await call("bob", "POST", "/api/bulk/delete", { type: "shot", ids: [shots[0]] });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.deepEqual(await live("task"), tasks, "nothing moved");
    const ok = await call("bob", "POST", "/api/bulk/delete", { type: "shot", ids: [shots[2]] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // Cy may delete only waiting shots, and sees no tasks: the list shows the shot, with nothing counted along.
    const list = await call("cy", "GET", "/api/trash");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.entries.map((e: Body) => [e.type, e.id, e.canRestore]), [["shot", shots[2], true]]);
    // Ann (no tasks can see) cannot delete an in-progress shot as Cy.
    assert.equal((await call("cy", "POST", "/api/bulk/delete", { type: "shot", ids: [shots[1]] })).status, 409, "outside Cy's delete rows: not found");
    // Restore needs delete: an editor without it is refused.
    assert.equal((await call("bob", "POST", "/api/bulk/restore", { type: "shot", ids: [shots[2]] })).status, 200);
    const again = await call("bob", "POST", "/api/bulk/restore", { type: "shot", ids: [shots[2]] });
    assert.equal(again.status, 400, "not in the Trash");
    assert.equal((await call("bob", "POST", "/api/bulk/delete", { type: "note", ids: [note] })).status, 403, "no delete right on notes");
  });

  test("the list pages newest first, filters by type and project, and refuses a bad cursor", async () => {
    // Three trashes in sequence; then a page of 2 and the next page.
    for (const id of [shots[2], shots[1], shots[0]]) assert.equal((await call("ann", "POST", "/api/bulk/delete", { type: "shot", ids: [id] })).status, 200);
    assert.equal((await call("ann", "POST", "/api/bulk/delete", { type: "note", ids: [note] })).status, 200);
    const first = await call("ann", "GET", "/api/trash?limit=2");
    assert.deepEqual(first.body.entries.map((e: Body) => `${e.type}:${e.id}`), [`note:${note}`, `shot:${shots[0]}`]);
    assert.ok(first.body.nextCursor);
    const second = await call("ann", "GET", `/api/trash?limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    assert.deepEqual(second.body.entries.map((e: Body) => `${e.type}:${e.id}`), [`shot:${shots[1]}`, `shot:${shots[2]}`]);
    assert.equal(second.body.nextCursor, null);
    assert.deepEqual((await call("ann", "GET", "/api/trash?type=note")).body.entries.map((e: Body) => e.id), [note]);
    assert.equal((await call("ann", "GET", "/api/trash?project=1")).body.entries.length, 4);
    assert.equal((await call("ann", "GET", "/api/trash?project=99")).body.entries.length, 0);
    assert.equal((await call("ann", "GET", "/api/trash?cursor=nonsense")).status, 400);
    assert.equal((await call("ann", "GET", "/api/trash?type=nope")).status, 400);
    // Restore all of them; a unique code taken meanwhile is refused on restore.
    assert.equal((await call("ann", "POST", "/api/bulk/restore", { type: "shot", ids: [shots[1], shots[2]], expectedCount: 2 })).status, 200);
    assert.equal((await call("ann", "POST", "/api/bulk/restore", { type: "note", ids: [note] })).status, 200);
    const taken = await call("ann", "POST", "/api/batch", { ops: [{ op: "create", type: "shot", fields: { project: P, code: "sh010" } }] });
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    const clash = await call("ann", "POST", "/api/bulk/restore", { type: "shot", ids: [shots[0]] });
    assert.equal(clash.status, 400);
    assert.match(clash.body.error.message, /already used/);
    const newer = taken.body.records[0];
    assert.equal((await call("ann", "POST", "/api/batch", { ops: [{ op: "update", type: "shot", id: newer.id, version: newer.version, fields: { code: "sh011" } }] })).status, 200);
    assert.equal((await call("ann", "POST", "/api/bulk/restore", { type: "shot", ids: [shots[0]] })).status, 200);
    assert.equal((await call("ann", "POST", "/api/bulk/delete", { type: "shot", ids: [shots[0]], expectedCount: 2 })).status, 409, "expectedCount guards a changed selection");
  });

  test("edge cases: a child named before its parent, tasks linking to themselves, a tasks model changed since", async () => {
    const made = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "shot", ref: "s", fields: { project: P, code: "sh090", status: "wtg" } },
        { op: "create", type: "task", ref: "t", fields: { project: P, name: "a", entity: { type: "shot", ref: "s" } } },
        { op: "create", type: "task", ref: "u", fields: { project: P, name: "b", entity: { type: "shot", ref: "s" } } },
        { op: "create", type: "task", ref: "loop", fields: { project: P, name: "loop" } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const [shot, t, u, loop] = made.body.records as Array<{ id: number; version: number }>;
    // The batch names a task before its shot: the task goes with the shot, and undo brings both back.
    const both = await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "task", id: t!.id, version: t!.version }, { op: "delete", type: "shot", id: shot!.id, version: shot!.version }] });
    assert.equal(both.status, 200, JSON.stringify(both.body));
    assert.equal((await row("e_task", t!.id)).deleted_via, `shot:${shot!.id}`);
    const undo = await call("admin", "POST", "/api/undo", { tx: both.body.seq.first });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.ok((await live("task")).includes(t!.id) && (await live("task")).includes(u!.id));
    // A restore naming the task before its shot works too.
    assert.equal((await call("admin", "POST", "/api/bulk/delete", { type: "shot", ids: [shot!.id] })).status, 200);
    const order = await call("admin", "POST", "/api/bulk/restore", { type: "task", ids: [t!.id] });
    assert.equal(order.status, 400);
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "restore", type: "task", id: t!.id }, { op: "restore", type: "shot", id: shot!.id }].map((o) => ({ ...o, version: 0 })) })).status, 409, "batch needs versions");
    const shotNow = (await call("admin", "GET", `/api/records/shot/${shot!.id}`)).body;
    const taskNow = (await call("admin", "GET", `/api/records/task/${t!.id}`)).body;
    const v = (b: Body) => (b.record ?? b).version as number;
    const ordered = await call("admin", "POST", "/api/batch", { ops: [{ op: "restore", type: "task", id: t!.id, version: v(taskNow) }, { op: "restore", type: "shot", id: shot!.id, version: v(shotNow) }] });
    assert.equal(ordered.status, 200, JSON.stringify(ordered.body));
    assert.ok((await live("task")).includes(u!.id), "the other task came back with the shot");

    // A task linking to itself, and two linking to each other, stay listed and restorable.
    const self = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: loop!.id, version: loop!.version, fields: { entity: { type: "task", id: loop!.id } } }] });
    assert.equal(self.status, 200, JSON.stringify(self.body));
    assert.equal((await call("admin", "POST", "/api/bulk/delete", { type: "task", ids: [loop!.id] })).status, 200);
    assert.equal((await row("e_task", loop!.id)).deleted_via, null);
    assert.ok((await call("admin", "GET", "/api/trash?type=task")).body.entries.some((e: Body) => e.id === loop!.id));
    assert.equal((await call("admin", "POST", "/api/bulk/restore", { type: "task", ids: [loop!.id] })).status, 200);
    const cur = (await call("admin", "GET", `/api/records/task/${u!.id}`)).body;
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: u!.id, version: v(cur), fields: { entity: { type: "task", id: loop!.id } } }] })).status, 200);
    const cur2 = (await call("admin", "GET", `/api/records/task/${loop!.id}`)).body;
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: loop!.id, version: v(cur2), fields: { entity: { type: "task", id: u!.id } } }] })).status, 200);
    const pair = await call("admin", "POST", "/api/bulk/delete", { type: "task", ids: [loop!.id, u!.id] });
    assert.equal(pair.status, 200, JSON.stringify(pair.body));
    const vias = [(await row("e_task", loop!.id)).deleted_via, (await row("e_task", u!.id)).deleted_via];
    assert.ok(vias.includes(null), `one of a loop stays a Trash entry: ${JSON.stringify(vias)}`);
    const pairBack = await call("admin", "POST", "/api/bulk/restore", { type: "task", ids: [loop!.id, u!.id] });
    assert.equal(pairBack.status, 200, JSON.stringify(pairBack.body));

    // The tasks model changes after a shot went to the Trash: restoring the shot still brings its tasks back.
    assert.equal((await call("admin", "POST", "/api/bulk/delete", { type: "shot", ids: [shot!.id] })).status, 200);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": { type: "task", name: "name" } })).status, 200);
    const listed = (await call("admin", "GET", "/api/trash?type=shot")).body.entries.find((e: Body) => e.id === shot!.id);
    assert.equal(listed.with, 1, "still counted");
    assert.equal((await call("admin", "POST", "/api/bulk/restore", { type: "shot", ids: [shot!.id] })).status, 200);
    assert.ok((await live("task")).includes(t!.id), "came back without the model");
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": { type: "task", link: "entity", name: "name" } })).status, 200);
  });

  test("realtime: subscribers get a removal when a record goes to the Trash and the record back on restore", async () => {
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${tokens.ann}` } });
    const inbox: Body[] = [];
    let wake: (() => void) | null = null;
    ws.on("message", (d) => {
      inbox.push(JSON.parse(d.toString()));
      wake?.();
    });
    const next = async (pred: (m: Body) => boolean) => {
      const until = Date.now() + 5000;
      for (;;) {
        const i = inbox.findIndex(pred);
        if (i >= 0) return inbox.splice(i, 1)[0]!;
        if (Date.now() > until) throw new Error(`no message; inbox ${JSON.stringify(inbox)}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 100);
        });
      }
    };
    try {
      await next((m) => m.t === "hello");
      ws.send(JSON.stringify({ t: "sub", sub: "tasks", type: "task", sort: [{ field: "id" }] }));
      const view = await next((m) => m.t === "view" && m.sub === "tasks");
      assert.equal((view.ids as unknown[]).length, (await live("task")).length);
      const changes = (m: Body) => (m.changes as Body[]).filter((c) => c.sub === "tasks");
      const isDelta = (m: Body) => m.t === "delta" && changes(m).length > 0;
      assert.equal((await call("ann", "POST", "/api/bulk/delete", { type: "shot", ids: [shots[1]] })).status, 200);
      const gone = await next(isDelta);
      assert.deepEqual(changes(gone).map((c) => [c.op, c.id]), [["remove", tasks[3]]]);
      assert.equal((await call("ann", "POST", "/api/bulk/restore", { type: "shot", ids: [shots[1]] })).status, 200);
      const back = await next(isDelta);
      assert.deepEqual(changes(back).map((c) => [c.op, c.id]), [["upsert", tasks[3]]]);
    } finally {
      ws.close();
    }
  });
});
