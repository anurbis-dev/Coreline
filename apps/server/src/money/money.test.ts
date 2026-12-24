// Money (ADR-0088): finance fields hidden from everyone without the ability on every path, rates guarded and
// journaled, and the cost follower keeping stored costs right when logs, rate paths and rates change.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService, usesFinance } from "../auth/permissions.ts";
import { validateFilter } from "@coreline/shared";
import { importSchema } from "../meta/transfer.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { STARTER_TASKS_MODEL } from "../setup/starter.ts";
import { updateSettings } from "../settings.ts";
import { CostFollower, rateFor } from "./costs.ts";
import { isMoneyModel } from "./model.ts";

const templates = new URL("../../../../templates/", import.meta.url);

const MODEL = { cost: "cost", bill: "bill", rateFrom: ["person", "person.department"], hoursPerDay: 8, budgets: [{ type: "project", field: "budget", path: "project" }] };

test("the model's shape", () => {
  assert.equal(isMoneyModel(MODEL), true);
  assert.equal(isMoneyModel({ cost: "cost", rateFrom: ["person"] }), true);
  for (const h of [7.5, 8.2, 9.7, 1.1]) assert.equal(isMoneyModel({ ...MODEL, hoursPerDay: h }), true, String(h));
  for (const bad of [
    { ...MODEL, rateFrom: [] },
    { ...MODEL, rateFrom: ["person", "person"] },
    { ...MODEL, rateFrom: ["a.b.c.d"] },
    { ...MODEL, hoursPerDay: 0 },
    { ...MODEL, hoursPerDay: 7.333 },
    { ...MODEL, extra: 1 },
    { ...MODEL, budgets: [{ type: "project", field: "budget" }] },
    { ...MODEL, budgets: [MODEL.budgets[0], MODEL.budgets[0]] },
    { ...MODEL, cost: "Cost" },
  ])
    assert.equal(isMoneyModel(bad), false, JSON.stringify(bad));
});

test("the first rate path with a rate on the date wins", () => {
  const rates = new Map([
    ["person:1", [{ from: "2026-06-01", unit: "hour" as const, cost: "80", bill: null }]],
    ["department:9", [{ from: "2026-01-01", unit: "hour" as const, cost: "50", bill: null }]],
  ]);
  const refs = [{ type: "person", id: 1 }, { type: "department", id: 9 }];
  assert.equal(rateFor(refs, "2026-07-01", rates)?.cost, "80");
  assert.equal(rateFor(refs, "2026-03-01", rates)?.cost, "50", "before the person's rate, the department's");
  assert.equal(rateFor(refs, "2025-12-31", rates), null, "before any rate, none");
  assert.equal(rateFor([null, { type: "department", id: 9 }], "2026-07-01", rates)?.cost, "50");
  assert.equal(rateFor(refs, null, rates), null);
});

