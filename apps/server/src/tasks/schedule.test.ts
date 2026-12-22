// Moving a task on the Gantt (ADR-0059): its dates, and on request the tasks that wait for it, by the same amount, as
// one batch with undo and the caller's permissions.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { importSchema } from "../meta/transfer.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { STARTER_TASKS_MODEL } from "../setup/starter.ts";
import { pushPlan, scheduleTask, shiftAmounts } from "./schedule.ts";
import { NO_HOLIDAYS } from "@coreline/shared";
import { ConflictError } from "../data/write.ts";

const templates = new URL("../../../../templates/", import.meta.url);

test("shiftAmounts: a dependent moves by the largest amount among the tasks it waits for, through the walk", () => {
  // 1 (+2) and 2 (+5) → 3 → 4; 2 → 5; 6 (selected, -1) → 7; 8 waits for a task outside the walk and for 7.
  const moved = new Map([[1, 2], [2, 5], [6, -1]]);
  const out = shiftAmounts(moved, [
    { id: 3, upstream: [1, 2] },
    { id: 4, upstream: [3] },
    { id: 5, upstream: [2] },
    { id: 7, upstream: [6] },
    { id: 8, upstream: [99, 7] },
  ]);
  assert.deepEqual(Object.fromEntries(out), { 3: 5, 4: 5, 5: 5, 7: -1, 8: -1 });
  // Moving earlier: the least early amount keeps every wait.
  assert.deepEqual(Object.fromEntries(shiftAmounts(new Map([[1, -2], [2, -5]]), [{ id: 3, upstream: [1, 2] }])), { 3: -2 });
});

test("shiftAmounts: a link from the start moves by the start's amount (ADR-0075)", () => {
  // 1's start moved by 3 and its end by 0 (a resize of the start): 2 waits for its start, 3 for its end.
  const out = shiftAmounts(new Map([[1, { start: 3, end: 0 }]]), [
    { id: 2, upstream: [{ id: 1, from: "start" }] },
    { id: 3, upstream: [{ id: 1, from: "end" }] },
    { id: 4, upstream: [2, 3] },
  ]);
  assert.deepEqual(Object.fromEntries(out), { 2: 3, 3: 0, 4: 3 });
});

test("pushPlan: moves later only as far as the links need, in dependency order, never earlier", () => {
  // Whole days, no calendar: 1 moved to days 10..14. 2 waits finish-to-start (lag 0) and starts at 12: pushed to 15.
  // 3 waits for 2 with lag 0 at 30: room enough, stays. 4 waits start-to-start with lag 1 at 7: pushed to 11. Before
  // the move 1 ran 5..9 and every link held.
  const moved = new Map([[1, { start: 10, end: 14 }]]);
  const tasks = [
    { id: 3, span: { start: 30, end: 31 }, upstream: [{ id: 2, kind: "fs" as const, lag: 0 }] },
    { id: 2, span: { start: 12, end: 13 }, upstream: [{ id: 1, kind: "fs" as const, lag: 0 }] },
    { id: 4, span: { start: 7, end: 10 }, upstream: [{ id: 1, kind: "ss" as const, lag: 1 }] },
    { id: 5, span: { start: 20, end: 21 }, upstream: [{ id: 1, kind: "ff" as const, lag: 0 }] },
  ];
  const move = (t: (typeof tasks)[number], need: number) => ({ start: t.span.start + need, end: t.span.end + need });
  const out = pushPlan(moved, new Map([[1, { start: 5, end: 9 }]]), tasks, true, NO_HOLIDAYS, (t, need) => move(t as (typeof tasks)[number], need));
  assert.deepEqual(Object.fromEntries(out), { 2: { start: 15, end: 16 }, 4: { start: 11, end: 14 } });
  // A link that did not hold before the move is pushed only by what the move added: 6 overlaps 1 by two days on purpose.
  const before = new Map([[1, { start: 9, end: 13 }]]);
  const late = [{ id: 6, span: { start: 12, end: 13 }, upstream: [{ id: 1, kind: "fs" as const, lag: 0 }] }];
  const lmove = (t: (typeof late)[number], need: number) => ({ start: t.span.start + need, end: t.span.end + need });
  assert.equal(pushPlan(new Map([[1, { start: 8, end: 12 }]]), before, late, true, NO_HOLIDAYS, (t, n) => lmove(t as (typeof late)[number], n)).size, 0, "moved earlier: nothing");
  assert.deepEqual(Object.fromEntries(pushPlan(moved, before, late, true, NO_HOLIDAYS, (t, n) => lmove(t as (typeof late)[number], n))), { 6: { start: 13, end: 14 } }, "one day later: one day");
});

