// Webhook budgets (ADR-0091 "Performance"): the dispatcher keeps up with 2,000 events per second with 20 hooks, and a
// matching event's first attempt starts under 2 s p50 after commit. Prints the numbers; asserts generous bounds only
// (CI machines vary). The time measured here is the dispatcher and the sender doing the work; in the worker the
// sender's pg-boss job adds its polling interval (1 s) at most.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch } from "../data/write.ts";
import { WebhookService } from "./service.ts";
import { WebhookDispatcher } from "./dispatch.ts";
import { WebhookSender } from "./deliver.ts";
import { parseAllowList } from "./net.ts";

const SECRET = "bench-session-secret";
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe("webhook dispatch and send budgets (ADR-0091)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let schema: LoadedSchema;
  let admin = 0;
  let project = 0;
  let hooks: WebhookService;
  let dispatcher: WebhookDispatcher;
  let sender: WebhookSender;
  let receiver: Server;
  let url = "";
  let onReceive: () => void = () => {};

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "ip", label: "In progress" }, { key: "fin", label: "Final" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    admin = (await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true })).id;
    schema = await meta.load();
    project = (await applyBatch(db.pool, schema, admin, [{ op: "create", type: "project", fields: { name: "Bench" } }] as never)).records[0]!.id;
    const schemas = new SchemaCache(db.pool, meta);
    const allow = parseAllowList("127.0.0.1");
    hooks = new WebhookService({ pool: db.pool, auth, perms, sessionSecret: SECRET, allow });
    dispatcher = new WebhookDispatcher({ pool: db.pool, schemas, perms });
    sender = new WebhookSender({ pool: db.pool, schemas, perms, sessionSecret: SECRET, allow });
    receiver = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        onReceive();
        res.end("ok");
      });
    });
    await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => receiver?.close(r));
    await db?.drop();
  });

  test("dispatcher: 10,000 events with 20 hooks (half of them filtered)", async () => {
    for (let i = 0; i < 20; i++) {
      await hooks.create(schema, admin, {
        key: `bench_${i}`,
        name: `Bench ${i}`,
        url: `${url}/bench`,
        run_as: admin,
        enabled: true,
        definition: { types: ["shot"], ops: ["create", "update"], ...(i % 2 ? { filter: { shot: { field: "status", op: "is", value: "fin" } } } : {}) },
      });
    }
    // Hooks that are not sent to here: the dispatcher's work only.
    await db.pool.query("UPDATE webhooks SET url = url || '/x'");
    const P = { type: "project", id: project };
    for (let b = 0; b < 10; b++) {
      await applyBatch(db.pool, schema, admin, Array.from({ length: 1000 }, (_, i) => ({ op: "create", type: "shot", fields: { project: P, code: `s${b}_${i}`, status: i % 4 ? "ip" : "fin" } })) as never);
    }
    const started = performance.now();
    const created = await dispatcher.runOnce();
    const seconds = (performance.now() - started) / 1000;
    const rate = Math.round(10_000 / seconds);
    console.log(`webhook dispatcher: 10,000 events, 20 hooks -> ${created} deliveries in ${seconds.toFixed(2)} s (${rate} events/s; budget 2,000/s)`);
    // 10 hooks take every create, 10 only the Final quarter.
    assert.equal(created, 10 * 10_000 + 10 * 2_500);
    assert.ok(rate > 500, `${rate} events/s`);
    await db.pool.query("DELETE FROM webhook_deliveries");
    for (let i = 0; i < 20; i++) await hooks.remove(admin, `bench_${i}`);
  });

  test("first attempt after commit, p50 of 30 single writes", async () => {
    const hook = (await hooks.create(schema, admin, { key: "latency", name: "Latency", url: `${url}/latency`, run_as: admin, definition: { types: ["shot"], ops: ["create"] } })).hook;
    const times: number[] = [];
    for (let i = 0; i < 30; i++) {
      const got = new Promise<number>((resolve) => (onReceive = () => resolve(performance.now())));
      await applyBatch(db.pool, schema, admin, [{ op: "create", type: "shot", fields: { project: { type: "project", id: project }, code: `l${i}`, status: "ip" } }] as never);
      const committed = performance.now();
      await dispatcher.runOnce();
      await sender.runHook(hook.id);
      times.push((await got) - committed);
    }
    const p50 = median(times);
    console.log(`webhook first attempt after commit: p50 ${p50.toFixed(1)} ms, max ${Math.max(...times).toFixed(1)} ms (budget 2 s p50, plus up to 1 s of job polling in the worker)`);
    assert.ok(p50 < 1000, `${p50} ms`);
  });
});
