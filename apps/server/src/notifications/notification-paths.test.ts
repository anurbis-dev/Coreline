// Notification recipients over link paths, and groups as recipients (ADR-0109).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { migrate, MIGRATIONS_DIR } from "../db/migrate.ts";
import { Notifier } from "./notifier.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("notification paths and groups (ADR-0109)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let notifier: Notifier;
  let perms: PermissionService;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const versions: Record<string, number> = {};
  const person = (k: string) => ({ type: "person", id: ids[`${k}P`]! });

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
  const rule = async (key: string, body: unknown, status = 200) => {
    const r = await call("admin", "PUT", `/api/notification-rules/${key}`, body);
    assert.equal(r.status, status, JSON.stringify(r.body));
    return r.body;
  };
  /** Runs the notifier, then returns the reader's unread notifications as "reason+reason:display", and reads them. */
  const inbox = async (who: string) => {
    await notifier.runOnce();
    const r = await call(who, "GET", "/api/notifications?unread=true");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await call(who, "POST", "/api/notifications/read", { all: true });
    return r.body.notifications.map((n: { reasons: string[]; display: string }) => `${n.reasons.join("+")}:${n.display}`);
  };
  const inboxes = async () => {
    const out: Record<string, string[]> = {};
    for (const who of ["ann", "bob", "cid", "dee", "eve"]) out[who] = await inbox(who);
    return out;
  };
  const note = (who: string, subject: string, about: { type: string; id: number }, extra: Record<string, unknown> = {}) =>
    write(who, [{ op: "create", type: "note", fields: { project: { type: "project", id: ids.p }, subject, body: "x", about, ...extra } }]);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    const people = ["ann", "bob", "cid", "dee", "eve"];
    const seeded = await write("admin", [
      { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
      ...people.map((p) => ({ op: "create", type: "person", fields: { name: p } })),
      { op: "create", type: "shot", ref: "s1", fields: { project: { type: "project", ref: "p" }, code: "sh010" } },
      { op: "create", type: "shot", ref: "s2", fields: { project: { type: "project", ref: "p" }, code: "sh020" } },
    ]);
    ids.p = seeded[0]!.id;
    people.forEach((p, i) => (ids[`${p}P`] = seeded[i + 1]!.id));
    ids.s1 = seeded[6]!.id;
    ids.s2 = seeded[7]!.id;
    for (const p of people) {
      ids[p] = (await auth.createUser({ login: p, name: p, password: `${p}-password-1`, person: { type: "person", id: ids[`${p}P`]! } })).id;
    }
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    // Dee cannot see notes at all; Eve sees notes but not what they are about.
    const notNotes = ["project", "person", "shot", "task", "version"].map((entityType) => ({ entityType, ops: ["view", "create", "edit"] }));
    await perms.saveRole("no_notes", "No notes", notNotes);
    await perms.saveRole("no_about", "No about", [...notNotes, { entityType: "note", ops: ["view"], fields: { view: ["subject", "body", "to", "project"] } }]);
    for (const p of ["ann", "bob", "cid"]) await perms.assignRole("editor", { userId: ids[p]! });
    await perms.assignRole("no_notes", { userId: ids.dee! });
    await perms.assignRole("no_about", { userId: ids.eve! });
    for (const p of people) tokens[p] = (await auth.login(p, `${p}-password-1`))!.token;
    await perms.createGroup("leads", "Leads");
    await perms.addMember("leads", ids.cid!);
    await perms.addMember("leads", ids.ann!);
    const tasks = await write("admin", [
      { op: "create", type: "task", fields: { project: { type: "project", id: ids.p }, name: "anim", entity: { type: "shot", id: ids.s1 }, assignees: [person("ann"), person("dee"), person("eve")] } },
      { op: "create", type: "task", fields: { project: { type: "project", id: ids.p }, name: "comp", entity: { type: "shot", id: ids.s1 }, assignees: [person("bob")] } },
      { op: "create", type: "task", fields: { project: { type: "project", id: ids.p }, name: "lgt", entity: { type: "shot", id: ids.s2 }, assignees: [person("cid")] } },
    ]);
    ids.anim = tasks[0]!.id;
    ids.comp = tasks[1]!.id;
    ids.lgt = tasks[2]!.id;
    notifier = new Notifier({ pool: db.pool, schemas: new SchemaCache(db.pool, meta), perms });
    await notifier.runOnce();
  });
  after(async () => {
    await notifier.stop();
    await app.close();
    await db.drop();
  });

  test("rules with paths and groups are checked against the schema and journaled", async () => {
    for (const bad of [
      { label: "x", kind: "created", entityType: "note", field: "subject", notify: ["to"] },
      { label: "x", kind: "created", entityType: "note" },
      { label: "x", kind: "created", entityType: "note", notify: ["about.assignees"] },
      { label: "x", kind: "created", entityType: "note", notify: ["about:task.name"] },
      { label: "x", kind: "created", entityType: "note", notifyGroups: ["nope"] },
      { label: "x", kind: "created", entityType: "note", notify: ["to"], values: ["a"] },
      { label: "x", kind: "link_added", entityType: "note", field: "to", notifyGroups: ["leads"] },
      { label: "x", kind: "watch_field", entityType: "task", notify: ["assignees"] },
      { label: "x", kind: "created", entityType: "note", notify: ["about:task..assignees"] },
    ])
      await rule("bad", bad, 400);
    const saved = await rule("note_on_my_task", { label: "A note on my task", kind: "created", entityType: "note", notify: ["about:task.assignees"] });
    assert.deepEqual([saved.field, saved.notify, saved.notifyGroups], [null, ["about:task.assignees"], []]);
    await rule("version_on_my_shot", { label: "A version on my shot", kind: "created", entityType: "version", notify: ["entity:shot.^entity:task.assignees"] });
    await rule("version_review", { label: "Version in review", kind: "watch_field", entityType: "version", field: "status", values: ["rev"], notify: ["artist"], notifyGroups: ["leads"] });
    await rule("note_to", { label: "A note to me", kind: "link_added", entityType: "note", field: "to" });
    const listed = (await call("ann", "GET", "/api/notification-rules")).body.rules.find((r: { key: string }) => r.key === "version_review");
    assert.deepEqual(listed.notifyGroups, ["leads"]);
    const journaled = await db.pool.query("SELECT changes FROM events WHERE entity_type = '_notification_rule' ORDER BY seq");
    assert.equal(journaled.rowCount, 4);
    assert.deepEqual(journaled.rows[2].changes.version_review[1].notifyGroups, ["leads"]);
  });

  test("a note on a task reaches its assignees through the path, never the actor", async () => {
    await note("admin", "n1", { type: "task", id: ids.anim! });
    const got = await inboxes();
    assert.deepEqual(got.ann, ["note_on_my_task:n1"]);
    assert.deepEqual(got.bob, [], "not on Bob's task");
    assert.deepEqual(got.dee, [], "Dee may not read notes");
    assert.deepEqual(got.eve, [], "Eve may not see what the note is about");

    await note("ann", "n2", { type: "task", id: ids.comp! });
    assert.deepEqual(await inbox("bob"), ["note_on_my_task:n2"]);
    await note("ann", "n3", { type: "task", id: ids.anim! });
    assert.deepEqual(await inbox("ann"), [], "her own note");
  });

  test("a version on a shot reaches the assignees of the shot's tasks (a reverse hop)", async () => {
    await write("admin", [{ op: "create", type: "version", fields: { project: { type: "project", id: ids.p }, code: "v1", entity: { type: "shot", id: ids.s1 } } }]);
    const got = await inboxes();
    assert.deepEqual([got.ann, got.bob, got.cid, got.dee], [["version_on_my_shot:v1"], ["version_on_my_shot:v1"], [], ["version_on_my_shot:v1"]]);
    // A trashed task on the path does not count.
    await write("admin", [{ op: "delete", type: "task", id: ids.comp, version: versions[`task:${ids.comp}`] }]);
    await write("admin", [{ op: "create", type: "version", fields: { project: { type: "project", id: ids.p }, code: "v2", entity: { type: "shot", id: ids.s1 } } }]);
    assert.deepEqual(await inbox("bob"), []);
  });

  test("groups expand to their members at send time; one person gets one notification", async () => {
    const [v] = await write("admin", [{ op: "create", type: "version", fields: { project: { type: "project", id: ids.p }, code: "v3", entity: { type: "shot", id: ids.s2 }, artist: person("ann") } }]);
    await inboxes();
    await perms.addMember("leads", ids.bob!);
    await write("eve", [{ op: "update", type: "version", id: v!.id, version: versions[`version:${v!.id}`], fields: { status: "rev" } }]);
    const got = await inboxes();
    assert.deepEqual(got.ann, ["version_review:v3"], "artist and lead: one notification");
    assert.deepEqual(got.bob, ["version_review:v3"], "joined the group after the rule was saved");
    assert.deepEqual(got.cid, ["version_review:v3"]);
    assert.deepEqual(got.eve, [], "the actor");
    // Two rules reaching one person in one event: one notification with both reasons.
    await note("admin", "n4", { type: "task", id: ids.anim! }, { to: [person("ann")] });
    assert.deepEqual(await inbox("ann"), ["note_on_my_task+note_to:n4"]);
  });

  test("mutes still apply, per rule", async () => {
    assert.equal((await call("ann", "PUT", "/api/me/notification-mutes", { muted: ["note_on_my_task"] })).status, 200);
    await note("admin", "n5", { type: "task", id: ids.anim! }, { to: [person("ann")] });
    assert.deepEqual(await inbox("ann"), ["note_to:n5"]);
    await note("admin", "n6", { type: "task", id: ids.anim! });
    assert.deepEqual(await inbox("ann"), []);
    await call("ann", "PUT", "/api/me/notification-mutes", { muted: [] });
  });

  test("the payload is stripped to the fields the reader can see", async () => {
    // Eve is told about a note through a group (no path field to check), and reads it without "about".
    await rule("note_leads", { label: "Notes for leads", kind: "created", entityType: "note", notifyGroups: ["leads"] });
    await perms.addMember("leads", ids.eve!);
    await note("admin", "n7", { type: "task", id: ids.anim! });
    await notifier.runOnce();
    const list = (await call("eve", "GET", "/api/notifications?unread=true")).body.notifications;
    assert.deepEqual(list.map((n: { reasons: string[] }) => n.reasons), [["note_leads"]]);
    assert.equal("about" in list[0].changes, false);
    assert.equal(list[0].changes.subject[1], "n7");
    assert.deepEqual(await inbox("dee"), [], "a group member who may not read notes is not told");
  });

  test("a path may start with a reverse hop", async () => {
    // Shot status: the assignees of the shot's tasks. The record has no field of its own on the path.
    await inboxes();
    await rule("shot_status", { label: "Shot status", kind: "watch_field", entityType: "shot", field: "status", notify: ["^entity:task.assignees"] });
    await write("admin", [{ op: "update", type: "shot", id: ids.s2, version: versions[`shot:${ids.s2}`], fields: { status: "ip" } }]);
    const got = await inboxes();
    assert.deepEqual([got.ann, got.cid], [[], ["shot_status:sh020"]]);
  });

  test("a rule whose group was deleted can still be switched off", async () => {
    await perms.createGroup("temp", "Temp");
    const body = { label: "Temp", kind: "created", entityType: "note", notify: ["to"], notifyGroups: ["temp"] };
    await rule("temp_rule", body);
    await db.pool.query("DELETE FROM groups WHERE key = 'temp'");
    await rule("temp_rule", { ...body, enabled: false });
    await rule("temp_rule", { ...body, notifyGroups: ["temp", "gone"] }, 400);
    await rule("other_rule", body, 400);
    assert.equal((await call("admin", "DELETE", "/api/notification-rules/temp_rule")).status, 204);
  });

  test("the preview says who a rule would tell about a record", async () => {
    const [n] = await note("bob", "n8", { type: "task", id: ids.anim! });
    const r = await call("admin", "GET", `/api/notification-rules/note_on_my_task/recipients?id=${n!.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.recipients.map((x: { login: string; reasons: string[] }) => `${x.login}:${x.reasons}`), ["ann:note_on_my_task"]);
    assert.equal(r.body.cut, false);
    assert.equal((await call("ann", "GET", `/api/notification-rules/note_on_my_task/recipients?id=${n!.id}`)).status, 403);
    assert.equal((await call("admin", "GET", "/api/notification-rules/note_on_my_task/recipients?id=999999")).status, 404);
    assert.equal((await call("admin", "GET", `/api/notification-rules/nope/recipients?id=${n!.id}`)).status, 404);
  });

  test("migration 0048 keeps existing rules as they were", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mig-"));
    const old = await createTestDb({ migrate: false });
    try {
      for (const f of await readdir(MIGRATIONS_DIR)) if (f < "0048") await cp(join(MIGRATIONS_DIR, f), join(dir, f));
      const c = await old.pool.connect();
      try {
        await migrate(c, dir);
        await c.query(`INSERT INTO notification_rules (key, label, kind, entity_type, field, notify) VALUES
          ('task_status', 'Status', 'watch_field', 'task', 'status', '{assignees}'), ('note_to', 'To', 'link_added', 'note', 'to', '{}')`);
        const before = (await c.query("SELECT key, label, kind, entity_type, field, notify, \"values\", enabled FROM notification_rules ORDER BY key")).rows;
        await migrate(c);
        const afterRows = (await c.query("SELECT key, label, kind, entity_type, field, notify, \"values\", enabled, notify_groups FROM notification_rules ORDER BY key")).rows;
        assert.deepEqual(afterRows.map(({ notify_groups: _g, ...r }) => r), before);
        assert.deepEqual(afterRows.map((r) => r.notify_groups), [[], []]);
        await c.query("INSERT INTO notification_rules (key, label, kind, entity_type, notify) VALUES ('x', 'x', 'created', 'note', '{to}')");
        await assert.rejects(c.query("INSERT INTO notification_rules (key, label, kind, entity_type) VALUES ('y', 'y', 'watch_field', 'task')"));
        await assert.rejects(c.query("INSERT INTO notification_rules (key, label, kind, entity_type, field) VALUES ('z', 'z', 'created', 'note', 'to')"));
      } finally {
        c.release();
      }
    } finally {
      await old.drop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
