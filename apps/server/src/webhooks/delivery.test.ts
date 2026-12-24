// Webhook delivery (ADR-0091, part 3): the dispatcher fans journal events out into deliveries as the hook's service
// user may see them, the sender posts them signed, in order per record, retries, and turns a hook off when its
// receiver fails or is gone; the delivery log, redeliver and test send over the API.

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch } from "../data/write.ts";
import { purgeTrash } from "../data/trash-purge.ts";
import { listNotifications } from "../notifications/notifications.ts";
import { parseAllowList } from "./net.ts";
import { WebhookDispatcher } from "./dispatch.ts";
import { WebhookSender } from "./deliver.ts";

const SECRET = "delivery-test-session-secret";

interface Received {
  headers: IncomingMessage["headers"];
  body: string;
  json: Record<string, any>;
}

/** Checks a Coreline-Signature header the way a receiver does; answers the secrets' signatures that matched. */
function verify(header: string, body: string, secret: string): boolean {
  const parts = header.split(",");
  const t = parts.find((p) => p.startsWith("t="))!.slice(2);
  const want = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return parts.some((p) => p === `v1=${want}`);
}

describe("webhook delivery (ADR-0091)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let auth: AuthService;
  let perms: PermissionService;
  let schemas: SchemaCache;
  let schema: LoadedSchema;
  let app: FastifyInstance;
  let receiver: Server;
  let url = "";
  const received: Received[] = [];
  /**
   * Statuses the receiver answers in turn (then 200), by path, or by path and delivery (`/order sh100.create`), which
   * wins. A hook sends several records' deliveries at once (ADR-0091, IN_FLIGHT), so a test that fails one record's
   * delivery among several keys it by delivery: arrival order between records is not defined.
   */
  const answers = new Map<string, number[]>();
  const tokens: Record<string, string> = {};
  let admin = 0;
  let bot = 0;
  let dispatcher: WebhookDispatcher;
  let sender: WebhookSender;
  const measured: number[] = [];

  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, json?: unknown) => {
    const res = await app.inject({ method, url: path, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const createHook = async (key: string, definition: Record<string, unknown>, path = `/${key}`, runAs = bot) => {
    const r = await call("admin", "POST", "/api/webhooks", { key, name: key, url: `${url}${path}`, run_as: runAs, definition });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { id: r.body.webhook.id as number, secret: r.body.secret as string };
  };
  let project = 0;
  /** Writes as the administrator; shots are created in the test project. */
  const write = async (ops: Array<Record<string, any>>) =>
    applyBatch(db.pool, schema, admin, ops.map((o) => (o.op === "create" && o.type === "shot" ? { ...o, fields: { project: { type: "project", id: project }, ...o.fields } } : o)) as never);
  const deliveriesOf = async (hookId: number) =>
    (await db.pool.query("SELECT * FROM webhook_deliveries WHERE hook_id = $1 ORDER BY seq NULLS LAST, created_at", [hookId])).rows;
  const flush = async (hookId: number) => {
    await dispatcher.runOnce();
    return sender.runHook(hookId);
  };

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "ip", label: "In progress" }, { key: "fin", label: "Final" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "shot", { key: "secret", label: "Secret", type: "text" });
    auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    schemas = new SchemaCache(db.pool, meta);
    admin = (await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true })).id;
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    bot = (await auth.createUser({ login: "bridge", name: "Bridge" })).id;
    // The bridge sees shots without their secret, and no shot whose code starts with "x".
    await perms.saveRole("bridge", "Bridge", [{ entityType: "shot", ops: ["view"], fields: { view: ["code", "status"] }, where: { not: { field: "code", op: "starts_with", value: "x" } } }]);
    await perms.assignRole("bridge", { userId: bot });
    schema = await meta.load();
    project = (await applyBatch(db.pool, schema, admin, [{ op: "create", type: "project", fields: { name: "Hooks" } }] as never)).records[0]!.id;

    receiver = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ headers: req.headers, body, json: JSON.parse(body) });
        const json = received.at(-1)!.json;
        const exact = answers.get(`${req.url} ${json.record?.code}.${json.event?.op}`);
        const queue = exact?.length ? exact : (answers.get(req.url ?? "") ?? []);
        const status = queue.shift() ?? 200;
        res.writeHead(status, status === 429 ? { "Retry-After": "120" } : {});
        res.end(status === 200 ? "ok" : "no");
      });
    });
    await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
    const allow = parseAllowList("127.0.0.1");
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, sessionSecret: SECRET, webhookAllow: allow } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    dispatcher = new WebhookDispatcher({ pool: db.pool, schemas, perms });
    sender = new WebhookSender({ pool: db.pool, schemas, perms, sessionSecret: SECRET, allow, measure: (_h, ms) => measured.push(ms) });
  });
  beforeEach(() => {
    received.length = 0;
    answers.clear();
  });
  after(async () => {
    await app?.close();
    await new Promise((r) => receiver?.close(r));
    await db?.drop();
  });

  test("events become signed deliveries as the service user sees them; filter, hidden fields and row conditions hold", async () => {
    const hook = await createHook("finals", { types: ["shot"], ops: ["create", "update"], filter: { shot: { field: "status", op: "is", value: "fin" } } });
    const made = await write([
      { op: "create", type: "shot", fields: { code: "sh010", status: "fin", secret: "s1" } },
      { op: "create", type: "shot", fields: { code: "sh020", status: "ip", secret: "s2" } },
      { op: "create", type: "shot", fields: { code: "x030", status: "fin", secret: "s3" } },
    ]);
    const [a] = made.records;
    // Only the hidden field changed: no delivery, not even that something changed.
    await write([{ op: "update", type: "shot", id: a!.id, version: a!.version, fields: { secret: "s1b" } }]);
    const sent = await flush(hook.id);
    assert.equal(sent.attempts, 1);
    assert.equal(received.length, 1);
    const got = received[0]!;
    assert.equal(got.json.event.op, "create");
    assert.equal(got.json.event.type, "shot");
    assert.equal(got.json.record.code, "sh010");
    assert.equal("secret" in got.json.record, false);
    assert.equal("secret" in got.json.event.changes, false);
    assert.equal(got.json.event.actor.login, "admin");
    assert.equal(got.headers["coreline-delivery"], got.json.delivery);
    assert.equal(got.headers["coreline-event"], "shot.create");
    assert.equal(got.headers["user-agent"], "Coreline-Webhooks/1");
    assert.ok(verify(String(got.headers["coreline-signature"]), got.body, hook.secret));
    const rows = await deliveriesOf(hook.id);
    assert.deepEqual(rows.map((r) => [r.state, r.attempts]), [["delivered", 1]]);
    assert.equal(rows[0].log[0].status, 200);
    // Reading the batch again adds nothing.
    await db.pool.query("UPDATE webhook_cursor SET seq = 0");
    await dispatcher.runOnce();
    assert.equal((await deliveriesOf(hook.id)).length, 1);
    assert.ok(measured.length > 0 && measured.every((ms) => ms >= 0));
    await call("admin", "DELETE", "/api/webhooks/finals");
  });

  test("one record's deliveries go in order: a failed head holds its record back, other records go on", async () => {
    const hook = await createHook("order", { types: ["shot"], ops: ["create", "update"] });
    // Keyed by delivery: sh100's create and sh101's create are in flight together and may arrive in either order.
    answers.set("/order sh100.create", [500]);
    const made = await write([{ op: "create", type: "shot", fields: { code: "sh100", status: "ip" } }]);
    const r = made.records[0]!;
    await write([{ op: "update", type: "shot", id: r.id, version: r.version, fields: { status: "fin" } }]);
    await write([{ op: "create", type: "shot", fields: { code: "sh101", status: "ip" } }]);
    await flush(hook.id);
    // The create of sh100 failed; its update waits (never sent before the create succeeds); sh101 went. Records do not
    // wait on each other, so only the set is compared across records.
    const sent = received.map((x) => `${x.json.record.code}.${x.json.event.op}`);
    assert.deepEqual([...sent].sort(), ["sh100.create", "sh101.create"]);
    let rows = await deliveriesOf(hook.id);
    assert.deepEqual(rows.map((x) => [x.op, x.state, x.attempts]), [["create", "pending", 1], ["update", "pending", 0], ["create", "delivered", 1]]);
    const wait = (new Date(rows[0].next_attempt_at).getTime() - Date.now()) / 1000;
    assert.ok(wait > 45 && wait < 75, `about a minute, got ${wait}`);
    // Due again: the create goes, then the update, in one run; the retry carries the latest record.
    await db.pool.query("UPDATE webhook_deliveries SET next_attempt_at = now() WHERE hook_id = $1 AND state = 'pending'", [hook.id]);
    received.length = 0;
    await sender.runHook(hook.id);
    assert.deepEqual(received.map((x) => [x.json.event.op, x.json.record.status]), [["create", "fin"], ["update", "fin"]]);
    rows = await deliveriesOf(hook.id);
    assert.deepEqual(rows.map((x) => x.state), ["delivered", "delivered", "delivered"]);
    // A success clears the failure state (sh101's went alongside the failed create).
    const h = (await call("admin", "GET", "/api/webhooks/order")).body.webhook;
    assert.equal(h.state, "active");
    assert.equal(h.consecutiveFailures, 0);
    await call("admin", "DELETE", "/api/webhooks/order");
  });

  test("Retry-After is honoured; the last attempt fails the delivery", async () => {
    const hook = await createHook("busy", { types: ["shot"], ops: ["create"] });
    answers.set("/busy", [429]);
    await write([{ op: "create", type: "shot", fields: { code: "sh200", status: "ip" } }]);
    await flush(hook.id);
    const [row] = await deliveriesOf(hook.id);
    const wait = (new Date(row.next_attempt_at).getTime() - Date.now()) / 1000;
    assert.ok(wait > 100 && wait <= 121, `Retry-After 120, got ${wait}`);
    // On its last attempt a failure is final.
    answers.set("/busy", [500]);
    await db.pool.query("UPDATE webhook_deliveries SET attempts = 7, next_attempt_at = now() WHERE id = $1", [row.id]);
    await sender.runHook(hook.id);
    const [last] = await deliveriesOf(hook.id);
    assert.deepEqual([last.state, last.attempts, last.next_attempt_at], ["failed", 8, null]);
    assert.deepEqual(last.log.map((l: { status: number }) => l.status), [429, 500]);
    await call("admin", "DELETE", "/api/webhooks/busy");
  });

  test("410 Gone turns the hook off at once and tells every administrator", async () => {
    const hook = await createHook("gone", { types: ["shot"], ops: ["create"] });
    answers.set("/gone", [410]);
    const made = await write([{ op: "create", type: "shot", fields: { code: "sh300", status: "ip" } }]);
    await flush(hook.id);
    const h = (await call("admin", "GET", "/api/webhooks/gone")).body.webhook;
    assert.deepEqual([h.enabled, h.disabledReason], [false, "gone"]);
    assert.deepEqual((await deliveriesOf(hook.id)).map((x) => x.state), ["failed"]);
    // A hook that is off gets no new deliveries.
    await write([{ op: "update", type: "shot", id: made.records[0]!.id, version: made.records[0]!.version, fields: { status: "fin" } }]);
    await dispatcher.runOnce();
    assert.equal((await deliveriesOf(hook.id)).length, 1);
    const ev = (await db.pool.query("SELECT actor_id, changes FROM events WHERE entity_type = '_webhook' AND entity_id = $1 ORDER BY seq DESC LIMIT 1", [hook.id])).rows[0];
    assert.equal(ev.actor_id, null);
    assert.deepEqual(ev.changes.disabled_reason, [null, "gone"]);
    const adminUser = (await auth.getUser(admin))!;
    const inbox = await listNotifications(db.pool, await perms.accessFor(adminUser, schema), {});
    const notice = inbox.notifications.find((n) => n.type === "_webhook" && n.recordId === hook.id);
    assert.ok(notice);
    assert.equal(notice.display, "gone");
    assert.equal(notice.changes.disabled_reason, "gone");
    // Not shown to anyone else.
    const annUser = (await auth.getUser((await auth.login("ann", "ann-password-1"))!.user.id))!;
    assert.equal((await listNotifications(db.pool, await perms.accessFor(annUser, schema), {})).notifications.some((n) => n.type === "_webhook"), false);
    // Nothing is sent while it is off.
    received.length = 0;
    await sender.runHook(hook.id);
    assert.equal(received.length, 0);
    await call("admin", "DELETE", "/api/webhooks/gone");
  });

  test("a receiver failing for a day with ten failed attempts turns the hook off", async () => {
    const hook = await createHook("failing", { types: ["shot"], ops: ["create"] });
    answers.set("/failing", [500]);
    await db.pool.query("UPDATE webhooks SET failing_since = now() - interval '25 hours', consecutive_failures = 9 WHERE id = $1", [hook.id]);
    await write([{ op: "create", type: "shot", fields: { code: "sh400", status: "ip" } }]);
    await flush(hook.id);
    const h = (await call("admin", "GET", "/api/webhooks/failing")).body.webhook;
    assert.deepEqual([h.enabled, h.disabledReason, h.consecutiveFailures], [false, "failing", 10]);
    // Enabling gives it a fresh start.
    const on = (await call("admin", "POST", "/api/webhooks/failing/enable")).body.webhook;
    assert.deepEqual([on.state, on.consecutiveFailures, on.failingSince], ["active", 0, null]);
    await call("admin", "DELETE", "/api/webhooks/failing");
  });

  test("a deactivated service user turns the hook off; a backlog over the limit does too", async () => {
    const helper = (await auth.createUser({ login: "helper", name: "Helper" })).id;
    await perms.assignRole("bridge", { userId: helper });
    const hook = await createHook("helper", { types: ["shot"], ops: ["create"] }, "/helper", helper);
    await db.pool.query("UPDATE users SET active = false WHERE id = $1", [helper]);
    await write([{ op: "create", type: "shot", fields: { code: "sh500", status: "ip" } }]);
    await dispatcher.runOnce();
    let h = (await call("admin", "GET", "/api/webhooks/helper")).body.webhook;
    assert.deepEqual([h.enabled, h.disabledReason], [false, "run_as"]);
    assert.equal((await deliveriesOf(hook.id)).length, 0);

    const big = await createHook("backlog", { types: ["shot"], ops: ["create"] });
    await db.pool.query(
      `INSERT INTO webhook_deliveries (hook_id, seq, entity_type, entity_id, op, next_attempt_at)
       SELECT $1, -g, 'shot', g, 'create', now() + interval '1 hour' FROM generate_series(1, 50001) g`,
      [big.id],
    );
    // The minute sweep counts the queues.
    assert.equal((await sender.dueHooks()).includes(big.id), false);
    h = (await call("admin", "GET", "/api/webhooks/backlog")).body.webhook;
    assert.deepEqual([h.enabled, h.disabledReason], [false, "backlog"]);
    await db.pool.query("DELETE FROM webhook_deliveries WHERE hook_id = $1", [big.id]);
    await call("admin", "DELETE", "/api/webhooks/backlog");
    await call("admin", "DELETE", "/api/webhooks/helper");
  });

  test("purges reach hooks without a filter whose service user sees purged records; deletes as the Trash shows them", async () => {
    const hook = await createHook("trash", { types: ["shot"], ops: ["delete", "purge"] });
    const filtered = await createHook("trash_filtered", { types: ["shot"], ops: ["delete", "purge"], filter: { shot: { field: "status", op: "is", value: "ip" } } });
    const asAdmin = await createHook("trash_admin", { types: ["shot"], ops: ["delete", "purge"] }, "/trash_admin", admin);
    const made = await write([{ op: "create", type: "shot", fields: { code: "sh600", status: "ip" } }]);
    const r = made.records[0]!;
    await write([{ op: "delete", type: "shot", id: r.id, version: r.version }]);
    // The filter is checked against the record as it is when the dispatcher reads the event (here: in the Trash).
    await dispatcher.runOnce();
    await sender.runHook(hook.id);
    const del = received.find((x) => x.json.event.op === "delete" && x.json.hook === "trash")!;
    assert.equal(del.json.record.code, "sh600");
    assert.equal(del.json.record_in_trash, true);
    await purgeTrash(db.pool, schema, { access: await perms.accessFor((await auth.getUser(admin))!, schema) }, [{ type: "shot", id: r.id }]);
    await flush(hook.id);
    await sender.runHook(filtered.id);
    await sender.runHook(asAdmin.id);
    // The bridge's role has a row condition, so it does not see purged shots (ADR-0081); a filter never matches a purge.
    assert.deepEqual((await deliveriesOf(hook.id)).map((x) => [x.op, x.state]), [["delete", "delivered"]]);
    // Sent after the purge: the bridge cannot see the record any more, and the delete carries no visible change.
    assert.deepEqual((await deliveriesOf(filtered.id)).map((x) => [x.op, x.state]), [["delete", "skipped"]]);
    assert.deepEqual((await deliveriesOf(asAdmin.id)).map((x) => [x.op, x.state]), [["delete", "delivered"], ["purge", "delivered"]]);
    const purge = received.find((x) => x.json.event.op === "purge")!;
    assert.equal(purge.json.record, null);
    assert.equal(purge.json.event.changes.code[0], "sh600");
    await call("admin", "DELETE", "/api/webhooks/trash");
    await call("admin", "DELETE", "/api/webhooks/trash_filtered");
    await call("admin", "DELETE", "/api/webhooks/trash_admin");
  });

  test("a record hidden from the service user by send time is skipped; changes still visible go without it", async () => {
    const hook = await createHook("later", { types: ["shot"], ops: ["create", "update"] });
    const made = await write([{ op: "create", type: "shot", fields: { code: "sh700", status: "ip" } }]);
    await dispatcher.runOnce();
    const r = made.records[0]!;
    // Renamed into the hidden range after dispatch, before the send.
    await write([{ op: "update", type: "shot", id: r.id, version: r.version, fields: { code: "x700" } }]);
    await sender.runHook(hook.id);
    assert.equal(received.length, 1);
    assert.equal(received[0]!.json.record, null);
    assert.equal(received[0]!.json.event.changes.code[1], "sh700");
    const rows = await deliveriesOf(hook.id);
    assert.deepEqual(rows.map((x) => x.state), ["delivered"]);
    await call("admin", "DELETE", "/api/webhooks/later");
  });

  test("the delivery log, redeliver and test send over the API, administrators only", async () => {
    const hook = await createHook("api_log", { types: ["shot"], ops: ["create"] });
    await write([{ op: "create", type: "shot", fields: { code: "sh800", status: "ip" } }]);
    await write([{ op: "create", type: "shot", fields: { code: "sh801", status: "ip" } }]);
    await flush(hook.id);
    assert.equal((await call("ann", "GET", "/api/webhooks/api_log/deliveries")).status, 403);
    const page = await call("admin", "GET", "/api/webhooks/api_log/deliveries?limit=1");
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.deliveries.length, 1);
    assert.ok(page.body.nextBefore);
    const rest = await call("admin", "GET", `/api/webhooks/api_log/deliveries?limit=10&before=${page.body.nextBefore}`);
    assert.equal(rest.body.deliveries.length, 1);
    assert.notEqual(rest.body.deliveries[0].id, page.body.deliveries[0].id);
    assert.equal((await call("admin", "GET", "/api/webhooks/api_log/deliveries?state=failed")).body.deliveries.length, 0);
    const id = page.body.deliveries[0].id as string;
    const one = await call("admin", "GET", `/api/webhooks/deliveries/${id}`);
    assert.equal(one.body.delivery.state, "delivered");
    assert.equal(JSON.parse(one.body.delivery.request).delivery, id);
    assert.equal((await call("ann", "POST", `/api/webhooks/deliveries/${id}/redeliver`)).status, 403);
    const again = await call("admin", "POST", `/api/webhooks/deliveries/${id}/redeliver`);
    assert.deepEqual([again.body.delivery.state, again.body.delivery.attempts], ["pending", 0]);
    // It starts again in the log: expiry and pruning count from the redelivery.
    assert.ok(again.body.delivery.createdAt > one.body.delivery.createdAt);
    assert.equal((await call("admin", "POST", `/api/webhooks/deliveries/${id}/redeliver`)).status, 409);
    received.length = 0;
    await sender.runHook(hook.id);
    // The same delivery id: receivers deduplicate on it.
    assert.deepEqual(received.map((x) => x.json.delivery), [id]);

    assert.equal((await call("ann", "POST", "/api/webhooks/api_log/test")).status, 403);
    received.length = 0;
    const ping = await call("admin", "POST", "/api/webhooks/api_log/test");
    assert.equal(ping.status, 200, JSON.stringify(ping.body));
    assert.equal(ping.body.result.status, 200);
    assert.equal(ping.body.result.body, "ok");
    assert.equal(received[0]!.json.event.op, "ping");
    assert.equal(received[0]!.headers["coreline-event"], "ping");
    assert.ok(verify(String(received[0]!.headers["coreline-signature"]), received[0]!.body, hook.secret));
    const pingRow = (await call("admin", "GET", `/api/webhooks/deliveries/${ping.body.delivery}`)).body.delivery;
    assert.deepEqual([pingRow.op, pingRow.state], ["ping", "delivered"]);
    // A failed test does not count toward turning the hook off.
    answers.set("/api_log", [500]);
    const bad = await call("admin", "POST", "/api/webhooks/api_log/test");
    assert.equal(bad.body.result.status, 500);
    assert.equal((await call("admin", "GET", "/api/webhooks/api_log")).body.webhook.consecutiveFailures, 0);
    assert.equal((await call("admin", "POST", `/api/webhooks/deliveries/${bad.body.delivery}/redeliver`)).status, 400);
    assert.equal((await call("admin", "GET", "/api/webhooks/deliveries/00000000-0000-4000-8000-000000000000")).status, 404);
    assert.equal((await call("admin", "GET", "/api/webhooks/deliveries/nope")).status, 400);
    await call("admin", "DELETE", "/api/webhooks/api_log");
  });

  test("during a rotation deliveries carry both signatures", async () => {
    const hook = await createHook("rotating", { types: ["shot"], ops: ["create"] });
    const next = (await call("admin", "POST", "/api/webhooks/rotating/rotate-secret")).body.secret as string;
    await write([{ op: "create", type: "shot", fields: { code: "sh900", status: "ip" } }]);
    await flush(hook.id);
    const sig = String(received[0]!.headers["coreline-signature"]);
    assert.equal(sig.split(",").filter((p) => p.startsWith("v1=")).length, 2);
    assert.ok(verify(sig, received[0]!.body, hook.secret));
    assert.ok(verify(sig, received[0]!.body, next));
    await call("admin", "DELETE", "/api/webhooks/rotating");
  });

  test("old pending deliveries expire, finished ones are pruned after 14 days, pending ones never", async () => {
    const hook = await createHook("aging", { types: ["shot"], ops: ["create"] });
    await db.pool.query("UPDATE webhooks SET enabled = false, disabled_reason = 'manual' WHERE id = $1", [hook.id]);
    await db.pool.query(
      `INSERT INTO webhook_deliveries (hook_id, seq, entity_type, entity_id, op, state, next_attempt_at, created_at) VALUES
       ($1, -1, 'shot', 1, 'create', 'pending', now(), now() - interval '8 days'),
       ($1, -2, 'shot', 2, 'create', 'pending', now(), now() - interval '20 days'),
       ($1, -3, 'shot', 3, 'create', 'delivered', NULL, now() - interval '15 days'),
       ($1, -4, 'shot', 4, 'create', 'pending', now(), now() - interval '1 day')`,
      [hook.id],
    );
    // A disabled hook gets no sender from the sweep.
    assert.equal((await sender.dueHooks()).includes(hook.id), false);
    const states = (await deliveriesOf(hook.id)).map((x) => [Number(x.seq), x.state]);
    assert.deepEqual(states, [[-4, "pending"], [-3, "delivered"], [-2, "expired"], [-1, "expired"]]);
    assert.ok((await sender.prune()) >= 2);
    assert.deepEqual((await deliveriesOf(hook.id)).map((x) => [Number(x.seq), x.state]), [[-4, "pending"], [-1, "expired"]]);
    await call("admin", "DELETE", "/api/webhooks/aging");
  });
});
