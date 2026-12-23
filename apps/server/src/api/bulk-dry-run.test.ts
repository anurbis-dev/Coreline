// Dry runs that list every refused record (ADR-0085): bulk update and import by id.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("bulk dry run", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  let project = 0;
  let shots: number[] = [];

  const call = async (who: string, url: string, json: unknown) => {
    const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: json as object });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const journal = async () => Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);
  const codes = async (ids: number[]) => {
    const r = await call("admin", "/api/query", { type: "shot", filter: { field: "id", op: "in", value: ids }, sort: [{ field: "id" }], limit: 1000 });
    return (r.body.records as Array<{ fields: Record<string, unknown> }>).map((x) => x.fields.code);
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "shot", { key: "cut_in", label: "Cut in", type: "number" });
    await meta.createField(null, "shot", { key: "slate", label: "Slate", type: "text" });
    await meta.updateField(null, "shot", "slate", { unique: true });
    await meta.createField(null, "shot", { key: "secret", label: "Secret", type: "text" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "deps", label: "Upstream", type: "multi_entity", settings: { targets: ["task"] } });
    await db.pool.query("INSERT INTO settings (key, value) VALUES ('tasks.model', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [JSON.stringify({ type: "task", dependencies: "deps" })]);
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    // Bob may edit only in-progress shots, and never the secret field.
    await perms.saveRole("limited", "Limited", [
      { entityType: "*", ops: ["view"] },
      { entityType: "shot", ops: ["edit"], where: { field: "status", op: "is", value: "ip" }, fields: { edit: ["code", "status", "cut_in", "slate"] } },
    ]);
    await perms.assignRole("limited", { userId: 2 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const p = await call("admin", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "Moon" } }] });
    project = p.body.records[0].id;
    const P = { type: "project", id: project };
    // 5,000 shots: the first 4,000 waiting, then 1,000 in progress.
    for (let start = 0; start < 5000; start += 1000) {
      const ops = Array.from({ length: 1000 }, (_, i) => ({ op: "create", type: "shot", fields: { project: P, code: `sh${start + i}`, status: start + i < 4000 ? "wtg" : "ip", cut_in: 1001 } }));
      const r = await call("admin", "/api/batch", { ops });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
      shots.push(...r.body.records.map((x: { id: number }) => x.id));
    }
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("lists every refused record and writes nothing", async () => {
    // 6 waiting shots (not editable for Bob), 4 in progress; one of them deleted.
    const picked = [...shots.slice(0, 6), ...shots.slice(4000, 4004)];
    const del = await call("admin", "/api/bulk/delete", { type: "shot", ids: [shots[4003]] });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    const seq = await journal();
    const r = await call("bob", "/api/bulk/update", { type: "shot", ids: picked, set: { code: "x" }, expectedCount: 10, dryRun: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.dryRun, true);
    assert.equal(r.body.tx, null);
    assert.equal(r.body.matched, 10);
    assert.equal(r.body.changed, 3);
    assert.equal(r.body.refusedTotal, 7);
    assert.deepEqual(
      r.body.refused.map((x: { id: number; code: string }) => [x.id, x.code]),
      [...shots.slice(0, 6).map((id) => [id, "forbidden"]), [shots[4003], "deleted"]],
    );
    assert.equal(r.body.refused[0].message, "you may not edit this record");
    // Nothing written, no event, the journal counter untouched.
    assert.equal(await journal(), seq);
    assert.deepEqual(await codes(picked.slice(6, 9)), ["sh4000", "sh4001", "sh4002"]);
    // The real write stays all or nothing.
    const real = await call("bob", "/api/bulk/update", { type: "shot", ids: picked, set: { code: "x" } });
    assert.ok(real.status === 409 || real.status === 403, String(real.status));
    // Applying to the allowed ones only.
    const allowed = picked.filter((id) => !r.body.refused.some((x: { id: number }) => x.id === id));
    const ok = await call("bob", "/api/bulk/update", { type: "shot", ids: allowed, set: { code: "x" }, expectedCount: allowed.length });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.changed, 3);
    await call("bob", "/api/undo", { tx: ok.body.tx });
  });

  test("a refused value, a unique clash within the selection, a record out of reach", async () => {
    const picked = shots.slice(4010, 4013);
    const r = await call("admin", "/api/bulk/update", { type: "shot", ids: [...picked, 999999], set: { slate: "A1" }, dryRun: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    // The first record takes the value; the next two would clash with it, as in the real write.
    assert.deepEqual(
      r.body.refused.map((x: { id: number; code: string; field?: string }) => [x.id, x.code, x.field ?? null]),
      [[picked[1], "unique", "slate"], [picked[2], "unique", "slate"], [999999, "not_found", null]],
    );
    const bad = await call("admin", "/api/bulk/update", { type: "shot", ids: picked, compute: { cut_in: { add: 1.5 } }, dryRun: true });
    assert.equal(bad.body.refusedTotal, 0);
    const shift = await call("admin", "/api/bulk/update", { type: "shot", ids: picked, set: { status: "nope" }, dryRun: true });
    assert.equal(shift.body.refusedTotal, 3);
    assert.deepEqual([shift.body.refused[0].code, shift.body.refused[0].field], ["invalid", "status"]);
  });

  test("a right missing for the whole field refuses the request", async () => {
    const r = await call("bob", "/api/bulk/update", { type: "shot", ids: shots.slice(4000, 4002), set: { secret: "x" }, dryRun: true });
    assert.equal(r.status, 403);
  });

  test("caps the list, counts all; measured at 5,000 records", async () => {
    const ids = shots.filter((id) => id !== shots[4003]).concat(shots[4003]!);
    const t0 = performance.now();
    const allPass = await call("admin", "/api/bulk/update", { type: "shot", ids, compute: { cut_in: { add: 1 } }, expectedCount: 5000, dryRun: true });
    const t1 = performance.now();
    assert.equal(allPass.status, 200, JSON.stringify(allPass.body).slice(0, 300));
    // The shot deleted above is refused even for an administrator.
    assert.deepEqual([allPass.body.changed, allPass.body.refusedTotal, allPass.body.refused[0]?.code], [4999, 1, "deleted"]);
    // Bob: 4,000 waiting shots refused (every chunk of them run again one by one), 1 deleted.
    const t2 = performance.now();
    const mostRefused = await call("bob", "/api/bulk/update", { type: "shot", ids, compute: { cut_in: { add: 1 } }, dryRun: true });
    const t3 = performance.now();
    assert.equal(mostRefused.status, 200, JSON.stringify(mostRefused.body).slice(0, 300));
    assert.equal(mostRefused.body.refusedTotal, 4001);
    assert.equal(mostRefused.body.refused.length, 500);
    assert.equal(mostRefused.body.refusedIds.length, 4001);
    assert.equal(mostRefused.body.changed, 999);
    // A few refusals spread over the selection: only their chunks are run again.
    const spread = [...shots.slice(4000, 5000), ...Array.from({ length: 10 }, (_, i) => shots[i * 400]!)];
    const t4 = performance.now();
    const few = await call("bob", "/api/bulk/update", { type: "shot", ids: spread, compute: { cut_in: { add: 1 } }, dryRun: true });
    const t5 = performance.now();
    assert.equal(few.body.refusedTotal, 11);
    const t6 = performance.now();
    await call("admin", "/api/bulk/update", { type: "shot", ids: ids.slice(0, 4999), set: { code: "sh" } }).then(async (w) => {
      assert.equal(w.status, 200, JSON.stringify(w.body).slice(0, 300));
      await call("admin", "/api/undo", { tx: w.body.tx });
    });
    const t7 = performance.now();
    // A paste of one column over 5,000 rows (the grid's import by id, ADR-0083), 4,001 refused for Bob.
    const rows = ids.map((id) => [String(id), "1500"]);
    const t8 = performance.now();
    const paste = await call("bob", "/api/import", { type: "shot", project, columns: ["id", "cut_in"], rows, match: "id", blanks: "clear", dryRun: true });
    const t9 = performance.now();
    assert.equal(paste.status, 200, JSON.stringify(paste.body).slice(0, 300));
    assert.deepEqual([paste.body.refusedRows.length, paste.body.errors.length, paste.body.updates], [4001, 1000, 999]);
    console.log(`# import dry run of 5000 rows by id, 4001 refused: ${Math.round(t9 - t8)} ms`);
    console.log(
      `# dry run of 5000 records: none refused ${Math.round(t1 - t0)} ms, 4001 refused ${Math.round(t3 - t2)} ms, 11 of 1010 refused ${Math.round(t5 - t4)} ms; real write of 4999 plus its undo ${Math.round(t7 - t6)} ms`,
    );
  });

  test("every dependency loop is listed, by the operation that closes it", async () => {
    const P = { type: "project", id: project };
    const made = await call("admin", "/api/batch", { ops: [1, 2, 3, 4].map((i) => ({ op: "create", type: "task", fields: { project: P, name: `t${i}` } })) });
    const [a, b, c, d] = made.body.records.map((x: { id: number }) => x.id);
    // Two separate loops: a ⇄ b and c ⇄ d.
    const rows = [[String(a), `#${b}`], [String(b), `#${a}`], [String(c), `#${d}`], [String(d), `#${c}`]];
    const body = { type: "task", project, columns: ["id", "deps"], match: "id" };
    const dry = await call("admin", "/api/import", { ...body, rows, dryRun: true });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual(dry.body.errors.map((e: { row: number; code: string }) => [e.row, e.code]), [[2, "cycle"], [4, "cycle"]]);
    assert.equal(dry.body.updates, 2);
    // The others go through together.
    const ok = await call("admin", "/api/import", { ...body, rows: [rows[0], rows[2]] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual([ok.body.errors, ok.body.updates], [[], 2]);
  });

  test("an import by id lists refused cells and records of every kind", async () => {
    const P = { columns: ["id", "cut_in", "code"], match: "id", blanks: "clear" };
    const rows = [
      [String(shots[4020]), "abc", "ok1"], // not a number
      [String(shots[0]), "5", "w"], // Bob may not edit a waiting shot
      [String(shots[4021]), "7", "ok2"], // fine
      ["999999", "1", "z"], // not there
      [String(shots[1]), "8", "w2"], // waiting again
    ];
    const seq = await journal();
    const r = await call("bob", "/api/import", { type: "shot", project, ...P, rows, dryRun: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(
      r.body.errors.map((e: { row: number; code: string; column?: number }) => [e.row, e.code, e.column ?? null]),
      [[1, "invalid", 2], [2, "forbidden", null], [4, "not_found", 1], [5, "forbidden", null]],
    );
    assert.deepEqual([r.body.refusedRows, r.body.errorsTotal, r.body.updates], [[1, 2, 4, 5], 4, 1]);
    assert.equal(await journal(), seq);
    // The real import still refuses as a whole, naming its first refusal.
    const real = await call("bob", "/api/import", { type: "shot", project, ...P, rows });
    assert.equal(real.body.tx, undefined);
    assert.equal(await journal(), seq);
  });
});
