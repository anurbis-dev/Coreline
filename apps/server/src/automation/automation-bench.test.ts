// Write latency with automation rules (ADR-0087 budgets): a one-task write with 0, 10 and 50 triggered rules whose
// conditions do not hold, and a rule cascade that writes 500 tasks. Prints the numbers; asserts generous bounds only
// (CI machines vary), the budgets themselves are checked by reading the output on the test machine. Also a task status
// write with a status rollup converted to rules (PR 5): the follower's work, now inside the write; and the Undo of such a
// write, whose settle pass runs the rules again on what it changed.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { AuthService, type User } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { undoTransaction } from "../data/bulk.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch } from "../data/write.ts";
import { createRule, updateRule } from "./service.ts";
import { convertRollup } from "./from-rollup.ts";

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)]!;

describe("automation write latency (ADR-0087)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let admin = 0;
  let adminUser: User;
  let small: number[] = [];
  let bigShot = 0;
  let bid = 1000;

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: ["wtg", "ip", "fin", "omt"].map((key) => ({ key, label: key })) });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number" });
    adminUser = await new AuthService(db.pool).createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    admin = adminUser.id;
    const schema = await meta.load();
    const P = { type: "project", ref: "p" };
    // 200 shots of 10 tasks (the one-task writes), and one shot with 500 tasks (the cascade).
    const ops: unknown[] = [{ op: "create", type: "project", ref: "p", fields: { name: "Bench" } }];
    for (let s = 0; s < 50; s++) {
      ops.push({ op: "create", type: "shot", ref: `s${s}`, fields: { project: P, code: `sh${s}`, status: "wtg" } });
      for (let t = 0; t < 10; t++) ops.push({ op: "create", type: "task", fields: { project: P, name: `t${t}`, status: "ip", entity: { type: "shot", ref: `s${s}` }, bid: 1 } });
    }
    const seeded = await applyBatch(db.pool, schema, admin, ops as never);
    small = seeded.records.filter((r) => r.type === "task").map((r) => r.id);
    const big = await applyBatch(db.pool, schema, admin, [
      { op: "create", type: "shot", ref: "b", fields: { project: { type: "project", id: seeded.records[0]!.id }, code: "big", status: "wtg" } },
      ...Array.from({ length: 500 }, (_, t) => ({ op: "create" as const, type: "task", fields: { project: { type: "project", id: seeded.records[0]!.id }, name: `b${t}`, status: "wtg", entity: { type: "shot", ref: "b" } } })),
    ] as never);
    bigShot = big.records[0]!.id;
  });
  after(async () => {
    await db?.drop();
  });

  /** p50 and p95 of one-task updates, each changing the task's bid. */
  async function oneTaskWrites(schema: LoadedSchema, n = 60): Promise<{ p50: number; p95: number }> {
    const times: number[] = [];
    for (let i = 0; i < n; i++) {
      const id = small[i % small.length]!;
      const t0 = performance.now();
      const r = await applyBatch(db.pool, schema, admin, [{ op: "update", type: "task", id, fields: { bid: ++bid } }]);
      assert.ok(r.seq, "every write changes its task");
      times.push(performance.now() - t0);
    }
    const warm = times.slice(10);
    return { p50: median(warm), p95: p95(warm) };
  }

  /** Rules on the shot, triggered by its tasks' bids, whose aggregate condition does not hold (no task is Final). */
  async function addRules(count: number, from: number): Promise<void> {
    for (let i = from; i < from + count; i++) {
      await createRule(db.pool, await meta.load(), admin, {
        key: `r${i}`,
        name: `Rule ${i}`,
        type: "shot",
        definition: {
          triggers: [{ on: "related", via: "task.entity", fields: ["bid"] }],
          condition: { related: "task.entity", match: "all", where: { field: "status", op: "is", value: "fin" } },
          actions: [{ target: "self", set: { status: "fin" } }],
        },
      });
    }
  }

  test("one-task write with 0, 10 and 50 triggered rules, and a cascade writing 500 tasks", async () => {
    await oneTaskWrites(await meta.load(), 100); // warm-up: JIT, plans, caches
    const zero = await oneTaskWrites(await meta.load(), 200);
    await addRules(10, 0);
    const ten = await oneTaskWrites(await meta.load(), 200);
    await addRules(40, 10);
    const fifty = await oneTaskWrites(await meta.load(), 200);
    {
      // The 50 rules do run: finish all tasks of one shot and its status follows.
      const s50 = await meta.load();
      assert.equal(s50.automation.rules.length, 50);
      const shotTasks = small.slice(0, 10);
      const r = await applyBatch(db.pool, s50, admin, shotTasks.map((id) => ({ op: "update" as const, type: "task", id, fields: { status: "fin", bid: 1 } })));
      assert.equal(r.automation?.changed, 1);
      const runs = await db.pool.query("SELECT count(*)::int AS n FROM automation_runs");
      assert.equal(runs.rows[0].n, 1, "the first rule writes, the other 49 find nothing to change");
    }
    // Turn the 50 off for the cascade: one rule, a shot's status down to its 500 tasks.
    let schema = await meta.load();
    for (let i = 0; i < 50; i++) await updateRule(db.pool, (schema = await meta.load()), admin, `r${i}`, { version: 1, enabled: false });
    await createRule(db.pool, await meta.load(), admin, {
      key: "down",
      name: "Shot status to its tasks",
      type: "shot",
      definition: { triggers: [{ on: "update", fields: ["status"] }], actions: [{ target: { related: "task.entity" }, set: { status: { copy: "status" } } }] },
    });
    schema = await meta.load();
    const cascade: number[] = [];
    for (let i = 0; i < 6; i++) {
      const t0 = performance.now();
      const r = await applyBatch(db.pool, schema, admin, [{ op: "update", type: "shot", id: bigShot, fields: { status: i % 2 ? "wtg" : "ip" } }]);
      cascade.push(performance.now() - t0);
      assert.equal(r.automation?.changed, 500);
    }
    const c = median(cascade.slice(1));
    const fmt = (x: { p50: number; p95: number }) => `p50 ${x.p50.toFixed(1)} ms, p95 ${x.p95.toFixed(1)} ms`;
    console.log(`automation bench: 0 rules ${fmt(zero)}; 10 rules ${fmt(ten)}; 50 rules ${fmt(fifty)}; cascade of 500 tasks median ${c.toFixed(0)} ms`);
    // Generous bounds (5x the budgets) so a slow CI machine does not fail; the budgets are read from the output.
    assert.ok(ten.p50 - zero.p50 < 50, `10 rules add ${(ten.p50 - zero.p50).toFixed(1)} ms`);
    assert.ok(fifty.p50 - zero.p50 < 200, `50 rules add ${(fifty.p50 - zero.p50).toFixed(1)} ms`);
    assert.ok(c < 2500, `cascade ${c.toFixed(0)} ms`);
  });

  test("a task status write with a converted status rollup (4 rules on the shot)", async () => {
    // Only the converted rules run: the first test's are switched off.
    await updateRule(db.pool, await meta.load(), admin, "down", { version: 1, enabled: false });
    /**
     * One-task status writes over the small shots; every few flips the shot's suggestion, so some rules write. Each call
     * moves the statuses on by one, so every write changes its task.
     */
    let pass = 0;
    const statusWrites = async (n: number) => {
      pass++;
      const schema = await meta.load();
      const times: number[] = [];
      let changed = 0;
      for (let i = 0; i < n; i++) {
        const id = small[(i * 7) % small.length]!;
        const t0 = performance.now();
        const r = await applyBatch(db.pool, schema, admin, [{ op: "update", type: "task", id, fields: { status: ["ip", "fin", "wtg", "omt"][(i + pass) % 4]! } }]);
        times.push(performance.now() - t0);
        changed += r.automation?.changed ?? 0;
      }
      const warm = times.slice(10);
      return { p50: median(warm), p95: p95(warm), changed };
    };
    /** p50 and p95 of undoing one-task status writes (the write itself not timed); how many undos the rules wrote in. */
    let upass = 0;
    const undos = async (n: number) => {
      upass++;
      const schema = await meta.load();
      const access = await new PermissionService(db.pool).accessFor(adminUser, schema);
      const times: number[] = [];
      let settled = 0;
      for (let i = 0; i < n; i++) {
        const id = small[(i * 3) % small.length]!;
        const w = await applyBatch(db.pool, schema, admin, [{ op: "update", type: "task", id, fields: { status: ["ip", "fin", "wtg", "omt"][(i + upass) % 4]! } }]);
        if (!w.seq) continue;
        const t0 = performance.now();
        const u = await undoTransaction(db.pool, schema, access, w.seq.first);
        times.push(performance.now() - t0);
        settled += u.automation?.changed ?? 0;
      }
      const warm = times.slice(10);
      return { p50: median(warm), p95: p95(warm), settled };
    };
    await statusWrites(100);
    const none = await statusWrites(200);
    await undos(50);
    const undoNone = await undos(200);
    await meta.updateField(admin, "shot", "status", {
      settings: { rollup: { type: "task", via: "entity", field: "status", rules: [{ all: ["fin", "omt"], then: "fin" }, { any: ["ip"], then: "ip" }, { all: ["omt"], then: "omt" }], else: "wtg", auto: true } },
    });
    const made = await convertRollup(db.pool, await meta.load(), admin, "shot", "status");
    assert.equal(made.rules.length, 4);
    await statusWrites(50);
    const rules = await statusWrites(200);
    assert.ok(rules.changed > 0, "the rules write some shots");
    await undos(50);
    const undoRules = await undos(200);
    const fmt = (x: { p50: number; p95: number }) => `p50 ${x.p50.toFixed(1)} ms, p95 ${x.p95.toFixed(1)} ms`;
    console.log(`automation bench, converted rollup: no rules ${fmt(none)}; 4 rollup rules ${fmt(rules)} (${rules.changed} shots written in 200 writes)`);
    console.log(`automation bench, undo of a status write: no rules ${fmt(undoNone)}; 4 rollup rules ${fmt(undoRules)} (${undoRules.settled} settle writes in 200 undos)`);
    assert.ok(rules.p50 - none.p50 < 50, `the rollup rules add ${(rules.p50 - none.p50).toFixed(1)} ms`);
    assert.ok(undoRules.p50 - undoNone.p50 < 50, `the settle pass adds ${(undoRules.p50 - undoNone.p50).toFixed(1)} ms to an undo`);
  });
});
