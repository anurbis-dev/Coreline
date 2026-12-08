// Status rollups (ADR-0058): rules checked on save, suggestions through the reader's permissions, and the opt-in
// follower that writes them through the journal.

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
import { isRollupShape, RollupFollower, suggest, type RollupRule } from "./rollups.ts";

const templates = new URL("../../../../templates/", import.meta.url);

const RULE: RollupRule = {
  type: "task",
  via: "entity",
  field: "status",
  rules: [
    { all: ["fin", "omt"], then: "fin" },
    { any: ["ip", "rev", "rtk"], then: "ip" },
  ],
  else: "wtg",
};

test("the first rule that holds gives the suggestion", () => {
  const counts = (o: Record<string, number>) => new Map(Object.entries(o));
  assert.equal(suggest(RULE, counts({ fin: 2, omt: 1 })), "fin");
  assert.equal(suggest(RULE, counts({ fin: 2, ip: 1 })), "ip");
  assert.equal(suggest(RULE, counts({ wtg: 3 })), "wtg");
  assert.equal(suggest(RULE, counts({ "": 1, fin: 1 })), "wtg", "an empty value is not in the list");
  assert.equal(suggest(RULE, counts({})), null, "nothing linked, no suggestion");
  assert.equal(suggest({ ...RULE, else: null }, counts({ wtg: 1 })), null);
  assert.equal(isRollupShape(RULE), true);
  for (const bad of [{ ...RULE, rules: [{ all: [], then: "fin" }] }, { ...RULE, rules: [{ all: ["fin"], any: ["ip"], then: "fin" }] }, { ...RULE, extra: 1 }, { ...RULE, auto: "yes" }, null]) {
    assert.equal(isRollupShape(bad), false, JSON.stringify(bad));
  }
});