describe("task scheduling", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  let adminUser: Awaited<ReturnType<AuthService["createUser"]>>;
  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const get = async (name: string) => {
    const r = await call("admin", "POST", "/api/query", { type: "task", filter: { field: "id", op: "is", value: ids[name] } });
    return r.body.records[0] as { id: number; version: number; fields: Record<string, any> };
  };
  const dates = async (...names: string[]) => Promise.all(names.map(async (n) => [(await get(n)).fields.start, (await get(n)).fields.due]));
  const schedule = async (name: string, body: Record<string, unknown>, who = "admin") => call(who, "POST", "/api/tasks/schedule", { id: ids[name], version: (await get(name)).version, ...body });

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    adminUser = await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    // Ann sees every task but "hidden", and may edit every task but "locked".
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await perms.saveRole("scheduler", "Scheduler", [
      { entityType: "task", ops: ["view"], where: { field: "name", op: "is_not", value: "hidden" } },
      { entityType: "task", ops: ["edit"], where: { field: "name", op: "not_in", value: ["hidden", "locked"] } },
      ...["project", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await perms.assignRole("scheduler", { userId: ann.id });
    // Vic may move tasks but not edit their pauses (ADR-0071).
    const vic = await auth.createUser({ login: "vic", name: "Vic", password: "vic-password-1" });
    await perms.saveRole("mover", "Mover", [
      { entityType: "task", ops: ["view"] },
      { entityType: "task", ops: ["edit"], fields: { edit: ["start", "due"] } },
      ...["project", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await perms.assignRole("mover", { userId: vic.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["vic", "vic-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL })).status, 200);

    const p = { type: "project", ref: "p" };
    const task = (ref: string, start: string | null, due: string | null, up: string[] = []) => ({
      op: "create",
      type: "task",
      ref,
      fields: { project: p, name: ref, start, due, upstream_tasks: up.map((u) => ({ type: "task", ref: u })) },
    });
    // a → b → c, b → undated; d stands alone; a → locked; a → hidden → behind.
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        task("a", "2027-01-04", "2027-01-08"),
        task("b", "2027-01-11", "2027-01-15", ["a"]),
        task("c", "2027-01-18", "2027-01-20", ["b"]),
        task("undated", null, null, ["b"]),
        task("d", "2027-01-04", "2027-01-05"),
        task("locked", "2027-02-01", "2027-02-02"),
        task("hidden", "2027-03-01", "2027-03-02", ["a"]),
        task("behind", "2027-03-03", "2027-03-04", ["hidden"]),
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    for (const r of seeded.body.records.slice(1)) ids[r.fields.name] = r.id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("moves a task and, on request, every task that waits for it by the same amount; undo puts them back", async () => {
    const before = await dates("a", "b", "c", "undated", "d", "hidden", "behind");
    const r = await schedule("a", { start: "2027-01-07", end: "2027-01-11", shift: "dependents" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.shifted, 4, "b, c, hidden, behind; the undated task stays as it is");
    assert.deepEqual(await dates("a", "b", "c", "undated", "d", "hidden", "behind"), [
      ["2027-01-07", "2027-01-11"],
      ["2027-01-14", "2027-01-18"],
      ["2027-01-21", "2027-01-23"],
      [null, null],
      ["2027-01-04", "2027-01-05"],
      ["2027-03-04", "2027-03-05"],
      ["2027-03-06", "2027-03-07"],
    ]);
    assert.equal((await call("admin", "POST", "/api/undo", { tx: r.body.tx })).status, 200);
    assert.deepEqual(await dates("a", "b", "c", "undated", "d", "hidden", "behind"), before);
  });

  test("without shift only the task moves; moving the start alone moves nothing else", async () => {
    const plain = await schedule("b", { end: "2027-01-16" });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(plain.body.shifted, 0);
    assert.deepEqual(await dates("b", "c"), [["2027-01-11", "2027-01-16"], ["2027-01-18", "2027-01-20"]]);
    const resize = await schedule("b", { start: "2027-01-10", shift: "dependents" });
    assert.equal(resize.body.shifted, 0);
    assert.deepEqual(await dates("b", "c"), [["2027-01-10", "2027-01-16"], ["2027-01-18", "2027-01-20"]]);
    // Earlier works the same way.
    const back = await schedule("b", { start: "2027-01-11", end: "2027-01-15", shift: "dependents" });
    assert.equal(back.body.shifted, 1);
    assert.deepEqual(await dates("c"), [["2027-01-17", "2027-01-19"]]);
  });

  test("under the caller's permissions: hidden tasks are not followed, a locked dependent refuses the move", async () => {
    const r = await schedule("a", { end: "2027-01-09", shift: "dependents" }, "ann");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.shifted, 2, "b and c: hidden and the task behind it are not reached");
    assert.deepEqual(await dates("hidden", "behind"), [["2027-03-01", "2027-03-02"], ["2027-03-03", "2027-03-04"]]);
    assert.doesNotMatch(JSON.stringify(r.body), /hidden/);

    const locked = await get("locked");
    const c = await get("c");
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: locked.id, version: locked.version, fields: { upstream_tasks: [{ type: "task", id: c.id }] } }] });
    const refused = await schedule("a", { end: "2027-01-10", shift: "dependents" }, "ann");
    assert.equal(refused.status, 409, JSON.stringify(refused.body)); // as a batch answers for a record outside what the caller may edit
    assert.deepEqual(await dates("a"), [["2027-01-04", "2027-01-09"]], "nothing moved");
  });

  test("a task that starts waiting while the move is planned refuses it", async () => {
    const meta = new MetaService(db.pool);
    const schema = await meta.load();
    const access = await new PermissionService(db.pool).accessFor(adminUser as never, schema);
    const d = await get("d");
    let linked = false;
    // Between the first walk and the dependency lock, link a new dependent to d from another connection.
    const pool = {
      query: db.pool.query.bind(db.pool),
      connect: async () => {
        const client = await db.pool.connect();
        const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        (client as unknown as { query: unknown }).query = async (...a: unknown[]) => {
          if (!linked && typeof a[0] === "string" && a[0].includes("pg_advisory_xact_lock")) {
            linked = true;
            const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: { type: "project", id: d.fields.project?.id ?? null }, name: "late", start: "2027-01-06", due: "2027-01-07", upstream_tasks: [{ type: "task", id: d.id }] } }] });
            assert.equal(r.status, 200, JSON.stringify(r.body));
          }
          return query(...a);
        };
        const release = client.release.bind(client);
        client.release = (...a) => {
          (client as unknown as { query: unknown }).query = query;
          return release(...a);
        };
        return client;
      },
    } as unknown as typeof db.pool;
    const c = await get("c");
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: c.id, version: c.version, fields: { upstream_tasks: [{ type: "task", id: d.id }] } }] });
    await assert.rejects(scheduleTask(pool, schema, access, { id: d.id, version: d.version, end: "2027-01-06", shift: "dependents" }), ConflictError);
    assert.ok(linked);
    assert.deepEqual(await dates("d"), [["2027-01-04", "2027-01-05"]], "nothing moved");
    // Put c back behind b for the tests after this one.
    const c2 = await get("c");
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: c2.id, version: c2.version, fields: { upstream_tasks: [{ type: "task", id: ids.b }] } }] });
  });

  test("several tasks move together as one batch; dependents move by the largest amount; a selected dependent keeps its own move", async () => {
    // m1 → x, m2 → x → y; m2 → z. m1 and m2 move by different amounts; z is selected too and keeps its own move.
    const project = (await get("a")).fields.project;
    const t = (ref: string, start: string, due: string, up: string[] = []) => ({ op: "create", type: "task", ref, fields: { project, name: ref, start, due, upstream_tasks: up.map((u) => ({ type: "task", ref: u })) } });
    const made = await call("admin", "POST", "/api/batch", {
      ops: [t("m1", "2027-05-03", "2027-05-04"), t("m2", "2027-05-03", "2027-05-04"), t("x", "2027-05-10", "2027-05-11", ["m1", "m2"]), t("y", "2027-05-12", "2027-05-13", ["x"]), t("z", "2027-05-12", "2027-05-12", ["m2"])],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    for (const r of made.body.records) ids[r.fields.name] = r.id;
    const v = async (n: string) => ({ id: ids[n], version: (await get(n)).version });
    const before = await dates("m1", "m2", "x", "y", "z");
    const r = await call("admin", "POST", "/api/tasks/schedule", {
      moves: [
        { ...(await v("m1")), start: "2027-05-05", end: "2027-05-06" },
        { ...(await v("m2")), start: "2027-05-06", end: "2027-05-07" },
        { ...(await v("z")), start: "2027-05-11", end: "2027-05-11" },
      ],
      shift: "dependents",
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.shifted, 2, "x and y");
    assert.deepEqual(r.body.records.map((x: { id: number }) => x.id), [ids.m1, ids.m2, ids.z]);
    assert.deepEqual(await dates("m1", "m2", "x", "y", "z"), [
      ["2027-05-05", "2027-05-06"],
      ["2027-05-06", "2027-05-07"],
      ["2027-05-13", "2027-05-14"],
      ["2027-05-15", "2027-05-16"],
      ["2027-05-11", "2027-05-11"],
    ]);
    // One undo takes the whole move back.
    assert.equal((await call("admin", "POST", "/api/undo", { tx: r.body.tx })).status, 200);
    assert.deepEqual(await dates("m1", "m2", "x", "y", "z"), before);
    // Earlier: the dependent moves by the least early amount, so it still waits for both.
    const back = await call("admin", "POST", "/api/tasks/schedule", {
      moves: [
        { ...(await v("m1")), start: "2027-05-01", end: "2027-05-02" },
        { ...(await v("m2")), start: "2027-04-30", end: "2027-05-01" },
      ],
      shift: "dependents",
    });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.deepEqual(await dates("x", "z"), [["2027-05-08", "2027-05-09"], ["2027-05-09", "2027-05-09"]]);
    // Bad requests: a task twice, both forms, neither, a stale version (nothing moves).
    const m1 = await v("m1");
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { moves: [{ ...m1, end: "2027-05-03" }, { ...m1, end: "2027-05-04" }] })).status, 400);
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { ...m1, end: "2027-05-03", moves: [{ ...m1, end: "2027-05-03" }] })).status, 400);
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { shift: "none" })).status, 400);
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { moves: [] })).status, 400);
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { moves: [{ ...m1, end: "2027-05-03" }], start: "2027-05-01" })).status, 400);
    const stale = await call("admin", "POST", "/api/tasks/schedule", { moves: [{ ...m1, end: "2027-05-03" }, { ...(await v("m2")), version: 1, end: "2027-05-03" }] });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.deepEqual(await dates("m1"), [["2027-05-01", "2027-05-02"]], "nothing moved");
  });

  test("moves under the caller's permissions: a task they may not edit refuses the whole move", async () => {
    const d = await get("d");
    const locked = await get("locked");
    const r = await call("ann", "POST", "/api/tasks/schedule", { moves: [{ id: d.id, version: d.version, end: "2027-01-06" }, { id: locked.id, version: locked.version, end: "2027-02-03" }] });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.deepEqual(await dates("d", "locked"), [["2027-01-04", "2027-01-05"], ["2027-02-01", "2027-02-02"]]);
    const hidden = await get("hidden");
    const h = await call("ann", "POST", "/api/tasks/schedule", { moves: [{ id: d.id, version: d.version, end: "2027-01-06" }, { id: hidden.id, version: hidden.version, end: "2027-03-03" }] });
    assert.equal(h.status, 409);
    assert.doesNotMatch(JSON.stringify(h.body), /2027-03/, "nothing of the hidden task is told");
    // Updates written together keep every check of a single one: an update that leaves what the caller may edit,
    // and a field the caller may not edit, are refused with their operation named.
    const b = await get("b");
    const out = await call("ann", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: d.id, version: d.version, fields: { bid: 2 } }, { op: "update", type: "task", id: b.id, version: b.version, fields: { name: "locked" } }] });
    assert.equal(out.status, 403, JSON.stringify(out.body));
    assert.match(out.body.error.message, /operation 1: the result is outside what you may edit/);
    const field = await call("vic", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: d.id, version: d.version, fields: { due: "2027-01-06" } }, { op: "update", type: "task", id: b.id, version: b.version, fields: { name: "b2" } }] });
    assert.equal(field.status, 403, JSON.stringify(field.body));
    assert.match(field.body.error.message, /operation 1: field "name" is not editable/);
    assert.deepEqual(await dates("d"), [["2027-01-04", "2027-01-05"]]);
    assert.equal((await get("b")).fields.name, "b");
  });

  test("split tasks: pauses are written with the dates, follow a move, stay on a resize and move with dependents", async () => {
    const made = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "task", ref: "s", fields: { project: (await get("a")).fields.project, name: "split", start: "2027-04-05", due: "2027-04-09" } },
        { op: "create", type: "task", ref: "w", fields: { project: (await get("a")).fields.project, name: "waits", start: "2027-04-12", due: "2027-04-20", pauses: [{ from: "2027-04-14", to: "2027-04-15" }], upstream_tasks: [{ type: "task", ref: "s" }] } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    ids.split = made.body.records[0].id;
    ids.waits = made.body.records[1].id;
    const pausesOf = async (n: string) => (await get(n)).fields.pauses ?? null;
    // A split: a day's pause, the end one day later, and the waiting task (with its own pauses) one day later too.
    const split = await schedule("split", { end: "2027-04-10", pauses: [{ from: "2027-04-07", to: "2027-04-07" }], shift: "dependents" });
    assert.equal(split.status, 200, JSON.stringify(split.body));
    assert.equal(split.body.shifted, 1);
    assert.deepEqual(await pausesOf("split"), [{ from: "2027-04-07", to: "2027-04-07" }]);
    assert.deepEqual(await dates("waits"), [["2027-04-13", "2027-04-21"]]);
    assert.deepEqual(await pausesOf("waits"), [{ from: "2027-04-15", to: "2027-04-16" }]);
    // A move takes the pauses along.
    const moved = await schedule("split", { start: "2027-04-06", end: "2027-04-11" });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(await pausesOf("split"), [{ from: "2027-04-08", to: "2027-04-08" }]);
    // A resize leaves them on their days; one no longer inside is dropped.
    await schedule("split", { end: "2027-04-12" });
    assert.deepEqual(await pausesOf("split"), [{ from: "2027-04-08", to: "2027-04-08" }]);
    await schedule("split", { end: "2027-04-08" });
    assert.equal(await pausesOf("split"), null);
    // Pauses are fitted inside the dates, and undo puts them back.
    const fitted = await schedule("split", { start: "2027-04-06", end: "2027-04-12", pauses: [{ from: "2027-04-01", to: "2027-04-07" }, { from: "2027-04-12", to: "2027-04-13" }] });
    assert.equal(fitted.status, 200, JSON.stringify(fitted.body));
    assert.deepEqual(await pausesOf("split"), [{ from: "2027-04-07", to: "2027-04-07" }]);
    assert.equal((await call("admin", "POST", "/api/undo", { tx: fitted.body.tx })).status, 200);
    assert.equal(await pausesOf("split"), null);
    // Bad pauses are refused, not dropped.
    for (const bad of [[{ from: "2027-04-08", till: "2027-04-09" }], [{ from: "2027-04-09", to: "2027-04-08" }], [{ from: "2027-02-30", to: "2027-03-01" }], "x"]) {
      assert.equal((await schedule("split", { pauses: bad })).status, 400, JSON.stringify(bad));
    }
    // Who may move a task but not edit its pauses moves it: the pauses stay on their days. Writing them is refused.
    assert.equal((await schedule("split", { start: "2027-04-06", end: "2027-04-12", pauses: [{ from: "2027-04-08", to: "2027-04-08" }] })).status, 200);
    const byVic = await schedule("split", { start: "2027-04-07", end: "2027-04-13", shift: "dependents" }, "vic");
    assert.equal(byVic.status, 200, JSON.stringify(byVic.body));
    assert.deepEqual(await pausesOf("split"), [{ from: "2027-04-08", to: "2027-04-08" }]);
    assert.deepEqual(await pausesOf("waits"), [{ from: "2027-04-15", to: "2027-04-16" }], "the dependent's pauses stay too");
    assert.equal((await schedule("split", { end: "2027-04-14" }, "vic")).status, 200, "a resize that keeps the pauses names no pauses");
    assert.equal((await schedule("split", { pauses: null }, "vic")).status, 403);
    // Without the pauses field in the model, pauses are refused.
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": { ...STARTER_TASKS_MODEL, pauses: null } })).status, 200);
    try {
      assert.equal((await schedule("split", { pauses: null })).status, 400);
    } finally {
      await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL });
    }
  });

  test("working days: dependents shift by working days from their own dates, keeping their working days", async () => {
    const project = (await get("a")).fields.project;
    // x (Mon–Fri) → y (Mon–Wed) → z (split: Thu–Sun, pause Mon, Tue–Wed); x → q (a start only, a Monday).
    const made = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "task", ref: "x", fields: { project, name: "wx", start: "2027-05-03", due: "2027-05-07" } },
        { op: "create", type: "task", ref: "y", fields: { project, name: "wy", start: "2027-05-10", due: "2027-05-12", upstream_tasks: [{ type: "task", ref: "x" }] } },
        { op: "create", type: "task", ref: "z", fields: { project, name: "wz", start: "2027-05-13", due: "2027-05-19", pauses: [{ from: "2027-05-17", to: "2027-05-17" }], upstream_tasks: [{ type: "task", ref: "y" }] } },
        { op: "create", type: "task", ref: "q", fields: { project, name: "wq", start: "2027-05-10", due: null, upstream_tasks: [{ type: "task", ref: "x" }] } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    for (const [i, n] of ["wx", "wy", "wz", "wq"].entries()) ids[n] = made.body.records[i].id;
    // x one working day later: Tue–Mon. Its end passed one working day (Friday to Monday).
    const r = await schedule("wx", { start: "2027-05-04", end: "2027-05-10", shift: "dependents", days: "working" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.shifted, 3);
    assert.deepEqual(await dates("wx", "wy", "wz", "wq"), [
      ["2027-05-04", "2027-05-10"],
      ["2027-05-11", "2027-05-13"],
      // Each segment keeps its two working days: Fri–Mon, then Wed–Thu.
      ["2027-05-14", "2027-05-20"],
      ["2027-05-11", null],
    ]);
    assert.deepEqual((await get("wz")).fields.pauses, [{ from: "2027-05-18", to: "2027-05-18" }]);
    // The same move in calendar days would have shifted them by three days.
    assert.equal((await call("admin", "POST", "/api/undo", { tx: r.body.tx })).status, 200);
    const cal = await schedule("wx", { start: "2027-05-04", end: "2027-05-10", shift: "dependents" });
    assert.equal(cal.status, 200, JSON.stringify(cal.body));
    assert.deepEqual(await dates("wy"), [["2027-05-13", "2027-05-15"]]);
    assert.equal((await call("admin", "POST", "/api/undo", { tx: cal.body.tx })).status, 200);
    // A split task moved by working days without naming its pauses takes them along segment by segment.
    // Two working days later: Mon–Tue, pause Wed, Thu–Fri (in calendar days the pause would stay on the 17th, the new start).
    const z = await schedule("wz", { start: "2027-05-17", end: "2027-05-21", days: "working" });
    assert.equal(z.status, 200, JSON.stringify(z.body));
    assert.deepEqual((await get("wz")).fields.pauses, [{ from: "2027-05-19", to: "2027-05-19" }]);
    // Several moved together, earlier: x and y back by one working day; y's own move wins over the shift from x.
    const both = await call("admin", "POST", "/api/tasks/schedule", {
      moves: [
        { id: ids.wx, version: (await get("wx")).version, start: "2027-04-30", end: "2027-05-06" },
        { id: ids.wy, version: (await get("wy")).version, start: "2027-05-07", end: "2027-05-11" },
      ],
      shift: "dependents",
      days: "working",
    });
    assert.equal(both.status, 200, JSON.stringify(both.body));
    assert.deepEqual(await dates("wx", "wy", "wq"), [
      ["2027-04-30", "2027-05-06"],
      ["2027-05-07", "2027-05-11"],
      ["2027-05-07", null],
    ]);
    // z waits for y, whose end went one working day earlier (Wed to Tue).
    assert.deepEqual(await dates("wz"), [["2027-05-14", "2027-05-20"]]);
    // Its segments Fri–Mon and Wed–Thu.
    assert.deepEqual((await get("wz")).fields.pauses, [{ from: "2027-05-18", to: "2027-05-18" }]);
    assert.equal((await schedule("wx", { end: "2027-05-07", days: "weekdays" })).status, 400);
    // Studio holidays are not working days (ADR-0071 amendment "holidays"): with Monday the 17th off, z's first segment
    // (Fri–Mon) moved one working day starts on Tuesday, not Monday.
    assert.equal((await call("admin", "POST", "/api/calendar/holidays", { date: "2027-05-17", name: "Studio day" })).status, 200);
    try {
      const h = await schedule("wy", { end: "2027-05-12", shift: "dependents", days: "working" });
      assert.equal(h.status, 200, JSON.stringify(h.body));
      assert.deepEqual(await dates("wy", "wz"), [["2027-05-07", "2027-05-12"], ["2027-05-18", "2027-05-21"]]);
    } finally {
      assert.equal((await call("admin", "DELETE", "/api/calendar/holidays/2027-05-17")).status, 200);
    }
  });

  test("bad requests", async () => {
    const a = await get("a");
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { id: a.id, version: a.version - 1, end: "2027-01-10" })).status, 409);
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { id: a.id, version: a.version })).status, 400, "nothing to change");
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { id: a.id, version: a.version, end: "soon" })).status, 400);
    assert.equal((await call("admin", "POST", "/api/tasks/schedule", { id: 999999, version: 1, end: "2027-01-10" })).status, 409, "as a batch answers for a missing record");
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": { ...STARTER_TASKS_MODEL, end: null, pauses: null } })).status, 200);
    try {
      assert.equal((await call("admin", "POST", "/api/tasks/schedule", { id: a.id, version: a.version, start: "2027-01-05" })).status, 400);
    } finally {
      await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL });
    }
  });

  test("dependency types and lag (ADR-0075): links from the start follow the start; push moves only as far as needed", async () => {
    const h = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: { type: "project", id: (await get("a")).fields.project.id }, name: "hub", start: "2027-04-05", due: "2027-04-09" } }] });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const hub = h.body.records[0].id as number;
    ids.hub = hub;
    const p = (await get("a")).fields.project;
    const waiting = (name: string, start: string, due: string, kind: string, lag: number, on = hub) => ({
      op: "create",
      type: "task",
      fields: { project: p, name, start, due, upstream_tasks: [{ type: "task", id: on }], dependency_terms: [{ id: on, kind, lag }] },
    });
    // Monday 5 to Friday 9 April 2027. Each waiting task's link holds with no slack, except "slack".
    const made = await call("admin", "POST", "/api/batch", {
      ops: [
        waiting("ss", "2027-04-07", "2027-04-08", "ss", 2),
        waiting("ff", "2027-04-06", "2027-04-09", "ff", 0),
        waiting("fs", "2027-04-14", "2027-04-15", "fs", 2),
        waiting("sf", "2027-04-01", "2027-04-04", "sf", 0),
        waiting("slack", "2027-05-03", "2027-05-04", "fs", 0),
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    for (const r of made.body.records) ids[r.fields.name] = r.id;
    // A finish-to-start link with a lag is kept (only plain ones are dropped).
    assert.equal((await get("fs")).fields.dependency_terms[0].kind, "fs");
    const chain = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: p, name: "after_fs", start: "2027-04-16", due: "2027-04-16", upstream_tasks: [{ type: "task", id: ids.fs }] } }] });
    ids.after_fs = chain.body.records[0].id;

    // A resize of the start moves the tasks tied to the start (start-to-start, start-to-finish), not those tied to the end.
    const resize = await schedule("hub", { start: "2027-04-06", shift: "dependents" });
    assert.equal(resize.status, 200, JSON.stringify(resize.body));
    assert.equal(resize.body.shifted, 2);
    assert.deepEqual(await dates("ss", "sf", "ff", "fs"), [["2027-04-08", "2027-04-09"], ["2027-04-02", "2027-04-05"], ["2027-04-06", "2027-04-09"], ["2027-04-14", "2027-04-15"]]);
    assert.equal((await call("admin", "POST", "/api/undo", { tx: resize.body.tx })).status, 200);

    // Push a week later in working days: each moves to the first working position its link allows; "slack" stays.
    const push = await schedule("hub", { start: "2027-04-12", end: "2027-04-16", shift: "push", days: "working" });
    assert.equal(push.status, 200, JSON.stringify(push.body));
    const [ss, ff, fs, sf, slack, afterFs] = await dates("ss", "ff", "fs", "sf", "slack", "after_fs");
    assert.deepEqual(ss, ["2027-04-14", "2027-04-15"], "start on or after the second working day from Monday 12");
    assert.deepEqual(ff, ["2027-04-13", "2027-04-16"], "end on or after Friday 16");
    assert.deepEqual(fs, ["2027-04-21", "2027-04-22"], "start after Tuesday 20, two working days after Friday 16");
    assert.ok(sf![1]! >= "2027-04-11", `start-to-finish ends no earlier than the day before Monday 12: ${sf}`);
    assert.deepEqual(slack, ["2027-05-03", "2027-05-04"]);
    assert.deepEqual(afterFs, ["2027-04-23", "2027-04-23"], "pushed by the task it waits for");
    assert.equal(push.body.shifted, 5);

    // Moving earlier pushes nothing.
    const back = await schedule("hub", { start: "2027-04-05", end: "2027-04-09", shift: "push" });
    assert.equal(back.body.shifted, 0);
    assert.deepEqual(await dates("fs"), [["2027-04-21", "2027-04-22"]]);

    // A link removed from the dependency list alone (as the table does) takes its terms along in the same update.
    const ssTask = await get("ss");
    const pruned = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: ssTask.id, version: ssTask.version, fields: { upstream_tasks: [] } }] });
    assert.equal(pruned.status, 200, JSON.stringify(pruned.body));
    assert.equal((await get("ss")).fields.dependency_terms ?? null, null);
    // A bad kind is refused as the field type checks it.
    const bad = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: ids.fs, version: (await get("fs")).version, fields: { dependency_terms: [{ id: hub, kind: "xx", lag: 0 }] } }] });
    assert.equal(bad.status, 400);
  });

  test("milestones (ADR-0075): one date on every write path; moves and pushes follow the date; hidden boxes are plain", async () => {
    const p = (await get("a")).fields.project;
    const made = await call("admin", "POST", "/api/batch", {
      ops: [
        // Created as a milestone with two dates: its end is its date.
        { op: "create", type: "task", ref: "m1", fields: { project: p, name: "m1", start: "2027-06-01", due: "2027-06-04", milestone: true } },
        { op: "create", type: "task", fields: { project: p, name: "after_m1", start: "2027-06-07", due: "2027-06-08", upstream_tasks: [{ type: "task", ref: "m1" }] } },
        { op: "create", type: "task", fields: { project: p, name: "to_convert", start: "2027-06-07", due: "2027-06-10" } },
        { op: "create", type: "task", fields: { project: p, name: "only_start", start: "2027-06-21", due: null } },
      ],
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    for (const r of made.body.records) ids[r.fields.name] = r.id;
    assert.deepEqual(await dates("m1"), [["2027-06-04", "2027-06-04"]]);

    // Checking the box alone makes a milestone on the task's end; undo gives the dates back.
    const t = await get("to_convert");
    const convert = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: t.id, version: t.version, fields: { milestone: true } }] });
    assert.equal(convert.status, 200, JSON.stringify(convert.body));
    assert.deepEqual(await dates("to_convert"), [["2027-06-10", "2027-06-10"]]);
    assert.equal((await call("admin", "POST", "/api/undo", { tx: convert.body.seq.first })).status, 200);
    assert.deepEqual(await dates("to_convert"), [["2027-06-07", "2027-06-10"]]);
    assert.equal((await get("to_convert")).fields.milestone, false);
    // A task with only a start becomes a milestone on it.
    const os = await get("only_start");
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: os.id, version: os.version, fields: { milestone: true } }] });
    assert.deepEqual(await dates("only_start"), [["2027-06-21", "2027-06-21"]]);

    // A table edit of a milestone's start moves the milestone; unchecking the box changes no date.
    const m = await get("m1");
    const edit = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: m.id, version: m.version, fields: { start: "2027-06-03" } }] });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    assert.deepEqual(await dates("m1"), [["2027-06-03", "2027-06-03"]]);

    // A push from a moved milestone: the end alone is sent, start follows, the task waiting for it is pushed.
    const push = await schedule("m1", { end: "2027-06-09", shift: "push" });
    assert.equal(push.status, 200, JSON.stringify(push.body));
    assert.deepEqual(await dates("m1", "after_m1"), [["2027-06-09", "2027-06-09"], ["2027-06-10", "2027-06-11"]]);
    assert.equal(push.body.shifted, 1);
    // Keeping gaps: a move by its start moves it and its dependents by the same days.
    const keep = await schedule("m1", { start: "2027-06-11", shift: "dependents" });
    assert.equal(keep.status, 200, JSON.stringify(keep.body));
    assert.deepEqual(await dates("m1", "after_m1"), [["2027-06-11", "2027-06-11"], ["2027-06-12", "2027-06-13"]]);

    // A split task made a milestone loses its pauses in the same update.
    const sp = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: p, name: "split_m", start: "2027-07-05", due: "2027-07-16", pauses: [{ from: "2027-07-08", to: "2027-07-09" }] } }] });
    const spr = sp.body.records[0];
    ids.split_m = spr.id;
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: spr.id, version: spr.version, fields: { milestone: true } }] });
    const spNow = (await call("admin", "POST", "/api/query", { type: "task", filter: { field: "id", op: "is", value: spr.id } })).body.records[0].fields;
    assert.deepEqual([spNow.start, spNow.due, spNow.pauses], ["2027-07-16", "2027-07-16", null]);

    // A caller who may edit the end only moves a milestone's end, as a task's: no start is written for them.
    const endOnly = await new AuthService(db.pool).createUser({ login: "endonly", name: "End only", password: "endonly-password-1" });
    await new PermissionService(db.pool).saveRole("endonly", "End only", [
      { entityType: "task", ops: ["view"] },
      { entityType: "task", ops: ["edit"], fields: { edit: ["due"] } },
      ...["project", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await new PermissionService(db.pool).assignRole("endonly", { userId: endOnly.id });
    tokens.endonly = (await new AuthService(db.pool).login("endonly", "endonly-password-1"))!.token;
    const byEnd = await schedule("split_m", { end: "2027-07-19" }, "endonly");
    assert.equal(byEnd.status, 200, JSON.stringify(byEnd.body));
    const seNow = (await call("admin", "POST", "/api/query", { type: "task", filter: { field: "id", op: "is", value: spr.id } })).body.records[0].fields;
    assert.deepEqual([seNow.start, seNow.due], ["2027-07-16", "2027-07-19"]);

    // A writer who may not see the box gets no alignment: their move writes the dates they send.
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    const noBox = await auth.createUser({ login: "nobox", name: "No box", password: "nobox-password-1" });
    const taskFields = ["name", "start", "due", "upstream_tasks", "project"];
    await perms.saveRole("nobox", "No box", [
      { entityType: "task", ops: ["view", "edit"], fields: { view: taskFields, edit: ["start", "due"] } },
      ...["project", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await perms.assignRole("nobox", { userId: noBox.id });
    tokens.nobox = (await auth.login("nobox", "nobox-password-1"))!.token;
    const plain = await schedule("m1", { start: "2027-06-10", end: "2027-06-12" }, "nobox");
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal("milestone" in plain.body.record.fields, false, "the box is not in the response");
    assert.deepEqual(await dates("m1"), [["2027-06-10", "2027-06-12"]]);
    // The next aligned write puts it back on one date (its end).
    const back = await schedule("m1", { end: "2027-06-14" });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.deepEqual(await dates("m1"), [["2027-06-14", "2027-06-14"]]);
  });
});
