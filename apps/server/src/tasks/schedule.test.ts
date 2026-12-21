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
import { scheduleTask } from "./schedule.ts";
import { ConflictError } from "../data/write.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("task scheduling", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  let adminUser: Awaited<ReturnType<AuthService["createUser"]>>;
  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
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
    // The write starts after the walk: link a new dependent to d just then, from another connection.
    const pool = {
      query: db.pool.query.bind(db.pool),
      connect: async () => {
        if (!linked) {
          linked = true;
          const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "task", fields: { project: { type: "project", id: d.fields.project?.id ?? null }, name: "late", start: "2027-01-06", due: "2027-01-07", upstream_tasks: [{ type: "task", id: d.id }] } }] });
          assert.equal(r.status, 200, JSON.stringify(r.body));
        }
        return db.pool.connect();
      },
    } as unknown as typeof db.pool;
    const c = await get("c");
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: c.id, version: c.version, fields: { upstream_tasks: [{ type: "task", id: d.id }] } }] });
    await assert.rejects(scheduleTask(pool, schema, access, { id: d.id, version: d.version, end: "2027-01-06", shift: "dependents" }), ConflictError);
    assert.deepEqual(await dates("d"), [["2027-01-04", "2027-01-05"]], "nothing moved");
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
});