describe("status rollups", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let schemas: SchemaCache;
  const tokens: Record<string, string> = {};
  const ids: Record<string, number> = {};
  const call = async (who: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const setRollup = (rollup: unknown) => call("admin", "PATCH", "/api/schema/entity-types/shot/fields/status", { settings: { rollup } });
  const shot = async (id: number) => (await call("admin", "POST", "/api/query", { type: "shot", filter: { field: "id", op: "is", value: id } })).body.records[0];
  const task = async (name: string) => (await call("admin", "POST", "/api/query", { type: "task", filter: { field: "name", op: "is", value: name } })).body.records[0];
  const setTask = async (name: string, fields: Record<string, unknown>) => {
    const t = await task(name);
    const r = await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: t.id, version: t.version, fields }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await importSchema(db.pool, meta, null, JSON.parse(await readFile(new URL("production-schema.json", templates), "utf8")));
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    const ann = await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    // Ann sees every shot, and tasks that are not waiting.
    await perms.saveRole("no_waiting", "No waiting", [
      ...["project", "shot", "step"].map((t) => ({ entityType: t, ops: ["view"] as const })),
      { entityType: "task", ops: ["view"], where: { field: "status", op: "is_not", value: "wtg" } },
    ]);
    await perms.assignRole("no_waiting", { userId: ann.id });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    schemas = new SchemaCache(db.pool, meta);
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    const p = { type: "project", ref: "p" };
    const seeded = await call("admin", "POST", "/api/batch", {
      ops: [
        { op: "create", type: "project", ref: "p", fields: { name: "Moon", code: "moon" } },
        { op: "create", type: "shot", ref: "s1", fields: { project: p, code: "sh010" } },
        { op: "create", type: "shot", ref: "s2", fields: { project: p, code: "sh020" } },
        { op: "create", type: "task", fields: { project: p, name: "t1", entity: { type: "shot", ref: "s1" }, status: "ip" } },
        { op: "create", type: "task", fields: { project: p, name: "t2", entity: { type: "shot", ref: "s1" }, status: "fin" } },
        { op: "create", type: "task", fields: { project: p, name: "t3", entity: { type: "shot", ref: "s2" }, status: "fin" } },
        { op: "create", type: "task", fields: { project: p, name: "t4", entity: { type: "shot", ref: "s2" }, status: "wtg" } },
      ],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    ids.s1 = seeded.body.records[1].id;
    ids.s2 = seeded.body.records[2].id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("a rule is checked against the schema when it is saved", async () => {
    for (const bad of [
      { ...RULE, via: "step" },
      { ...RULE, field: "name" },
      { ...RULE, rules: [{ all: ["nope"], then: "fin" }] },
      { ...RULE, rules: [{ all: ["fin"], then: "apr" }] },
      { ...RULE, type: "nope" },
      { ...RULE, rules: "fin" },
    ]) {
      const r = await setRollup(bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/shot/fields/code", { settings: { rollup: RULE } })).status, 400, "only on status and choice fields");
    // Someone who is not an administrator learns nothing about the schema from the check.
    const ann = await call("ann", "PATCH", "/api/schema/entity-types/shot/fields/status", { settings: { rollup: { ...RULE, type: "secret" } } });
    assert.equal(ann.status, 403);
    assert.equal((await setRollup(RULE)).status, 200);
  });

  test("the suggestion column counts the linked records the reader may see", async () => {
    const rollups = async (who: string) => {
      const r = await call(who, "POST", "/api/query", { type: "shot", sort: [{ field: "code" }], columns: [{ rollup: "status" }] });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.records.map((x: { columns: Record<string, unknown> }) => x.columns["rollup:status"]);
    };
    assert.deepEqual(await rollups("admin"), [
      { value: "ip", breakdown: [{ value: "fin", count: 1 }, { value: "ip", count: 1 }], total: 2 },
      { value: "wtg", breakdown: [{ value: "fin", count: 1 }, { value: "wtg", count: 1 }], total: 2 },
    ]);
    // Ann does not see the waiting task of sh020: for her, all its tasks are final.
    assert.equal((await rollups("ann"))[1].value, "fin");
    assert.equal((await call("admin", "POST", "/api/query", { type: "shot", columns: [{ rollup: "code" }] })).status, 400, "a field without a rollup");
    // Nothing is written while the rule is not automatic.
    const follower = new RollupFollower({ pool: db.pool, schemas });
    assert.equal(await follower.runOnce(), 0);
    assert.equal((await shot(ids.s1!)).fields.status, "wtg");
  });

  test("with auto, the follower writes the suggestion through the journal, as the server", async () => {
    assert.equal((await setRollup({ ...RULE, auto: true })).status, 200);
    await schemas.reload();
    const follower = new RollupFollower({ pool: db.pool, schemas });
    // Turning auto on writes nothing by itself: shots roll up on their tasks' next change.
    assert.equal(await follower.runOnce(), 0);
    assert.equal((await shot(ids.s1!)).fields.status, "wtg");

    await setTask("t1", { status: "fin" });
    assert.equal(await follower.runOnce(), 1);
    const s1 = await shot(ids.s1!);
    assert.equal(s1.fields.status, "fin");
    const history = await call("admin", "GET", `/api/records/shot/${ids.s1}/history`);
    assert.equal(history.body.entries[0].actor, null, "written by the server");
    assert.deepEqual(history.body.entries[0].changes, { status: ["wtg", "fin"] });

    // A task moved away recomputes the shot it left and the shot it joined.
    await setTask("t4", { entity: { type: "shot", id: ids.s1 } });
    await follower.runOnce();
    assert.equal((await shot(ids.s2!)).fields.status, "fin");
    assert.equal((await shot(ids.s1!)).fields.status, "wtg");

    // Nothing changed: nothing written; a hand edit stays until the next linked change.
    assert.equal(await follower.runOnce(), 0);
    const s2 = await shot(ids.s2!);
    await call("admin", "POST", "/api/batch", { ops: [{ op: "update", type: "shot", id: ids.s2, version: s2.version, fields: { status: "hld" } }] });
    assert.equal(await follower.runOnce(), 0);
    assert.equal((await shot(ids.s2!)).fields.status, "hld");

    // A deleted task leaves its shot to recompute.
    const t4 = await task("t4");
    await call("admin", "POST", "/api/batch", { ops: [{ op: "delete", type: "task", id: t4.id, version: t4.version }] });
    await follower.runOnce();
    assert.equal((await shot(ids.s1!)).fields.status, "fin");
  });
});
