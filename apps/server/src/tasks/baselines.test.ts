// Gantt baselines (ADR-0082): a snapshot of a project's dated tasks with the journal seq, read through the reader's rows
// and fields, taken and deleted by those who may edit both dates, journaled, and cleaned up by the trash purge.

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
import { MAX_BASELINES } from "./baselines.ts";

const templates = new URL("../../../../templates/", import.meta.url);

describe("baselines", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const versions: Record<string, number> = {};
  let project = 0;
  let other = 0;
  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const name = (id: number) => Object.keys(ids).find((k) => ids[k] === id) ?? `#${id}`;
  const entries = async (who: string, id: number, body: unknown) => {
    const r = await call(who, "POST", `/api/baselines/${id}/tasks`, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { entries: Array<{ id: number; start: string | null; end: string | null }>; next: number | null };
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    // Ann sees every task but "hidden", and edits nothing.
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await perms.saveRole("viewer", "Viewer", [
      { entityType: "task", ops: ["view"], where: { field: "name", op: "is_not", value: "hidden" } },
      ...["project", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await perms.assignRole("viewer", { userId: ann.id });
    // Una sees the start but not the due date.
    const una = await auth.createUser({ login: "una", name: "Una", password: "una-password-1" });
    await perms.saveRole("nodue", "No due", [{ entityType: "task", ops: ["view"], fields: { view: ["name", "project", "start"] } }, { entityType: "project", ops: ["view"] }]);
    await perms.assignRole("nodue", { userId: una.id });
    // Pam plans: edits both dates, but only in the first project (assigned below); Sid edits the start only.
    const pam = await auth.createUser({ login: "pam", name: "Pam", password: "pam-password-1" });
    await perms.saveRole("planner", "Planner", [{ entityType: "task", ops: ["view", "edit"], fields: { edit: ["start", "due"] } }, { entityType: "project", ops: ["view"] }]);
    const sid = await auth.createUser({ login: "sid", name: "Sid", password: "sid-password-1" });
    await perms.saveRole("starter", "Starter", [{ entityType: "task", ops: ["view", "edit"], fields: { edit: ["start"] } }, { entityType: "project", ops: ["view"] }]);
    await perms.assignRole("starter", { userId: sid.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [
      ["admin", "admin-password"],
      ["ann", "ann-password-1"],
      ["una", "una-password-1"],
      ["pam", "pam-password-1"],
      ["sid", "sid-password-1"],
    ] as const)
      tokens[who] = (await auth.login(who, pw))!.token;
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL })).status, 200);
    const task = (ref: string, start: string | null, due: string | null, p = "p") => ({ op: "create", type: "task", ref, fields: { project: { type: "project", ref: p }, name: ref, start, due } });
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "project", ref: "q", fields: { name: "Sun", code: "sun" } },
        task("a", "2027-01-04", "2027-01-08"),
        task("b", "2027-01-11", null),
        task("undated", null, null),
        task("hidden", "2027-01-25", "2027-01-26"),
        task("gone", "2027-02-01", "2027-02-02"),
        task("x", "2027-01-04", "2027-12-31", "q"),
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    project = seeded.body.records[0].id;
    other = seeded.body.records[1].id;
    for (const r of seeded.body.records.slice(2)) {
      ids[r.fields.name] = r.id;
      versions[r.fields.name] = r.version;
    }
    await perms.assignRole("planner", { userId: pam.id }, project);
    // Pam sees every project and task, so the other project answers 403, not 404.
    await perms.saveRole("browser", "Browser", [{ entityType: "task", ops: ["view"] }, { entityType: "project", ops: ["view"] }]);
    await perms.assignRole("browser", { userId: pam.id });
  });

  after(async () => {
    await app?.close();
    await db?.drop();
  });

  test("taking one stores every dated live task with the last committed seq, and journals it", async () => {
    const before = Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);
    const r = await call("admin", "POST", "/api/baselines", { project, name: "Bid" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.name, "Bid");
    assert.equal(r.body.tasks, 4, "a, b, hidden, gone: not the undated task, not the other project's");
    assert.equal(r.body.seq, before);
    assert.deepEqual(r.body.start, { field: "start", type: "date" });
    assert.deepEqual(r.body.end, { field: "due", type: "date" });
    const ev = (await db.pool.query("SELECT seq, op, project_id, changes FROM events WHERE entity_type = '_baseline' AND entity_id = $1", [r.body.id])).rows;
    assert.equal(ev.length, 1);
    assert.equal(ev[0].op, "create");
    assert.equal(Number(ev[0].seq), before + 1);
    assert.equal(Number(ev[0].project_id), project);
    assert.deepEqual(ev[0].changes.baseline[1], { name: "Bid", type: "task", project, start: "start", end: "due", tasks: 4, seq: before });
    assert.equal(JSON.stringify(ev[0].changes).includes("2027"), false, "no dates in the event");

    const all = await entries("admin", r.body.id, { ids: [ids.a, ids.b, ids.undated, ids.x] });
    assert.deepEqual(
      all.entries.map((e) => [name(e.id), e.start, e.end]).sort(),
      [
        ["a", "2027-01-04", "2027-01-08"],
        ["b", "2027-01-11", null],
      ],
    );
    await call("admin", "DELETE", `/api/baselines/${r.body.id}`);
  });

  test("a baseline keeps the dates it was taken with", async () => {
    const r = await call("admin", "POST", "/api/baselines", { project, name: "Before the move" });
    const moved = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: ids.a, version: versions.a, fields: { start: "2027-01-06", due: "2027-01-12" } }] });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    versions.a = moved.body.records[0].version;
    const read = await entries("admin", r.body.id, { ids: [ids.a] });
    assert.deepEqual(read.entries, [{ id: ids.a, start: "2027-01-04", end: "2027-01-08" }]);
    await call("admin", "DELETE", `/api/baselines/${r.body.id}`);
  });

  test("reads go through the reader's rows and fields", async () => {
    const r = await call("admin", "POST", "/api/baselines", { project, name: "Shared" });
    const id = r.body.id as number;
    // Ann does not see "hidden": not returned, not counted.
    const seen = await entries("ann", id, { ids: [ids.a, ids.hidden] });
    assert.deepEqual(seen.entries.map((e) => name(e.id)), ["a"]);
    const shown = await call("ann", "GET", `/api/baselines/${id}`);
    assert.equal(shown.status, 200);
    assert.equal(shown.body.tasks, 3);
    const listed = await call("ann", "GET", `/api/baselines?project=${project}`);
    assert.deepEqual(listed.body.baselines.map((b: { name: string }) => b.name), ["Shared"]);
    assert.equal("tasks" in listed.body.baselines[0], false, "the list counts nothing a reader could not see");
    // Paged by task id.
    const first = await entries("ann", id, { limit: 2 });
    assert.equal(first.entries.length, 2);
    assert.notEqual(first.next, null);
    const rest = await entries("ann", id, { after: first.next, limit: 2 });
    assert.equal(rest.next, null);
    assert.deepEqual([...first.entries, ...rest.entries].map((e) => name(e.id)).sort(), ["a", "b", "gone"]);
    // Una may not see the due date: no baseline dates at all.
    assert.equal((await call("una", "POST", `/api/baselines/${id}/tasks`, { ids: [ids.a] })).status, 400);
    assert.equal((await call("una", "GET", `/api/baselines/${id}`)).status, 400);
    // Another project's id does not reach it through a project the reader may not see.
    assert.equal((await call("admin", "GET", `/api/baselines?project=${other}`)).body.baselines.length, 0);
    await call("admin", "DELETE", `/api/baselines/${id}`);
  });

  test("only readers who may edit both dates in the project take or delete baselines", async () => {
    assert.equal((await call("ann", "POST", "/api/baselines", { project, name: "No" })).status, 403);
    assert.equal((await call("sid", "POST", "/api/baselines", { project, name: "No" })).status, 403, "the start only is not enough");
    assert.equal((await call("pam", "POST", "/api/baselines", { project: other, name: "No" })).status, 403, "her role is in the first project only");
    const made = await call("pam", "POST", "/api/baselines", { project, name: "Pam's" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.createdBy.name, "Pam");
    assert.equal((await call("ann", "DELETE", `/api/baselines/${made.body.id}`)).status, 403);
    assert.equal((await call("pam", "DELETE", `/api/baselines/${made.body.id}`)).status, 200);
    const ev = (await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_baseline' AND entity_id = $1 ORDER BY seq", [made.body.id])).rows;
    assert.deepEqual(ev.map((e) => e.op), ["create", "delete"]);
    assert.equal(ev[1].changes.baseline[1], null);
    assert.equal((await call("pam", "GET", `/api/baselines/${made.body.id}`)).status, 404);
    assert.equal(Number((await db.pool.query("SELECT count(*) FROM baseline_tasks WHERE baseline_id = $1", [made.body.id])).rows[0].count), 0);
    // A project is required for a project-scoped task type; names are checked.
    assert.equal((await call("admin", "POST", "/api/baselines", { name: "No project" })).status, 400);
    assert.equal((await call("admin", "POST", "/api/baselines", { project, name: "   " })).status, 400);
  });

  test(`at most ${MAX_BASELINES} per project`, async () => {
    const made: number[] = [];
    for (let i = 0; i < MAX_BASELINES; i++) {
      const r = await call("admin", "POST", "/api/baselines", { project, name: `B${i}` });
      assert.equal(r.status, 201);
      made.push(r.body.id);
    }
    assert.equal((await call("admin", "POST", "/api/baselines", { project, name: "One too many" })).status, 400);
    assert.equal((await call("admin", "POST", "/api/baselines", { project: other, name: "Elsewhere" })).status, 201);
    for (const id of made) await call("admin", "DELETE", `/api/baselines/${id}`);
  });

  test("trashed tasks are not read; purged tasks lose their entries; a purged project loses its baselines", async () => {
    const r = await call("admin", "POST", "/api/baselines", { project, name: "Purge" });
    const id = r.body.id as number;
    // Moved to another project after the baseline: its entry is still purged with it.
    const moved = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: ids.gone, version: versions.gone, fields: { project: { type: "project", id: other } } }] });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal((await call("admin", "POST", "/api/bulk/delete", { type: "task", ids: [ids.gone] })).status, 200);
    assert.deepEqual((await entries("admin", id, { ids: [ids.gone] })).entries, []);
    const purged = await call("admin", "POST", "/api/trash/purge", { items: [{ type: "task", id: ids.gone }] });
    assert.equal(purged.status, 200, JSON.stringify(purged.body));
    assert.equal(Number((await db.pool.query("SELECT count(*) FROM baseline_tasks WHERE task_id = $1", [ids.gone])).rows[0].count), 0);
    assert.equal(Number((await db.pool.query("SELECT count(*) FROM baseline_tasks WHERE baseline_id = $1", [id])).rows[0].count), 3);

    // An empty project with a baseline (no entries), trashed and purged.
    const p = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Empty", code: "empty" } }] });
    const empty = p.body.records[0].id as number;
    const b = await call("admin", "POST", "/api/baselines", { project: empty, name: "Nothing yet" });
    assert.equal(b.body.tasks, 0);
    assert.equal((await call("admin", "POST", "/api/bulk/delete", { type: "project", ids: [empty] })).status, 200);
    assert.equal((await call("admin", "POST", "/api/trash/purge", { items: [{ type: "project", id: empty }] })).status, 200);
    assert.equal((await db.pool.query("SELECT 1 FROM baselines WHERE id = $1", [b.body.id])).rows.length, 0);
    const ev = (await db.pool.query("SELECT op FROM events WHERE entity_type = '_baseline' AND entity_id = $1 ORDER BY seq", [b.body.id])).rows;
    assert.deepEqual(ev.map((e) => e.op), ["create", "delete"]);
    await call("admin", "DELETE", `/api/baselines/${id}`);
  });
});