describe("money", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  let perms: PermissionService;
  let follower: CostFollower;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: (res.headers["content-type"]?.toString().startsWith("application/json") ? res.json() : res.body) as Record<string, any> };
  };
  const logs = async (who = "admin") => {
    const r = await call(who, "POST", "/api/query", { type: "time_log", sort: [{ field: "id" }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records as Array<{ id: number; version: number; fields: Record<string, unknown> }>;
  };
  const costs = async () => (await logs()).map((l) => [l.fields.cost ?? null, l.fields.bill ?? null]);
  const rate = async (who: string, body: unknown) => {
    const r = await call(who, "PUT", "/api/money/rates", body);
    if (r.status === 500) console.error(r.body);
    return r;
  };

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    // The starter schema has the cost field and the budgets (ADR-0088).
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    await meta.createField(null, "time_log", { key: "bill", label: "Bill", type: "currency", filterable: true, settings: { currency: "USD", finance: true, readOnly: true } });
    await updateSettings(db.pool, null, { "tasks.model": STARTER_TASKS_MODEL });
    const auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const fin = await auth.createUser({ login: "fin", name: "Fin", password: "fin-password-1" });
    const art = await auth.createUser({ login: "art", name: "Art", password: "art-password-1" });
    const pro = await auth.createUser({ login: "pro", name: "Pro", password: "pro-password-1" });
    const everything = [{ entityType: "*", ops: ["view", "create", "edit", "delete"] as const }];
    await perms.saveRole("crew", "Crew", everything);
    await perms.saveRole("finance", "Finance", everything, ["finance"]);
    await perms.assignRole("crew", { userId: art.id });
    await perms.assignRole("finance", { userId: fin.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["fin", "fin-password-1"], ["art", "art-password-1"], ["pro", "pro-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon", budget: 1000 } },
        { op: "create", type: "department", ref: "d", fields: { name: "Comp" } },
        { op: "create", type: "department", ref: "d2", fields: { name: "Anim" } },
        { op: "create", type: "person", ref: "a", fields: { name: "Ann", department: { type: "department", ref: "d" } } },
        { op: "create", type: "person", ref: "b", fields: { name: "Bob", department: { type: "department", ref: "d" } } },
        { op: "create", type: "shot", ref: "s", fields: { project: { type: "project", ref: "p" }, code: "sh010" } },
        { op: "create", type: "task", ref: "t", fields: { project: { type: "project", ref: "p" }, name: "comp", entity: { type: "shot", ref: "s" } } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    for (const [i, k] of ["p", "d", "d2", "a", "b", "s", "t"].entries()) ids[k] = seeded.body.records[i].id;
    // The pro role grants finance only in one project: it does not count (ADR-0088).
    await perms.assignRole("crew", { userId: pro.id });
    await perms.assignRole("finance", { userId: pro.id }, ids.p);
    follower = new CostFollower({ pool: db.pool, schemas: new SchemaCache(db.pool, meta) });
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("the model is checked against the schema when it is saved", async () => {
    for (const [bad, why] of [
      [{ ...MODEL, cost: "duration" }, /not a stored money field/],
      [{ ...MODEL, rateFrom: ["task.entity.sequence"] }, /several types/],
      [{ ...MODEL, rateFrom: ["nope"] }, /no field/],
      [{ ...MODEL, budgets: [{ type: "sequence", field: "budget", path: "task.entity:shot.sequence" }] }, /no field/],
      [{ ...MODEL, budgets: [{ type: "project", field: "budget", path: "person" }] }, /does not reach/],
    ] as const) {
      const r = await call("admin", "PATCH", "/api/settings", { "money.model": bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.match(r.body.error.message, why);
    }
    // A cost field others could see is refused.
    await meta.createField(null, "time_log", { key: "open_cost", label: "Open cost", type: "currency", settings: { currency: "USD", readOnly: true } });
    const open = await call("admin", "PATCH", "/api/settings", { "money.model": { ...MODEL, cost: "open_cost" } });
    assert.equal(open.status, 400);
    assert.match(open.body.error.message, /finance field/);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "money.model": MODEL })).status, 200);
    assert.equal((await call("art", "PATCH", "/api/settings", { "money.model": MODEL })).status, 403);
  });

  test("time logs get costs from the rate on their date", async () => {
    const d = { type: "department", id: ids.d };
    const a = { type: "person", id: ids.a };
    assert.equal((await rate("fin", { subject: d, effectiveFrom: "2026-01-01", cost: 50, bill: "100" })).status, 200);
    assert.equal((await rate("fin", { subject: a, effectiveFrom: "2026-06-01", cost: "80" })).status, 200);
    const p = { type: "project", id: ids.p };
    const t = { type: "task", id: ids.t };
    const made = await call("art", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "time_log", fields: { project: p, task: t, person: a, date: "2026-03-01", duration: 7200 } },
        { op: "create", type: "time_log", fields: { project: p, task: t, person: a, date: "2026-07-01", duration: 5400 } },
        { op: "create", type: "time_log", fields: { project: p, task: t, person: { type: "person", id: ids.b }, date: "2026-07-01", duration: 3600 } },
        { op: "create", type: "time_log", fields: { project: p, task: t, person: a, date: "2025-07-01", duration: 3600 } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    await follower.runOnce();
    // Ann in March: the department's 50 (bill 100); in July her own 80 (no bill); Bob the department's; before any rate, none.
    assert.deepEqual(await costs(), [[100, 200], [120, null], [50, 100], [null, null]]);
    // A changed duration is costed again.
    const [first] = await logs();
    assert.equal((await call("art", "POST", "/api/batch", { ops: [{ op: "update", type: "time_log", id: first!.id, version: first!.version, fields: { duration: 3600 } }] })).status, 200);
    await follower.runOnce();
    assert.deepEqual((await costs())[0], [50, 100]);
    // The follower's writes are journaled as the server, marked as costs.
    const ev = await db.pool.query("SELECT actor_id, source FROM events WHERE entity_type = 'time_log' AND changes ? 'cost' ORDER BY seq DESC LIMIT 1");
    assert.deepEqual(ev.rows[0], { actor_id: null, source: "cost" });
  });

  test("a retroactive rate, a deleted rate and a moved person recompute the logs they reach", async () => {
    const d = { type: "department", id: ids.d };
    assert.equal((await rate("fin", { subject: d, effectiveFrom: "2026-01-01", cost: 60, bill: 100 })).status, 200);
    await follower.runOnce();
    assert.deepEqual(await costs(), [[60, 100], [120, null], [60, 100], [null, null]]);
    // Ann's own rate removed: the department's holds again.
    const list = await call("fin", "GET", `/api/money/rates?subjectType=person&subjectId=${ids.a}`);
    assert.equal(list.body.rates.length, 1);
    assert.equal((await call("fin", "DELETE", `/api/money/rates/${list.body.rates[0].id}`)).status, 200);
    await follower.runOnce();
    assert.deepEqual((await costs())[1], [90, 150]);
    // Bob moves to a department without a rate: his log has none.
    const bob = (await call("admin", "GET", `/api/records/person/${ids.b}`)).body;
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "person", id: ids.b, version: bob.version, fields: { department: { type: "department", id: ids.d2 } } }] })).status, 200);
    await follower.runOnce();
    assert.deepEqual((await costs())[2], [null, null]);
    // Every rate change is journaled.
    const ev = await db.pool.query("SELECT op FROM events WHERE entity_type = '_rate' ORDER BY seq");
    assert.deepEqual(ev.rows.map((r) => r.op), ["create", "create", "update", "delete"]);
    const status = await call("fin", "GET", "/api/money/status");
    assert.equal(status.status, 200);
    assert.deepEqual([status.body.on, status.body.pending, status.body.problem], [true, 0, null]);
  });

  test("trashing a person on a rate path keeps their past costs", async () => {
    const before = await costs();
    const ann = (await call("admin", "GET", `/api/records/person/${ids.a}`)).body;
    const del = await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "person", id: ids.a, version: ann.version }] });
    assert.equal(del.status, 200);
    await follower.runOnce();
    assert.deepEqual(await costs(), before);
    assert.equal((await call("admin", "POST", "/api/batch", { ops: [{ op: "restore", type: "person", id: ids.a, version: del.body.records[0].version }] })).status, 200);
  });

  test("a typed last hop on a rate path costs and queues", async () => {
    assert.equal((await call("admin", "PATCH", "/api/settings", { "money.model": { ...MODEL, rateFrom: ["person", "task.entity:shot", "person.department"] } })).status, 200);
    await follower.runOnce();
    assert.equal((await rate("fin", { subject: { type: "shot", id: ids.s }, effectiveFrom: "2025-01-01", cost: 10 })).status, 200);
    await follower.runOnce();
    // The 2025 log had no rate; the shot's now gives it one, ahead of the department.
    assert.deepEqual((await costs())[3], [10, null]);
    const status = (await call("fin", "GET", "/api/money/status")).body;
    assert.deepEqual([status.pending, status.problem], [0, null]);
    assert.equal((await call("admin", "PATCH", "/api/settings", { "money.model": MODEL })).status, 200);
    await follower.runOnce();
    assert.deepEqual((await costs())[3], [null, null]);
  });

  test("a rule condition on a finance field grants nothing without the ability", async () => {
    const auth = new AuthService(db.pool);
    const peek = await auth.createUser({ login: "peek", name: "Peek", password: "peek-password-1" });
    await perms.saveRole("peek", "Peek", [{ entityType: "time_log", ops: ["view"], where: { field: "cost", op: "lt", value: 100 } }]);
    await perms.assignRole("peek", { userId: peek.id });
    tokens.peek = (await auth.login("peek", "peek-password-1"))!.token;
    assert.equal((await call("peek", "POST", "/api/query", { type: "time_log" })).status, 400, "the type is not even visible");
  });

  test("a related condition over a finance field counts as using finance", async () => {
    const schema = await new SchemaCache(db.pool, meta).get();
    const resolve = (f: unknown) => {
      const v = validateFilter(f, schema.schema, "task", { related: true });
      assert.ok(v.ok, JSON.stringify(v));
      return v.filter;
    };
    assert.equal(usesFinance(schema, resolve({ related: "time_log.task", match: "any", where: { field: "cost", op: "gt", value: 100 } })), true);
    assert.equal(usesFinance(schema, resolve({ not: { related: "time_log.task", count: { op: "gt", value: 0 }, where: { field: "bill", op: "is_not_null" } } })), true);
    assert.equal(usesFinance(schema, resolve({ related: "time_log.task", match: "any", where: { field: "duration", op: "gt", value: 100 } })), false);
    assert.equal(usesFinance(schema, resolve({ field: "name", op: "is", value: "comp" })), false);
  });

  test("rates of records a finance holder may not see are not theirs", async () => {
    const auth = new AuthService(db.pool);
    const half = await auth.createUser({ login: "half", name: "Half", password: "half-password-1" });
    await perms.saveRole("half", "Half", [{ entityType: "person", ops: ["view"] }], ["finance"]);
    await perms.assignRole("half", { userId: half.id });
    tokens.half = (await auth.login("half", "half-password-1"))!.token;
    const listed = await call("half", "GET", "/api/money/rates");
    assert.equal(listed.status, 200);
    assert.ok(listed.body.rates.every((r: { subject: { type: string } }) => r.subject.type === "person"), JSON.stringify(listed.body));
    assert.equal((await rate("half", { subject: { type: "department", id: ids.d }, effectiveFrom: "2026-01-01", cost: 1 })).status, 400);
  });

  test("nobody writes a cost in place, administrators included", async () => {
    const [first] = await logs();
    for (const who of ["admin", "fin"]) {
      const r = await call(who, "POST", "/api/batch", { ops: [{ op: "update", type: "time_log", id: first!.id, version: first!.version, fields: { cost: 1 } }] });
      assert.equal(r.status, 403, `${who}: ${JSON.stringify(r.body)}`);
    }
  });

  test("finance fields and rates never reach a reader without the ability", async () => {
    for (const who of ["art", "pro"]) {
      // Records, the schema, the money model.
      const records = await logs(who);
      assert.ok(records.length > 0);
      for (const r of records) assert.ok(!("cost" in r.fields) && !("bill" in r.fields), `${who} sees no cost`);
      const project = (await call(who, "GET", `/api/records/project/${ids.p}`)).body;
      assert.ok(!("budget" in project.fields));
      const schema = (await call(who, "GET", "/api/schema")).body;
      const fields = JSON.stringify(schema);
      assert.ok(!fields.includes('"bill"') && !fields.includes('"budget"'), `${who}: the schema does not name finance fields`);
      const ui = (await call(who, "GET", "/api/ui-settings")).body.settings;
      assert.equal(ui["money.model"], null);
      assert.equal(ui["money.finance"], false);
      // Filters, sorts, aggregates and summary columns on them are unknown fields.
      assert.equal((await call(who, "POST", "/api/query", { type: "time_log", filter: { field: "cost", op: "gt", value: 0 } })).status, 400);
      assert.equal((await call(who, "POST", "/api/query", { type: "time_log", sort: [{ field: "bill" }] })).status, 400);
      assert.equal((await call(who, "POST", "/api/aggregate", { type: "time_log", aggregates: [{ op: "sum", field: "cost" }] })).status, 400);
      const col = await call(who, "POST", "/api/query", { type: "task", columns: [{ summary: { type: "time_log", via: "task", op: "sum", field: "cost" } }] });
      assert.equal(col.status, 400, JSON.stringify(col.body));
      // History of a costed log.
      const hist = await call(who, "GET", `/api/records/time_log/${records[0]!.id}/history`);
      assert.equal(hist.status, 200, JSON.stringify(hist.body));
      assert.ok(!JSON.stringify(hist.body).includes('"cost"'), `${who}: history does not show costs`);
      // CSV export, every column.
      const csv = await call(who, "POST", "/api/export/csv", { type: "time_log" });
      assert.equal(csv.status, 200);
      assert.ok(!String(csv.body).includes("Cost") && !String(csv.body).includes("Bill"), `${who}: the export has no cost columns`);
      // Rates.
      assert.equal((await call(who, "GET", "/api/money/rates")).status, 403);
      assert.equal((await rate(who, { subject: { type: "department", id: ids.d }, effectiveFrom: "2026-01-01", cost: 1 })).status, 403);
      assert.equal((await call(who, "GET", "/api/money/status")).status, 403);
      // Writing a finance field they cannot see is refused like an unknown field.
      assert.notEqual((await call(who, "POST", "/api/batch", { ops: [{ op: "update", type: "project", id: ids.p, version: project.version, fields: { budget: 5 } }] })).status, 200);
    }
    // The finance holder sees all of it.
    const mine = await logs("fin");
    assert.ok("cost" in mine[0]!.fields);
    const csv = await call("fin", "POST", "/api/export/csv", { type: "time_log" });
    assert.ok(String(csv.body).includes("Cost"));
    const agg = await call("fin", "POST", "/api/aggregate", { type: "time_log", aggregates: [{ key: "spent", op: "sum", field: "cost" }] });
    assert.equal(agg.status, 200, JSON.stringify(agg.body));
    const finUi = (await call("fin", "GET", "/api/ui-settings")).body.settings;
    assert.deepEqual(finUi["money.model"], MODEL);
    assert.equal(finUi["money.finance"], true);
  });

  test("a query field over a finance field is hidden as the field is", async () => {
    const via = (await db.pool.query("SELECT storage FROM fields WHERE entity_type = 'time_log' AND key = 'task'")).rows[0].storage;
    if (via !== "column") assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/time_log/fields/task", { filterable: true } as never)).status < 500, true);
    await meta.createField(null, "task", { key: "spent", label: "Spent", settings: { query: { type: "time_log", via: "task", op: "sum", field: "cost" } } } as never);
    for (const who of ["art", "pro"]) {
      const r = await call(who, "POST", "/api/query", { type: "task", filter: { field: "id", op: "is", value: ids.t } });
      assert.equal(r.status, 200);
      assert.ok(!("spent" in r.body.records[0].fields), `${who} sees no spent: ${JSON.stringify(r.body.records[0].fields)}`);
      assert.equal((await call(who, "POST", "/api/query", { type: "task", filter: { field: "spent", op: "gt", value: 0 } })).status, 400);
    }
    const mine = await call("fin", "POST", "/api/query", { type: "task", filter: { field: "id", op: "is", value: ids.t } });
    assert.ok("spent" in mine.body.records[0].fields, JSON.stringify(mine.body.records[0].fields));
  });

  test("a finance field is neither required nor the display field", async () => {
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/department", { displayField: "code" })).status, 200);
    const r = await call("admin", "PATCH", "/api/schema/entity-types/department/fields/code", { settings: { finance: true } });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /display field/);
    await assert.rejects(meta.createField(null, "shot", { key: "fee", label: "Fee", type: "currency", required: true, settings: { currency: "USD", finance: true } }), /cannot be required/);
    await assert.rejects(meta.createField(null, "shot", { key: "lock", label: "Lock", type: "text", required: true, settings: { readOnly: true } }), /read-only field cannot be required/);
    const code = await call("admin", "PATCH", "/api/schema/entity-types/shot/fields/code", { settings: { readOnly: true } });
    assert.equal(code.status, 400, "required, display, no default");
  });

  test("recompute queues every log again", async () => {
    const table = (await db.pool.query("SELECT table_name FROM entity_types WHERE key = 'time_log'")).rows[0].table_name;
    await db.pool.query(`UPDATE "${table}" SET data = data - 'cost'`);
    const r = await call("fin", "POST", "/api/money/recompute", {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.queued, 4);
    await follower.runOnce();
    assert.deepEqual((await costs()).map((c) => c[0]), [60, 90, null, null]);
  });

  test("a bill rate of null stays none and 0 stays 0 (no type coercion between them)", async () => {
    for (const [bill, want] of [[null, null], [0, "0.0000"], ["0", "0.0000"]] as const) {
      const r = await rate("fin", { subject: { type: "person", id: ids.a }, effectiveFrom: "2099-01-01", cost: "70", bill });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.rate.bill, want, `bill ${JSON.stringify(bill)}`);
      assert.equal((await call("fin", "DELETE", `/api/money/rates/${r.body.rate.id}`)).status, 200);
    }
    assert.equal((await rate("fin", { subject: { type: "person", id: ids.a }, effectiveFrom: "2099-01-01", cost: -1 })).status, 400, "a negative cost");
    assert.equal((await rate("fin", { subject: { type: "person", id: ids.a }, effectiveFrom: "2099-01-01", cost: 1, bill: -1 })).status, 400, "a negative bill");
  });
});
