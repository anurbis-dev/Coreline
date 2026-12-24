import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { parseAllowList } from "./net.ts";

describe("webhooks as metadata (ADR-0091)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let auth: AuthService;
  let perms: PermissionService;
  let app: FastifyInstance;
  const apps: FastifyInstance[] = [];
  const tokens: Record<string, string> = {};
  let ann = 0;
  let bot = 0;

  const make = (sessionSecret: string | undefined) => {
    const a = buildApp({
      checkDatabase: async () => {},
      version: "test",
      api: { pool: db.pool, meta, auth, perms, secureCookies: false, ...(sessionSecret !== undefined ? { sessionSecret } : {}), webhookAllow: parseAllowList("192.168.1.0/24") },
    });
    apps.push(a);
    return a;
  };
  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, json?: unknown, on = app) => {
    const res = await on.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const hookBody = (over: Record<string, unknown> = {}) => ({
    key: "shots_final",
    name: "Shots going Final",
    url: "https://hooks.example.com/coreline",
    run_as: bot,
    definition: { types: ["shot"], ops: ["update"], fields: ["status"], filter: { shot: { field: "status", op: "is", value: "fin" } } },
    ...over,
  });

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "ip", label: "In progress" }, { key: "fin", label: "Final" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "shot", { key: "secret", label: "Secret", type: "text" });
    await meta.createEntityType(null, { key: "bid", label: "Bid" });
    await meta.createField(null, "bid", { key: "amount", label: "Amount", type: "number" });
    auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    ann = (await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" })).id;
    bot = (await auth.createUser({ login: "slack-bridge", name: "Slack bridge" })).id;
    // The bridge sees shots without their secret, and no bids.
    await perms.saveRole("bridge", "Bridge", [{ entityType: "shot", ops: ["view"], fields: { view: ["code", "status"] } }]);
    await perms.assignRole("bridge", { userId: bot });
    app = make("test-session-secret");
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
  });
  after(async () => {
    for (const a of apps) await a.close();
    await db?.drop();
  });

  test("only administrators manage webhooks", async () => {
    assert.equal((await call("ann", "GET", "/api/webhooks")).status, 403);
    assert.equal((await call("ann", "POST", "/api/webhooks", hookBody())).status, 403);
    assert.equal((await call("ann", "POST", "/api/webhooks/shots_final/enable")).status, 403);
  });

  test("a definition may name only what its service user may see, with errors pointing into it", async () => {
    const bad = await call(
      "admin",
      "POST",
      "/api/webhooks",
      hookBody({ definition: { types: ["shot", "bid", "shot"], ops: ["update", "explode"], fields: ["secret"], filter: { shot: { field: "secret", op: "is", value: "x" }, task: null }, extra: 1 } }),
    );
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.deepEqual(
      (bad.body.error.details.errors as Array<{ at: string }>).map((e) => e.at),
      ["/extra", "/types/1", "/types/2", "/ops/1", "/fields/0", "/filter/shot/field", "/filter/task"],
    );
    const fieldsWithoutUpdate = await call("admin", "POST", "/api/webhooks", hookBody({ definition: { types: ["shot"], ops: ["create"], fields: ["status"] } }));
    assert.equal(fieldsWithoutUpdate.status, 400);
    assert.match(fieldsWithoutUpdate.body.error.message, /only narrow "update"/);
    // The same filter is fine for an administrator, who sees the field.
    const adminHook = await call("admin", "POST", "/api/webhooks", hookBody({ key: "admin_view", run_as: 1, definition: { types: ["shot", "bid"], ops: ["create"], filter: { shot: { field: "secret", op: "is", value: "x" } } } }));
    assert.equal(adminHook.status, 201, JSON.stringify(adminHook.body));
    assert.equal(adminHook.body.webhook.runAs.admin, true);
    assert.equal((await call("admin", "POST", "/api/webhooks", hookBody({ key: "nobody", run_as: 999 }))).status, 400);
    assert.equal((await call("admin", "POST", "/api/webhooks", hookBody({ key: "Bad-Key" }))).status, 400);
  });

  test("URLs are checked: https to public hosts, private targets only as the operator allows", async () => {
    for (const url of ["http://hooks.example.com/", "https://169.254.169.254/", "https://localhost/", "https://u:p@hooks.example.com/"]) {
      const r = await call("admin", "POST", "/api/webhooks", hookBody({ key: "url_check", url }));
      assert.equal(r.status, 400, url);
      assert.equal(r.body.error.details.errors[0].at, "/url");
    }
    const lan = await call("admin", "POST", "/api/webhooks", hookBody({ key: "lan_hook", url: "http://192.168.1.20:8080/in" }));
    assert.equal(lan.status, 201, JSON.stringify(lan.body));
  });

  test("the secret is shown once, kept encrypted, and never journaled", async () => {
    const created = await call("admin", "POST", "/api/webhooks", hookBody());
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const secret = created.body.secret as string;
    assert.match(secret, /^whsec_/);
    const hook = created.body.webhook;
    assert.equal(hook.state, "active");
    assert.equal(hook.broken, null);
    assert.deepEqual(hook.definition, { types: ["shot"], ops: ["update"], fields: ["status"], filter: { shot: { field: "status", op: "is", value: "fin" } }, projects: null, include_record: true });
    assert.equal(hook.runAs.login, "slack-bridge");
    const shown = await call("admin", "GET", "/api/webhooks/shots_final");
    assert.equal(JSON.stringify(shown.body).includes(secret), false);
    assert.equal(JSON.stringify((await call("admin", "GET", "/api/webhooks")).body).includes(secret), false);
    const row = (await db.pool.query("SELECT secret, created_seq FROM webhooks WHERE key = 'shots_final'")).rows[0];
    assert.equal(Buffer.from(row.secret).includes(Buffer.from(secret)), false);
    const events = (await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_webhook' AND entity_id = $1 ORDER BY seq", [hook.id])).rows;
    assert.equal(events[0].op, "create");
    assert.equal(JSON.stringify(events).includes(secret), false);
    assert.equal(Number(row.created_seq) > 0, true);
    assert.equal((await call("admin", "POST", "/api/webhooks", hookBody())).status, 409);
  });

  test("edits are versioned and journaled; a new service user re-checks the definition", async () => {
    const cur = (await call("admin", "GET", "/api/webhooks/admin_view")).body.webhook;
    const toBot = await call("admin", "PATCH", "/api/webhooks/admin_view", { version: cur.version, run_as: bot });
    assert.equal(toBot.status, 400);
    assert.match(toBot.body.error.message, /may see/);
    const renamed = await call("admin", "PATCH", "/api/webhooks/admin_view", { version: cur.version, name: "Everything", url: "https://other.example.com/x" });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.webhook.version, cur.version + 1);
    assert.equal((await call("admin", "PATCH", "/api/webhooks/admin_view", { version: cur.version, name: "Stale" })).status, 409);
    const last = (await db.pool.query("SELECT changes FROM events WHERE entity_type = '_webhook' ORDER BY seq DESC LIMIT 1")).rows[0].changes;
    assert.deepEqual(last.name, ["Shots going Final", "Everything"]);
    assert.deepEqual(last.url, ["https://hooks.example.com/coreline", "https://other.example.com/x"]);
  });

  test("disable and enable; a hook whose service user is deactivated is broken and cannot be enabled", async () => {
    const off = await call("admin", "POST", "/api/webhooks/shots_final/disable");
    assert.equal(off.body.webhook.state, "disabled");
    assert.equal(off.body.webhook.disabledReason, "manual");
    await db.pool.query("UPDATE webhooks SET failing_since = now() - interval '2 hours', consecutive_failures = 4 WHERE key = 'shots_final'");
    const on = await call("admin", "POST", "/api/webhooks/shots_final/enable");
    assert.equal(on.body.webhook.state, "active");
    assert.equal(on.body.webhook.failingSince, null);
    assert.equal(on.body.webhook.consecutiveFailures, 0);
    await db.pool.query("UPDATE users SET active = false WHERE id = $1", [bot]);
    try {
      const listed = (await call("admin", "GET", "/api/webhooks/shots_final")).body.webhook;
      assert.equal(listed.state, "broken");
      assert.match(listed.broken, /deactivated/);
      await call("admin", "POST", "/api/webhooks/shots_final/disable");
      const refused = await call("admin", "POST", "/api/webhooks/shots_final/enable");
      assert.equal(refused.status, 400);
      assert.match(refused.body.error.message, /deactivated/);
    } finally {
      await db.pool.query("UPDATE users SET active = true WHERE id = $1", [bot]);
    }
    assert.equal((await call("admin", "POST", "/api/webhooks/shots_final/enable")).body.webhook.state, "active");
  });

  test("rotation keeps the old secret signing for a day; a changed SESSION_SECRET makes secrets unreadable until rotated", async () => {
    const before = (await db.pool.query("SELECT secret FROM webhooks WHERE key = 'shots_final'")).rows[0].secret as Buffer;
    const rotated = await call("admin", "POST", "/api/webhooks/shots_final/rotate-secret");
    assert.equal(rotated.status, 200);
    assert.match(rotated.body.secret, /^whsec_/);
    const until = Date.parse(rotated.body.webhook.rotation.until);
    assert.ok(until > Date.now() + 23 * 3600_000 && until < Date.now() + 25 * 3600_000);
    const row = (await db.pool.query("SELECT previous_secret FROM webhooks WHERE key = 'shots_final'")).rows[0];
    assert.deepEqual(Buffer.from(row.previous_secret), Buffer.from(before));

    const other = make("a-different-session-secret");
    const seen = (await call("admin", "GET", "/api/webhooks/shots_final", undefined, other)).body.webhook;
    assert.equal(seen.secretUnreadable, true);
    assert.equal(seen.state, "secret_unreadable");
    await call("admin", "POST", "/api/webhooks/shots_final/disable", undefined, other);
    const refused = await call("admin", "POST", "/api/webhooks/shots_final/enable", undefined, other);
    assert.equal(refused.status, 400);
    assert.match(refused.body.error.message, /rotate/);
    const fixed = await call("admin", "POST", "/api/webhooks/shots_final/rotate-secret", undefined, other);
    assert.equal(fixed.body.webhook.secretUnreadable, false);
    assert.equal(fixed.body.webhook.rotation, null, "an unreadable old secret is not kept for signing");
    assert.equal((await call("admin", "POST", "/api/webhooks/shots_final/enable", undefined, other)).body.webhook.state, "active");

    const none = make(undefined);
    const unavailable = await call("admin", "POST", "/api/webhooks", hookBody({ key: "no_secret" }), none);
    assert.equal(unavailable.status, 503);
    assert.match(unavailable.body.error.message, /SESSION_SECRET/);
  });

  test("deleting cancels pending deliveries and keeps the key taken", async () => {
    const id = (await call("admin", "GET", "/api/webhooks/lan_hook")).body.webhook.id;
    await db.pool.query("INSERT INTO webhook_deliveries (hook_id, seq, entity_type, entity_id, op, next_attempt_at) VALUES ($1, 1, 'shot', 1, 'update', now())", [id]);
    assert.equal((await call("admin", "DELETE", "/api/webhooks/lan_hook")).status, 200);
    assert.equal((await db.pool.query("SELECT state FROM webhook_deliveries WHERE hook_id = $1", [id])).rows[0].state, "cancelled");
    assert.equal((await call("admin", "GET", "/api/webhooks/lan_hook")).status, 404);
    assert.equal((await call("admin", "DELETE", "/api/webhooks/lan_hook")).status, 404);
    const again = await call("admin", "POST", "/api/webhooks", hookBody({ key: "lan_hook" }));
    assert.equal(again.status, 409);
    assert.match(again.body.error.message, /deleted/);
    assert.deepEqual(
      (await call("admin", "GET", "/api/webhooks")).body.webhooks.map((h: { key: string }) => h.key),
      ["admin_view", "shots_final"],
    );
  });
});
