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
import { Notifier } from "./notifier.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("notifications", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let notifier: Notifier;
  let hub: RealtimeHub;
  let auth: AuthService;
  let perms: PermissionService;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const versions: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, any>) : {} };
  };
  const write = async (who: string, ops: unknown[]) => {
    const r = await call(who, "POST", "/api/batch", { ops });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    for (const rec of r.body.records) versions[`${rec.type}:${rec.id}`] = rec.version;
    return r.body.records as Array<{ id: number }>;
  };
  const updateTask = (who: string, id: number, fields: Record<string, unknown>) =>
    write(who, [{ op: "update", type: "task", id, version: versions[`task:${id}`], fields }]);
  /** Runs the notifier, then returns the reader's unread notifications as "reason:display" (newest first). */
  const inbox = async (who: string) => {
    await notifier.runOnce();
    const r = await call(who, "GET", "/api/notifications?unread=true");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.notifications.map((n: { reasons: string[]; display: string }) => `${n.reasons.join("+")}:${n.display}`);
  };
  const readAll = async (who: string) => assert.equal((await call(who, "POST", "/api/notifications/read", { all: true })).body.unread, 0);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    const seeded = await write("admin", [
      { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
      { op: "create", type: "person", ref: "ann", fields: { name: "Ann" } },
      { op: "create", type: "person", ref: "bob", fields: { name: "Bob" } },
      { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "anim" } },
      { op: "create", type: "task", fields: { project: { type: "project", ref: "p" }, name: "secret" } },
    ]);
    ["p", "annP", "bobP", "anim", "secret"].forEach((k, i) => (ids[k] = seeded[i]!.id));
    ids.ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1", person: { type: "person", id: ids.annP! } })).id;
    ids.bob = (await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1", person: { type: "person", id: ids.bobP! } })).id;
    // Ann edits everything; Bob works on tasks except the one named "secret", which he cannot see.
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.saveRole("no_secret", "No secret", [
      { entityType: "project", ops: ["view"] },
      { entityType: "person", ops: ["view"] },
      { entityType: "note", ops: ["view", "create"] },
      { entityType: "shot", ops: ["view", "create", "edit"] },
      { entityType: "task", ops: ["view", "edit"], where: { field: "name", op: "is_not", value: "secret" } },
    ]);
    await perms.assignRole("editor", { userId: ids.ann });
    await perms.assignRole("no_secret", { userId: ids.bob });
    for (const [who, pw] of [["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    await app.listen({ host: "127.0.0.1", port: 0 });
    hub = new RealtimeHub({ pool: db.pool, databaseUrl: db.url, schemas: new SchemaCache(db.pool, meta), auth, perms });
    await hub.start(app.server);
    notifier = new Notifier({ pool: db.pool, schemas: new SchemaCache(db.pool, meta), perms });
  });
  after(async () => {
    await notifier.stop();
    await hub.stop();
    await app.close();
    await db.drop();
  });

  test("admins manage rules; they are checked against the schema", async () => {
    const rules = JSON.parse(await readFile(new URL("notification-rules.json", templates), "utf8")).rules as Record<string, object>;
    for (const [key, rule] of Object.entries(rules)) assert.equal((await call("admin", "PUT", `/api/notification-rules/${key}`, rule)).status, 200, key);
    assert.equal((await call("ann", "PUT", "/api/notification-rules/x", rules.task_assigned)).status, 403);
    for (const bad of [
      { label: "x", kind: "link_added", entityType: "task", field: "name" },
      { label: "x", kind: "mention", entityType: "task", field: "assignees" },
      { label: "x", kind: "watch_field", entityType: "task", field: "status" },
      { label: "x", kind: "watch_field", entityType: "task", field: "status", notify: ["name"] },
      { label: "x", kind: "link_added", entityType: "nope", field: "x" },
    ])
      assert.equal((await call("admin", "PUT", "/api/notification-rules/bad", bad)).status, 400, JSON.stringify(bad));
    const listed = await call("ann", "GET", "/api/notification-rules");
    assert.deepEqual([listed.body.rules.length, listed.body.muted], [7, []]);
  });

  test("assignment, status changes, notes and mentions reach the right people, never the actor", async () => {
    await updateTask("admin", ids.anim!, { assignees: [{ type: "person", id: ids.annP }] });
    assert.deepEqual(await inbox("ann"), ["task_assigned:anim"]);
    assert.deepEqual(await inbox("bob"), []);

    // Bob is added; Ann already was: only Bob is told about the assignment.
    await updateTask("ann", ids.anim!, { assignees: [{ type: "person", id: ids.annP }, { type: "person", id: ids.bobP }] });
    assert.deepEqual(await inbox("bob"), ["task_assigned:anim"]);
    assert.deepEqual(await inbox("ann"), ["task_assigned:anim"], "Ann's own change adds nothing");

    // Status: every assignee except the one who changed it.
    await updateTask("bob", ids.anim!, { status: "ip" });
    assert.deepEqual(await inbox("ann"), ["task_status:anim", "task_assigned:anim"]);
    assert.deepEqual(await inbox("bob"), ["task_assigned:anim"]);
    await readAll("ann");
    await readAll("bob");

    // A note to Ann that mentions Bob (twice, with punctuation) and an unknown login.
    await write("admin", [
      { op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, subject: "hi", body: "Look @bob. And @BOB, also @nobody", to: [{ type: "person", id: ids.annP }] } },
    ]);
    assert.deepEqual(await inbox("ann"), ["note_to:hi"]);
    assert.deepEqual(await inbox("bob"), ["note_mention:hi"]);
    await readAll("ann");
    await readAll("bob");

    // Cc (ADR-0036): people copied are told like addressees; someone both addressed and copied gets one notification.
    await write("admin", [
      { op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, subject: "cc", body: "fyi", to: [{ type: "person", id: ids.annP }], cc: [{ type: "person", id: ids.annP }, { type: "person", id: ids.bobP }] } },
    ]);
    assert.deepEqual(await inbox("bob"), ["note_cc:cc"]);
    const [both] = await inbox("ann");
    assert.ok(both === "note_to+note_cc:cc" || both === "note_cc+note_to:cc", both);
    await readAll("ann");
    await readAll("bob");
  });

  test("the Inbox filters by the kind of reason (ADR-0062)", async () => {
    const list = async (reason: string) => {
      const r = await call("bob", "GET", `/api/notifications?reason=${reason}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.notifications.map((n: { reasons: string[]; display: string }) => `${n.reasons.join("+")}:${n.display}`);
    };
    assert.deepEqual(await list("mention"), ["note_mention:hi"]);
    assert.deepEqual(await list("direct"), ["note_cc:cc", "task_assigned:anim"]);
    assert.deepEqual(await list("following"), []);
    assert.equal((await call("bob", "GET", "/api/notifications")).body.notifications.length, 3, "all of them without a reason");
    assert.equal((await call("bob", "GET", "/api/notifications?reason=nope")).status, 400);
    assert.equal((await call("bob", "GET", "/api/notifications?reason=")).body.notifications.length, 3, "empty means all");
    // A notification keeps the filter it was written under: deleting its rule does not move it.
    const ccRule = (await call("admin", "GET", "/api/notification-rules")).body.rules.find((r: { key: string }) => r.key === "note_cc");
    assert.equal((await call("admin", "DELETE", "/api/notification-rules/note_cc")).status, 204);
    try {
      assert.deepEqual(await list("direct"), ["note_cc:cc", "task_assigned:anim"]);
    } finally {
      const { key: _k, ...rule } = ccRule;
      assert.equal((await call("admin", "PUT", "/api/notification-rules/note_cc", rule)).status, 200);
    }
    // Migration 0025 fills the categories of notifications written before it the way the notifier writes them now.
    const live = (await db.pool.query("SELECT id, categories FROM notifications ORDER BY id")).rows;
    assert.ok(live.length > 0);
    const sql = await readFile(new URL("../../migrations/0025_notification_categories.sql", import.meta.url), "utf8");
    const update = sql.slice(sql.indexOf("UPDATE notifications"), sql.indexOf(");", sql.indexOf("UPDATE notifications")) + 2);
    await db.pool.query("UPDATE notifications SET categories = '{}'");
    await db.pool.query(update);
    assert.deepEqual((await db.pool.query("SELECT id, categories FROM notifications ORDER BY id")).rows, live);
    // "follow" names followed records; no rule may take it.
    assert.equal((await call("admin", "PUT", "/api/notification-rules/follow", { label: "x", kind: "mention", entityType: "note", field: "body" })).status, 400);
    // Ann watched her task's status (a watch_field rule): that is "following".
    const ann = await call("ann", "GET", "/api/notifications?reason=following");
    assert.deepEqual(ann.body.notifications.map((n: { reasons: string[] }) => n.reasons), [["task_status"]]);
  });

  test("people are told only about records and fields they can see", async () => {
    await updateTask("admin", ids.secret!, { assignees: [{ type: "person", id: ids.bobP }, { type: "person", id: ids.annP }] });
    assert.deepEqual(await inbox("bob"), [], "Bob cannot see the secret task");
    assert.deepEqual(await inbox("ann"), ["task_assigned:secret"]);
    await readAll("ann");
  });

  test("follows, mutes, read state, and the unread count over the socket", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`, { headers: { authorization: `Bearer ${tokens.ann}` } });
    const messages: Array<{ t: string; unread?: number }> = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    const waitFor = async (pred: (m: { t: string; unread?: number }) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const m = messages.find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`no matching message: ${JSON.stringify(messages)}`);
    };
    try {
      assert.equal((await waitFor((m) => m.t === "hello")).unread, 0);
      const shot = (await write("bob", [{ op: "create", type: "shot", fields: { project: { type: "project", id: ids.p }, code: "sh010" } }]))[0]!.id;
      assert.equal((await call("ann", "PUT", `/api/follows/shot/${shot}`)).status, 204);
      assert.equal((await call("bob", "PUT", `/api/follows/task/${ids.secret}`)).status, 404, "cannot follow what one cannot see");
      assert.deepEqual((await call("ann", "GET", "/api/follows")).body.follows.map((f: { display: string }) => f.display), ["sh010"]);
      await write("bob", [{ op: "update", type: "shot", id: shot, version: versions[`shot:${shot}`], fields: { description: "wide" } }]);
      assert.deepEqual(await inbox("ann"), ["follow:sh010"], "changes after the follow only, though the notifier ran late");
      assert.equal((await waitFor((m) => m.t === "notifications" && m.unread === 1)).unread, 1);
      const list = (await call("ann", "GET", "/api/notifications")).body;
      assert.deepEqual(list.notifications[0].changes, { description: [null, "wide"] });
      assert.equal(list.notifications[0].actor.login, "bob");
      assert.equal((await call("ann", "POST", "/api/notifications/read", { ids: [list.notifications[0].id] })).body.unread, 0);
      await waitFor((m) => m.t === "notifications" && m.unread === 0);

      // Muting "follow" and the status rule silences them; unfollowing works too.
      assert.equal((await call("ann", "PUT", "/api/me/notification-mutes", { muted: ["nope"] })).status, 400);
      assert.deepEqual((await call("ann", "PUT", "/api/me/notification-mutes", { muted: ["follow", "task_status"] })).body.muted, ["follow", "task_status"]);
      await write("bob", [{ op: "update", type: "shot", id: shot, version: versions[`shot:${shot}`], fields: { description: "close" } }]);
      await updateTask("bob", ids.anim!, { status: "fin" });
      assert.deepEqual(await inbox("ann"), []);
      assert.equal((await call("ann", "DELETE", `/api/follows/shot/${shot}`)).status, 204);
      assert.equal((await call("ann", "DELETE", `/api/follows/shot/${shot}`)).status, 404);
    } finally {
      ws.close();
    }
  });

  test("a value filter, a deleted rule, and history before the notifier started", async () => {
    await call("ann", "PUT", "/api/me/notification-mutes", { muted: [] });
    await call("admin", "PUT", "/api/notification-rules/task_status", { label: "Ready for review", kind: "watch_field", entityType: "task", field: "status", notify: ["assignees"], values: ["rev"] });
    await updateTask("bob", ids.anim!, { status: "ip" });
    assert.deepEqual(await inbox("ann"), []);
    await updateTask("bob", ids.anim!, { status: "rev" });
    assert.deepEqual(await inbox("ann"), ["task_status:anim"]);
    assert.equal((await call("admin", "DELETE", "/api/notification-rules/task_status")).status, 204);
    await updateTask("bob", ids.anim!, { status: "ip" });
    assert.deepEqual(await inbox("ann"), ["task_status:anim"], "nothing new");
    const journal = await db.pool.query("SELECT count(*)::int AS n FROM events WHERE entity_type = '_notification_rule'");
    assert.equal(journal.rows[0].n, 11, "7 created, 1 changed, 1 deleted, and note_cc deleted and saved again by the Inbox test");
  });

  test("each reader gets the names in their own language, only of fields they see (ADR-0122)", async () => {
    // Ann reads Russian (her account's choice, whatever her browser says); Bob reads English and cannot see shot
    // descriptions.
    await auth.setLanguage(ids.ann!, "ru");
    await perms.saveRole("no_secret", "No secret", [
      { entityType: "project", ops: ["view"] },
      { entityType: "person", ops: ["view"] },
      { entityType: "note", ops: ["view", "create"] },
      { entityType: "shot", ops: ["view", "create", "edit"], fields: { view: ["code", "status"] } },
      { entityType: "task", ops: ["view", "edit"], where: { field: "name", op: "is_not", value: "secret" } },
    ]);
    const shot = (await write("admin", [{ op: "create", type: "shot", fields: { project: { type: "project", id: ids.p }, code: "sh020" } }]))[0]!.id;
    for (const who of ["ann", "bob"]) assert.equal((await call(who, "PUT", `/api/follows/shot/${shot}`)).status, 204);
    await write("admin", [{ op: "update", type: "shot", id: shot, version: versions[`shot:${shot}`], fields: { code: "sh020a", description: "Secret notes" } }]);
    await notifier.runOnce();
    const latest = async (who: string, headers: Record<string, string> = {}) => {
      const res = await app.inject({ method: "GET", url: "/api/notifications?limit=1", headers: { authorization: `Bearer ${tokens[who]}`, ...headers } });
      const n = res.json().notifications[0];
      return { typeLabel: n.typeLabel, fields: n.fields, changes: Object.keys(n.changes).sort() };
    };
    assert.deepEqual(await latest("ann", { "accept-language": "en" }), {
      typeLabel: "Шот",
      fields: [
        { key: "code", label: "Код" },
        { key: "description", label: "Описание" },
      ],
      changes: ["code", "description"],
    });
    assert.deepEqual(await latest("bob"), { typeLabel: "Shot", fields: [{ key: "code", label: "Code" }], changes: ["code"] }, "no hidden field, by key or by name");
    // Read time: Ann switching back to English reads the same notification in English.
    await auth.setLanguage(ids.ann!, null);
    assert.deepEqual((await latest("ann")).typeLabel, "Shot");
    assert.deepEqual((await latest("ann", { "accept-language": "ru-RU,ru;q=0.9" })).typeLabel, "Шот");
  });
});
