import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("bulk edits and undo", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};
  let shots: number[] = [];
  let assets: number[] = [];

  const call = async (who: string, method: "POST", url: string, json: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, payload: json as object });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const get = async (ids: number[]) => {
    const r = await call("admin", "POST", "/api/query", { type: "shot", filter: { field: "id", op: "in", value: ids }, sort: [{ field: "id" }], limit: 1000 });
    return r.body.records as Array<{ id: number; version: number; fields: Record<string, any> }>;
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }, { key: "fin", label: "Final" }] });
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createField(null, "asset", { key: "code", label: "Code", type: "text" });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "shot", { key: "cut_in", label: "Cut in", type: "number", filterable: true });
    await meta.createField(null, "shot", { key: "due", label: "Due", type: "date" });
    await meta.createField(null, "shot", { key: "assets", label: "Assets", type: "multi_entity", settings: { targets: ["asset"] } });
    await meta.createField(null, "shot", { key: "tags", label: "Tags", type: "tags" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit", "delete"] }]);
    // Bob may edit only shots that are in progress.
    await perms.saveRole("limited", "Limited", [
      { entityType: "*", ops: ["view"] },
      { entityType: "shot", ops: ["edit"], where: { field: "status", op: "is", value: "ip" } },
    ]);
    await perms.assignRole("editor", { userId: 2 });
    await perms.assignRole("limited", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const P = { type: "project", ref: "p" };
    const ops = [
      { op: "create", type: "project", ref: "p", fields: { name: "Moon" } },
      ...[1, 2, 3].map((i) => ({ op: "create", type: "asset", fields: { project: P, code: `a${i}` } })),
      ...Array.from({ length: 60 }, (_, i) => ({
        op: "create",
        type: "shot",
        fields: { project: P, code: `sh${String(i * 10).padStart(4, "0")}`, status: i < 50 ? "wtg" : "ip", cut_in: 1001, due: "2026-11-01", tags: ["hero", "night"] },
      })),
    ];
    const seeded = await call("admin", "POST", "/api/batch", { ops });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    assets = seeded.body.records.slice(1, 4).map((r: { id: number }) => r.id);
    shots = seeded.body.records.slice(4).map((r: { id: number }) => r.id);
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  let setTx = 0;

  test("sets and computes fields on many records in one transaction", async () => {
    const picked = shots.slice(0, 40);
    const r = await call("ann", "POST", "/api/bulk/update", {
      type: "shot",
      ids: picked,
      set: { status: "ip" },
      compute: { cut_in: { add: 8 }, due: { add: 7 }, assets: { append: [{ type: "asset", id: assets[0] }, { type: "asset", id: assets[1] }] }, tags: { remove: ["night"] } },
      expectedCount: 40,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual({ matched: r.body.matched, changed: r.body.changed }, { matched: 40, changed: 40 });
    setTx = r.body.tx;
    const after = await get(picked);
    for (const s of after) {
      assert.equal(s.fields.status, "ip");
      assert.equal(s.fields.cut_in, 1009);
      assert.equal(s.fields.due, "2026-11-08");
      assert.deepEqual(s.fields.assets, [{ type: "asset", id: assets[0] }, { type: "asset", id: assets[1] }]);
      assert.deepEqual(s.fields.tags, ["hero"]);
    }
    // One journal transaction for the whole edit.
    const tx = await db.pool.query("SELECT count(*)::int AS n, count(DISTINCT tx_seq)::int AS t FROM events WHERE tx_seq = $1", [setTx]);
    assert.deepEqual(tx.rows[0], { n: 40, t: 1 });
    // Appending what is already there adds nothing; untouched records write no events.
    const again = await call("ann", "POST", "/api/bulk/update", { type: "shot", ids: picked, compute: { assets: { append: [{ type: "asset", id: assets[0] }] } } });
    assert.deepEqual({ changed: again.body.changed, tx: again.body.tx }, { changed: 0, tx: null });
  });

  test("selects by filter, and refuses when the selection changed under the user", async () => {
    const stale = await call("ann", "POST", "/api/bulk/update", { type: "shot", filter: { field: "status", op: "is", value: "wtg" }, set: { status: "fin" }, expectedCount: 99 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.details.matched, 10);
    const r = await call("ann", "POST", "/api/bulk/update", { type: "shot", filter: { field: "status", op: "is", value: "wtg" }, compute: { cut_in: { add: -1 } }, expectedCount: 10 });
    assert.equal(r.body.changed, 10);
  });

  test("is all or nothing under the user's permissions", async () => {
    // Bob may edit in-progress shots only; one waiting shot in the selection stops the whole edit.
    const waiting = (await get(shots)).find((s) => s.fields.status === "wtg")!.id;
    const mixed = await call("bob", "POST", "/api/bulk/update", { type: "shot", ids: [shots[0], shots[1], waiting], set: { code: "x" } });
    assert.ok(mixed.status === 409 || mixed.status === 403, String(mixed.status));
    assert.notEqual((await get([shots[0]!]))[0]!.fields.code, "x");
    const ok = await call("bob", "POST", "/api/bulk/update", { type: "shot", ids: [shots[50], shots[51]], compute: { cut_in: { add: 100 } } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test("inserts and moves list items in place (ADR-0043)", async () => {
    const one = shots[55]!;
    const A = (i: number) => ({ type: "asset", id: assets[i]! });
    const list = async () => (await get([one]))[0]!.fields.assets as unknown[];
    const step = async (change: unknown) => {
      const r = await call("ann", "POST", "/api/bulk/update", { type: "shot", ids: [one], compute: { assets: change } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    };
    await step({ append: [A(0), A(2)] });
    await step({ append: [A(1)], before: A(2) });
    assert.deepEqual(await list(), [A(0), A(1), A(2)]);
    await step({ move: [A(2)], before: A(0) });
    assert.deepEqual(await list(), [A(2), A(0), A(1)]);
    // To the end with no `before`; an item that is not in the list is not added by a move.
    await step({ move: [A(2), { type: "asset", id: 999999 }] });
    assert.deepEqual(await list(), [A(0), A(1), A(2)]);
    // A `before` that is gone puts appended items at the end.
    await step({ remove: [A(1)] });
    await step({ append: [A(1)], before: { type: "asset", id: 999999 } });
    assert.deepEqual(await list(), [A(0), A(2), A(1)]);
    // Undo puts the list back as it was.
    const moved = await step({ move: [A(1)], before: A(0) });
    assert.deepEqual(await list(), [A(1), A(0), A(2)]);
    assert.equal((await call("ann", "POST", "/api/undo", { tx: moved.tx })).status, 200);
    assert.deepEqual(await list(), [A(0), A(2), A(1)]);
    // Tags compare in their stored form: a `before` with spaces still finds its tag.
    const tags = await call("ann", "POST", "/api/bulk/update", { type: "shot", ids: [one], compute: { tags: { append: ["day"], before: " hero " } } });
    assert.equal(tags.status, 200, JSON.stringify(tags.body));
    assert.deepEqual((await get([one]))[0]!.fields.tags, ["day", "hero", "night"]);
    // Wrong shapes, and items that cannot be in the list.
    for (const bad of [{ remove: [A(0)], before: A(1) }, { add: 1, before: A(0) }, { append: [A(0)], move: [A(0)] }, { move: [7] }, { move: [A(0)], before: 3 }]) {
      const r = await call("ann", "POST", "/api/bulk/update", { type: "shot", ids: [one], compute: { assets: bad } });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  });

  test("rejects wrong computations and empty edits", async () => {
    assert.equal((await call("ann", "POST", "/api/bulk/update", { type: "shot", ids: shots, compute: { code: { add: 1 } } })).status, 400);
    assert.equal((await call("ann", "POST", "/api/bulk/update", { type: "shot", ids: shots, compute: { status: { append: ["x"] } } })).status, 400);
    assert.equal((await call("ann", "POST", "/api/bulk/update", { type: "shot", ids: shots, set: { cut_in: 1 }, compute: { cut_in: { add: 1 } } })).status, 400);
    assert.equal((await call("ann", "POST", "/api/bulk/update", { type: "shot", ids: shots })).status, 400);
    assert.equal((await call("ann", "POST", "/api/bulk/update", { type: "shot", set: { cut_in: 1 } })).status, 400, "ids or filter");
    // Batches stay optimistic: changes to existing records need a version.
    assert.equal((await call("ann", "POST", "/api/batch", { ops: [{ op: "update", type: "shot", id: shots[0], fields: { code: "y" } }] })).status, 400);
  });

  test("undoes a whole edit, refuses when values changed since unless partial, and can redo", async () => {
    const picked = shots.slice(0, 40);
    // Bob is not the author.
    assert.equal((await call("bob", "POST", "/api/undo", { tx: setTx })).status, 403);
    // The second test moved cut_in on none of these (they were "ip"), but change one record's status again now.
    const one = (await get([picked[0]!]))[0]!;
    await call("ann", "POST", "/api/batch", { ops: [{ op: "update", type: "shot", id: one.id, version: one.version, fields: { status: "fin" } }] });
    const blocked = await call("ann", "POST", "/api/undo", { tx: setTx });
    assert.equal(blocked.status, 409);
    assert.deepEqual(blocked.body.error.details.conflicts, [{ type: "shot", id: one.id, field: "status", reason: "changed again since" }]);
    const undone = await call("ann", "POST", "/api/undo", { tx: setTx, partial: true });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.equal(undone.body.undone, 40);
    const back = await get(picked);
    assert.equal(back[0]!.fields.status, "fin", "the conflicting field keeps its newer value");
    assert.equal(back[0]!.fields.cut_in, 1001, "other fields of that record are undone");
    for (const s of back.slice(1)) {
      assert.equal(s.fields.status, "wtg");
      assert.equal(s.fields.cut_in, 1001);
      assert.equal(s.fields.due, "2026-11-01");
      assert.equal(s.fields.assets ?? null, null);
      assert.deepEqual(s.fields.tags, ["hero", "night"]);
    }
    // Undoing the undo is a redo.
    const redo = await call("ann", "POST", "/api/undo", { tx: undone.body.tx });
    assert.equal(redo.status, 200, JSON.stringify(redo.body));
    assert.equal((await get([picked[5]!]))[0]!.fields.cut_in, 1009);
  });

  test("undoes creates and deletes", async () => {
    const created = await call("ann", "POST", "/api/batch", { ops: [{ op: "create", type: "shot", fields: { project: { type: "project", id: 1 }, code: "new" } }] });
    const id = created.body.records[0].id;
    const undo = await call("ann", "POST", "/api/undo", { tx: created.body.seq.first });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal((await get([id])).length, 0, "the created record is deleted");
    const restore = await call("ann", "POST", "/api/undo", { tx: undo.body.tx });
    assert.equal(restore.status, 200);
    assert.equal((await get([id])).length, 1, "undoing the delete restores it");
    assert.equal((await call("ann", "POST", "/api/undo", { tx: 99_999_999 })).status, 404);
  });

  test("a bulk edit of 2,000 records stays fast", async () => {
    const ops = Array.from({ length: 2000 }, (_, i) => ({ op: "create", type: "shot", fields: { project: { type: "project", id: 1 }, code: `bulk${i}`, cut_in: 1001, status: "wtg" } }));
    const ids: number[] = [];
    for (let i = 0; i < ops.length; i += 1000) ids.push(...(await call("admin", "POST", "/api/batch", { ops: ops.slice(i, i + 1000) })).body.records.map((r: { id: number }) => r.id));
    const t = performance.now();
    const r = await call("ann", "POST", "/api/bulk/update", { type: "shot", ids, set: { status: "ip" }, compute: { cut_in: { add: 24 } } });
    const ms = performance.now() - t;
    assert.equal(r.body.changed, 2000);
    console.log(`bulk edit of 2000 records with permission checks: ${ms.toFixed(0)} ms`);
    assert.ok(ms < 20_000);
  });
});
