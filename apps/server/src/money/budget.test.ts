// The budget report (ADR-0088, section 6): figures in exact minor units, the weekly series, the per-type table, and
// the finance check and row rights on the endpoint.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { SchemaCache } from "../api/schema-cache.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { STARTER_TASKS_MODEL } from "../setup/starter.ts";
import { updateSettings } from "../settings.ts";
import { CostFollower } from "./costs.ts";

const templates = new URL("../../../../templates/", import.meta.url);

const MODEL = {
  cost: "cost",
  rateFrom: ["person"],
  budgets: [
    { type: "project", field: "budget", path: "project" },
    { type: "shot", field: "budget", path: "task.entity:shot" },
    { type: "asset", field: "fine_budget", path: "task.entity:asset" },
  ],
};

describe("money budget", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const call = async (who: string, url: string) => {
    const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${tokens[who]}` } });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    // The starter schema has the cost field and the budgets (ADR-0088).
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    // A budget with more decimals than the cost: the report adds at the finer precision.
    await meta.createField(null, "asset", { key: "fine_budget", label: "Fine budget", type: "currency", settings: { currency: "USD", decimals: 3 } });
    await updateSettings(db.pool, null, { "tasks.model": STARTER_TASKS_MODEL, "money.model": MODEL } as never);
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const users = Object.fromEntries(
      await Promise.all(["fin", "art", "pro", "blind", "noshot", "nolog", "noproj"].map(async (login) => [login, await auth.createUser({ login, name: login, password: `${login}-password-1` })] as const)),
    );
    const everything = [{ entityType: "*", ops: ["view", "create", "edit", "delete"] as const }];
    await perms.saveRole("crew", "Crew", everything);
    await perms.saveRole("finance", "Finance", everything, ["finance"]);
    // Finance holders with narrower rules: a project they may not see, a shot they may not see, no time logs.
    await perms.saveRole("blind", "Blind", [{ entityType: "time_log", ops: ["view"] }, { entityType: "project", ops: ["view"], where: { field: "code", op: "is", value: "other" } }], ["finance"]);
    await perms.saveRole("noshot", "No shot", [...["project", "task", "person", "time_log", "asset"].map((entityType) => ({ entityType, ops: ["view"] as const })), { entityType: "shot", ops: ["view"], where: { field: "code", op: "is_not", value: "sh020" } }], ["finance"]);
    await perms.saveRole("nolog", "No log", [{ entityType: "project", ops: ["view"] }, { entityType: "shot", ops: ["view"] }], ["finance"]);
    await perms.assignRole("crew", { userId: users.art!.id });
    await perms.assignRole("finance", { userId: users.fin!.id });
    await perms.assignRole("crew", { userId: users.pro!.id });
    await perms.saveRole("noproj", "No project", [{ entityType: "time_log", ops: ["view"] }], ["finance"]);
    for (const r of ["blind", "noshot", "nolog", "noproj"]) await perms.assignRole(r, { userId: users[r]!.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    tokens.admin = (await auth.login("admin", "admin-password"))!.token;
    for (const login of Object.keys(users)) tokens[login] = (await auth.login(login, `${login}-password-1`))!.token;

    const p = { type: "project", ref: "p" };
    const res = await app.inject({
      method: "POST",
      url: "/api/batch",
      headers: { authorization: `Bearer ${tokens.admin}` },
      payload: {
        ops: [
          { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon", budget: 1000 } },
          { op: "create", type: "project", ref: "q", fields: { name: "Empty", code: "empty" } },
          { op: "create", type: "person", ref: "a", fields: { name: "Ann" } },
          { op: "create", type: "person", ref: "b", fields: { name: "Bob" } },
          { op: "create", type: "shot", ref: "s1", fields: { project: p, code: "sh010", budget: 300 } },
          { op: "create", type: "shot", ref: "s2", fields: { project: p, code: "sh020", budget: 100 } },
          { op: "create", type: "shot", ref: "s3", fields: { project: p, code: "sh030", budget: 50 } },
          { op: "create", type: "task", ref: "t1", fields: { project: p, name: "comp", entity: { type: "shot", ref: "s1" } } },
          { op: "create", type: "task", ref: "t2", fields: { project: p, name: "comp", entity: { type: "shot", ref: "s2" } } },
          { op: "create", type: "asset", ref: "a1", fields: { project: p, code: "tree", fine_budget: 10.125 } },
          { op: "create", type: "task", ref: "tq", fields: { project: { type: "project", ref: "q" }, name: "stray" } },
        ],
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    for (const [i, k] of ["p", "q", "a", "b", "s1", "s2", "s3", "t1", "t2", "a1", "tq"].entries()) ids[k] = res.json().records[i].id;
    const rate = await app.inject({ method: "PUT", url: "/api/money/rates", headers: { authorization: `Bearer ${tokens.fin}` }, payload: { subject: { type: "person", id: ids.a }, effectiveFrom: "2026-01-01", cost: "100" } });
    assert.equal(rate.statusCode, 200, rate.body);
    const log = (task: string, person: string, date: string, duration: number, project = ids.p) => ({
      op: "create",
      type: "time_log",
      fields: { project: { type: "project", id: project }, task: { type: "task", id: ids[task] }, person: { type: "person", id: ids[person] }, date, duration },
    });
    const logs = await app.inject({
      method: "POST",
      url: "/api/batch",
      headers: { authorization: `Bearer ${tokens.art}` },
      payload: { ops: [log("t1", "a", "2026-03-02", 7200), log("t2", "a", "2026-03-04", 5400), log("t2", "a", "2026-03-17", 3600), log("t1", "b", "2026-03-03", 3600), log("tq", "a", "1900-01-01", 3600, ids.q), log("tq", "a", "2026-03-02", 3600, ids.q)] },
    });
    assert.equal(logs.statusCode, 200, logs.body);
    await new CostFollower({ pool: db.pool, schemas: new SchemaCache(db.pool, meta) }).runOnce();
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("budget, spent, remaining, burn, the time without a rate and the weekly series", async () => {
    const r = await call("fin", `/api/money/budget?project=${ids.p}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.project, { id: ids.p, name: "Moon" });
    assert.equal(r.body.configured, true);
    assert.equal(r.body.currency, "USD");
    assert.equal(r.body.decimals, 3, "the asset budget's precision");
    assert.deepEqual(r.body.total, { budget: 1000, spent: 450, remaining: 550, variance: -550, burn: 0.45, seconds: 19800, logs: 4 });
    assert.deepEqual(r.body.unrated, { logs: 1, seconds: 3600 }, "Bob has no rate");
    assert.equal(r.body.pending, 0);
    assert.deepEqual(r.body.weeks, [
      { week: "2026-03-02", cost: 350, cumulative: 350 },
      { week: "2026-03-09", cost: 0, cumulative: 350 },
      { week: "2026-03-16", cost: 100, cumulative: 450 },
    ]);
  });

  test("budgeted records, most over budget first, with records that have no logs", async () => {
    const r = await call("fin", `/api/money/budget?project=${ids.p}&type=shot`);
    assert.equal(r.status, 200);
    assert.equal(r.body.types.length, 1);
    const shots = r.body.types[0];
    assert.deepEqual([shots.type, shots.field, shots.truncated], ["shot", "budget", false]);
    assert.deepEqual(
      shots.rows.map((x: Record<string, unknown>) => [x.name, x.budget, x.spent, x.remaining, x.variance, x.burn, x.seconds]),
      [
        ["sh020", 100, 250, -150, 150, 2.5, 9000],
        ["sh030", 50, 0, 50, -50, 0, 0],
        ["sh010", 300, 200, 100, -100, 0.666666, 10800],
      ],
    );
  });

  test("a budget finer than the cost is not rounded", async () => {
    const r = await call("fin", `/api/money/budget?project=${ids.p}&type=asset`);
    assert.deepEqual(r.body.types[0].rows.map((x: Record<string, unknown>) => [x.name, x.budget, x.remaining]), [["tree", 10.125, 10.125]]);
  });

  test("a project without a budget is a report without budget figures; a stray date is not filled week by week", async () => {
    const r = await call("fin", `/api/money/budget?project=${ids.q}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.total, { budget: null, spent: 100, remaining: null, variance: null, burn: null, seconds: 7200, logs: 2 });
    assert.deepEqual(r.body.unrated, { logs: 1, seconds: 3600 }, "no rate in 1900");
    assert.deepEqual(r.body.weeks.map((w: { week: string }) => w.week), ["1900-01-01", "2026-03-02"]);
    assert.deepEqual(r.body.types[0].rows, []);
  });

  test("finance only, under the reader's rights", async () => {
    // Without the ability, or with it only in a project: refused without a figure.
    for (const who of ["art", "pro"]) {
      const r = await call(who, `/api/money/budget?project=${ids.p}`);
      assert.equal(r.status, 403, who);
      assert.ok(!JSON.stringify(r.body).includes("450"));
    }
    // A project the reader may not see does not exist for them.
    assert.equal((await call("blind", `/api/money/budget?project=${ids.p}`)).status, 404);
    assert.equal((await call("fin", "/api/money/budget?project=999999")).status, 404);
    assert.equal((await call("noproj", `/api/money/budget?project=${ids.p}`)).status, 404, "no project type in their view");
    // A shot the reader may not see is not a row; its spend stays in the project's total.
    const noshot = await call("noshot", `/api/money/budget?project=${ids.p}`);
    assert.equal(noshot.status, 200);
    assert.deepEqual(noshot.body.types[0].rows.map((x: { name: string }) => x.name), ["sh030", "sh010"]);
    assert.equal(noshot.body.total.spent, 450);
    // Without time logs in their view, money is not configured for them.
    const nolog = await call("nolog", `/api/money/budget?project=${ids.p}`);
    assert.equal(nolog.status, 200);
    assert.deepEqual([nolog.body.configured, nolog.body.total], [false, undefined]);
    // Only budgeted types.
    assert.equal((await call("fin", `/api/money/budget?project=${ids.p}&type=task`)).status, 400);
  });
});
