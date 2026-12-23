// The critical path route (ADR-0075 amendment "critical path"): computed from the dates and the dependency field, with
// the reader's permissions on rows and fields.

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

const templates = new URL("../../../../templates/", import.meta.url);

describe("critical path", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  let project = 0;
  let other = 0;
  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const names = (list: number[]) => list.map((id) => Object.keys(ids).find((k) => ids[k] === id) ?? `#${id}`);
  const path = async (who: string, p = project) => {
    const r = await call(who, "GET", `/api/tasks/critical-path?project=${p}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    // Ann sees every task but "hidden".
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await perms.saveRole("viewer", "Viewer", [
      { entityType: "task", ops: ["view"], where: { field: "name", op: "is_not", value: "hidden" } },
      ...["project", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await perms.assignRole("viewer", { userId: ann.id });
    // Vic sees every task but not the link terms: every link is finish-to-start with no lag for him.
    const vic = await auth.createUser({ login: "vic", name: "Vic", password: "vic-password-1" });
    await perms.saveRole("plain", "Plain", [
      { entityType: "task", ops: ["view"], fields: { view: ["name", "project", "start", "due", "upstream_tasks", "milestone"] } },
      ...["project", "shot"].map((t) => ({ entityType: t, ops: ["view"] as const })),
    ]);
    await perms.assignRole("plain", { userId: vic.id });
    // Una sees no dependency field.
    const una = await auth.createUser({ login: "una", name: "Una", password: "una-password-1" });
    await perms.saveRole("nodeps", "No deps", [{ entityType: "task", ops: ["view"], fields: { view: ["name", "project", "start", "due"] } }, { entityType: "project", ops: ["view"] }]);
    await perms.assignRole("nodeps", { userId: una.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["vic", "vic-password-1"], ["una", "una-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    assert.equal((await call("admin", "PATCH", "/api/settings", { "tasks.model": STARTER_TASKS_MODEL })).status, 200);

    const task = (ref: string, start: string | null, due: string | null, up: string[] = [], extra: Record<string, unknown> = {}, p = "p") => ({
      op: "create",
      type: "task",
      ref,
      fields: { project: { type: "project", ref: p }, name: ref, start, due, upstream_tasks: up.map((u) => ({ type: "task", ref: u })), ...extra },
    });
    // 2027-01-04 is a Monday. a → b → c is the chain to the finish but for "hidden → behind", which ends last.
    // b → slack (ends 01-13: two working days to spare). d stands alone. "x" is in another project.
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "project", ref: "q", fields: { name: "Sun", code: "sun" } },
        task("a", "2027-01-04", "2027-01-08"),
        task("b", "2027-01-11", "2027-01-15", ["a"]),
        task("c", "2027-01-18", "2027-01-22", ["b"]),
        task("slack", "2027-01-18", "2027-01-20", ["b"]),
        task("d", "2027-01-04", "2027-01-05"),
        task("undated", null, null, ["c"]),
        task("hidden", "2027-01-25", "2027-01-26", ["c"]),
        task("behind", "2027-01-27", "2027-01-29", ["hidden"]),
        task("x", "2027-01-04", "2027-12-31", [], {}, "q"),
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    project = seeded.body.records[0].id;
    other = seeded.body.records[1].id;
    for (const r of seeded.body.records.slice(2)) ids[r.fields.name] = r.id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("the chain to the plan's finish, with the links that leave no slack", async () => {
    const cp = await path("admin");
    assert.equal(cp.finish, "2027-01-29");
    assert.deepEqual(names(cp.tasks), ["a", "b", "c", "hidden", "behind"]);
    assert.deepEqual(cp.slack, [0, 0, 0, 0, 0]);
    assert.deepEqual(cp.links.map((l: { from: number; to: number }) => names([l.from, l.to]).join(">")), ["a>b", "b>c", "c>hidden", "hidden>behind"]);
    assert.equal(cp.unit, "workdays");
    assert.equal(cp.considered, 7, "the undated task and the other project's are left out");
    assert.equal(cp.looped, 0);
    assert.deepEqual(names((await path("admin", other)).tasks), ["x"]);
  });

  test("under the reader's permissions: a hidden task is not taken and never named", async () => {
    const cp = await path("ann");
    // Without "hidden", c and behind are both last of their chains; c ends before behind's finish, with 5 days to spare.
    assert.deepEqual(names(cp.tasks), ["behind"]);
    assert.deepEqual(cp.links, []);
    assert.doesNotMatch(JSON.stringify(cp), new RegExp(`\\b${ids.hidden}\\b`));
    const no = await call("una", "GET", `/api/tasks/critical-path?project=${project}`);
    assert.equal(no.status, 400);
    assert.match(no.body.error.message, /dependencies/);
  });

  test("link terms count; a reader who may not see them gets every link plain", async () => {
    // hidden waits for c with a lag of 2 working days: the link does not hold, so the chain before it is 2 days late.
    const hidden = (await call("admin", "POST", "/api/query", { type: "task", filter: { field: "id", op: "is", value: ids.hidden } })).body.records[0];
    const set = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: ids.hidden, version: hidden.version, fields: { dependency_terms: [{ id: ids.c, kind: "fs", lag: 2 }] } }] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const cp = await path("admin");
    assert.deepEqual(names(cp.tasks), ["a", "b", "c", "hidden", "behind"]);
    assert.deepEqual(cp.slack, [-2, -2, -2, 0, 0]);
    const plain = await path("vic");
    assert.deepEqual(plain.slack, [0, 0, 0, 0, 0], "the lag is not applied, so nothing is late");
  });

  test("a project is required for a project-scoped task type", async () => {
    const r = await call("admin", "GET", "/api/tasks/critical-path");
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /project/);
  });
});
