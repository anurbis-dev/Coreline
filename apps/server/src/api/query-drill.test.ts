// Query field drill-down (ADR-0104): the filter behind a query field's value for one record, as the reader. Its list
// has as many records as the value counts, for single and multi links and filtered definitions, under row conditions;
// hidden fields, hidden records and values unknown to the reader give 404.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("query field drill-down (ADR-0104)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const create = async (type: string, fields: Record<string, unknown>) => {
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type, fields: { project: { type: "project", id: ids.project }, ...fields } }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records[0] as { id: number; version: number };
  };
  const shot = (code: string) => ({ type: "shot", id: ids[code]! });
  const drill = (who: string, code: string, field: string) => call(who, "GET", `/api/records/shot/${ids[code]}/query-fields/${field}`);
  /** The drill-down's records through the normal query path, as the reader. */
  const listed = async (who: string, d: Record<string, any>) => {
    const q = await call(who, "POST", "/api/query", { type: d.type, filter: d.filter, limit: 1000 });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    const c = await call(who, "POST", "/api/count", { type: d.type, filter: d.filter });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.count, q.body.records.length);
    return q.body.records as Array<{ id: number; fields: Record<string, any> }>;
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "shot", label: "Shot", thumbnailField: false });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text" });
    await meta.createEntityType(null, { key: "task", label: "Task", thumbnailField: false });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(null, "task", { key: "state", label: "State", type: "text" });
    await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number" });
    await meta.createField(null, "task", { key: "public", label: "Public", type: "checkbox" });
    await meta.createField(null, "task", { key: "flag", label: "Flag", type: "checkbox" });
    await meta.createEntityType(null, { key: "note", label: "Note", thumbnailField: false });
    await meta.createField(null, "note", { key: "subject", label: "Subject", type: "text" });
    await meta.createField(null, "note", { key: "links", label: "Links", type: "multi_entity", filterable: true, settings: { targets: ["shot"] } });
    const q = (key: string, query: Record<string, unknown>) => meta.createField(null, "shot", { key, label: key, settings: { query } } as never);
    await q("task_count", { type: "task", via: "entity", op: "count" });
    await q("open_tasks", { type: "task", via: "entity", op: "count", filter: { field: "state", op: "is", value: "ip" } });
    await q("bid_total", { type: "task", via: "entity", op: "sum", field: "bid" });
    await q("latest_state", { type: "task", via: "entity", op: "latest", field: "state", sort: [{ field: "bid", dir: "desc" }] });
    await q("latest_task", { type: "task", via: "entity", op: "latest" });
    await q("note_count", { type: "note", via: "links", op: "count" });
    await q("flagged", { type: "task", via: "entity", op: "count", filter: { field: "flag", op: "is", value: true } });
    await q("hidden_count", { type: "task", via: "entity", op: "count" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await auth.createUser({ login: "cat", name: "Cat", password: "cat-password-1" });
    const project = { entityType: "project", ops: ["view"] as const };
    const shotFields = ["code", "task_count", "open_tasks", "bid_total", "latest_state", "latest_task", "note_count", "flagged"];
    // Ann: public tasks only, without the flag field, and not the hidden_count field of shots.
    await perms.saveRole("ann", "Ann", [
      project,
      { entityType: "shot", ops: ["view"], fields: { view: shotFields } },
      { entityType: "task", ops: ["view"], where: { field: "public", op: "is", value: true }, fields: { view: ["name", "entity", "state", "bid", "public"] } },
      { entityType: "note", ops: ["view"] },
    ]);
    // Bob: no tasks. Cat: shot s1 only.
    await perms.saveRole("bob", "Bob", [project, { entityType: "shot", ops: ["view"] }, { entityType: "note", ops: ["view"] }]);
    await perms.saveRole("cat", "Cat", [project, { entityType: "shot", ops: ["view"], where: { field: "code", op: "is", value: "s1" } }, { entityType: "task", ops: ["view"] }]);
    await perms.assignRole("ann", { userId: 2 });
    await perms.assignRole("bob", { userId: 3 });
    await perms.assignRole("cat", { userId: 4 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"], ["cat", "cat-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const p = await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "P" } }] });
    ids.project = p.body.records[0].id;
    for (const code of ["s1", "s2"]) ids[code] = (await create("shot", { code })).id;
    const tasks: Array<[string, string, string, number, boolean, boolean]> = [
      ["t1", "s1", "ip", 3, true, false],
      ["t2", "s1", "ip", 5, false, true],
      ["t3", "s1", "fin", 1, true, true],
      ["t4", "s1", "wtg", 8, false, false],
      ["t5", "s2", "ip", 2, true, false],
    ];
    for (const [name, s, state, bid, pub, flag] of tasks) ids[name] = (await create("task", { name, entity: shot(s), state, bid, public: pub, flag })).id;
    ids.n1 = (await create("note", { subject: "n1", links: [shot("s1"), shot("s2")] })).id;
    ids.n2 = (await create("note", { subject: "n2", links: [shot("s1")] })).id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("the answer is the link and the definition's filter, with the reader's value", async () => {
    const r = await drill("admin", "s1", "open_tasks");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, {
      field: "open_tasks",
      source: shot("s1"),
      op: "count",
      value: 2,
      type: "task",
      via: "entity",
      filter: { and: [{ field: "entity", op: "is", value: shot("s1") }, { field: "state", op: "is", value: "ip" }] },
    });
    const notes = await drill("admin", "s1", "note_count");
    assert.deepEqual(notes.body.filter, { field: "links", op: "contains", value: shot("s1") });
  });

  test("the list has as many records as the value counts, for every reader (rule 3)", async () => {
    for (const who of ["admin", "ann", "cat"])
      for (const field of ["task_count", "open_tasks", "note_count", "flagged"]) {
        if (who === "ann" && field === "flagged") continue;
        if (who === "cat" && field === "note_count") continue;
        const d = await drill(who, "s1", field);
        assert.equal(d.status, 200, `${who} ${field}: ${JSON.stringify(d.body)}`);
        const rows = await listed(who, d.body);
        assert.equal(rows.length, d.body.value, `${who} ${field}`);
        const read = await call(who, "GET", `/api/records/shot/${ids.s1}`);
        assert.equal(read.body.fields[field], rows.length, `${who} ${field} as read`);
      }
    // Ann's row condition: her two public tasks on s1, one of them open.
    assert.deepEqual((await listed("ann", (await drill("ann", "s1", "task_count")).body)).map((r) => r.fields.name).sort(), ["t1", "t3"]);
    assert.deepEqual((await listed("ann", (await drill("ann", "s1", "open_tasks")).body)).map((r) => r.fields.name), ["t1"]);
    // A sum lists the records it adds up.
    const sum = await drill("ann", "s1", "bid_total");
    assert.equal(sum.body.value, 4);
    assert.equal((await listed("ann", sum.body)).reduce((n, r) => n + r.fields.bid, 0), 4);
  });

  test("latest gives the record the value comes from, as the reader finds it", async () => {
    const admin = await drill("admin", "s1", "latest_state");
    assert.equal(admin.status, 200);
    // Highest bid first: t4 for the admin, t1 for Ann (t4 and t2 are not public).
    assert.deepEqual(admin.body.latest, { type: "task", id: ids.t4 });
    assert.equal(admin.body.value, "wtg");
    const ann = await drill("ann", "s1", "latest_state");
    assert.deepEqual(ann.body.latest, { type: "task", id: ids.t1 });
    assert.equal(ann.body.value, "ip");
    const link = await drill("ann", "s1", "latest_task");
    assert.deepEqual(link.body.latest, link.body.value);
    // Counts carry no latest.
    assert.equal("latest" in (await drill("admin", "s1", "task_count")).body, false);
  });

  test("hidden fields, hidden records and unknown values give 404; a stored field gives 400", async () => {
    // A field of the type the reader may not see.
    assert.equal((await drill("ann", "s1", "hidden_count")).status, 404);
    // A definition reading a child field the reader may not see: the value is null for them, nothing to list.
    assert.equal((await drill("ann", "s1", "flagged")).status, 404);
    assert.equal((await call("ann", "GET", `/api/records/shot/${ids.s1}`)).body.fields.flagged, null);
    // A child type the reader may not see.
    assert.equal((await drill("bob", "s1", "task_count")).status, 404);
    assert.equal((await drill("bob", "s1", "note_count")).status, 200);
    // A source record the reader may not see, and one that does not exist.
    assert.equal((await drill("cat", "s2", "task_count")).status, 404);
    assert.equal((await drill("cat", "s1", "task_count")).status, 200);
    assert.equal((await call("admin", "GET", "/api/records/shot/999999/query-fields/task_count")).status, 404);
    // An unknown field, and a stored one.
    assert.equal((await drill("admin", "s1", "nope")).status, 404);
    assert.equal((await drill("admin", "s1", "code")).status, 400);
  });
});
