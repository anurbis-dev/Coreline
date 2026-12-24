// Status rollups turned into automation rules (ADR-0087, PR 5): the rules agree with the rollup's suggestion on every
// mix of linked values, the conversion is one transaction that switches `auto` off, and the rules then do the
// follower's work inside the user's write, undone with it.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { evaluateFilter, validateFilter, type EntityRecord } from "@coreline/shared";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { suggest, type RollupRule } from "../tasks/rollups.ts";
import { rollupKeyBase, rulesFromRollup } from "./from-rollup.ts";

type Rec = { id: number; version: number; fields: Record<string, any> };

const ROLLUP: RollupRule = {
  type: "task",
  via: "entity",
  field: "status",
  rules: [
    { all: ["fin", "omt"], then: "fin" },
    { any: ["ip", "rev"], then: "ip" },
    { all: ["omt"], then: "omt" },
  ],
  else: "wtg",
  auto: true,
};
const VALUES = ["wtg", "ip", "rev", "fin", "omt", null] as const;

/** Every multiset of up to `size` values. */
function mixes(size: number): Array<Array<string | null>> {
  const out: Array<Array<string | null>> = [[]];
  const grow = (prefix: Array<string | null>, from: number) => {
    if (prefix.length === size) return;
    for (let i = from; i < VALUES.length; i++) {
      const next = [...prefix, VALUES[i]!];
      out.push(next);
      grow(next, i);
    }
  };
  grow([], 0);
  return out;
}

test("rule keys fit 40 characters", () => {
  assert.equal(rollupKeyBase("shot", "status"), "shot_status_rollup");
  const long = rollupKeyBase("a_very_long_entity_type_key", "a_long_field_key");
  assert.ok(long.length <= 32 && !long.endsWith("_"), long);
  assert.ok(`${long}_v9_else`.length <= 40);
});

describe("status rollups to automation rules (ADR-0087)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  const tokens: Record<string, string> = {};
  let project = 0;

  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const batch = async (who: string, ops: unknown[]) => {
    const r = await call(who, "POST", "/api/batch", { ops });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { seq: { first: number; last: number } | null; records: Rec[]; automation?: { changed: number; failed: number } };
  };
  const read = async (type: string, ids: number[]): Promise<Rec[]> => {
    const r = await call("admin", "POST", "/api/query", { type, filter: { field: "id", op: "in", value: ids }, sort: [{ field: "id" }], limit: 1000 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records;
  };
  const rollupNow = async () => (await meta.load()).types.get("shot")!.fields.get("status")!.settings.rollup as RollupRule;
  const setRollup = async (rollup: unknown) => assert.equal((await call("admin", "PATCH", "/api/schema/entity-types/shot/fields/status", { settings: { rollup } })).status, 200);
  const deleteRules = async () => {
    for (const r of (await call("admin", "GET", "/api/automation/rules")).body.rules as Array<{ key: string }>) await call("admin", "DELETE", `/api/automation/rules/${r.key}`);
  };

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, {
      key: "st",
      label: "Status",
      statuses: [
        { key: "wtg", label: "Waiting" },
        { key: "ip", label: "In progress" },
        { key: "rev", label: "Review" },
        { key: "fin", label: "Final" },
        { key: "omt", label: "Omitted" },
      ],
    });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createEntityType(null, { key: "task", label: "Task", labelPlural: "Tasks" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    // Ann may edit tasks but not shots: the rules still keep her tasks' shots up to date.
    await perms.saveRole("artist", "Artist", [
      { entityType: "*", ops: ["view"] },
      { entityType: "task", ops: ["view", "create", "edit", "delete"] },
    ]);
    await perms.assignRole("artist", { userId: 2 });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await perms.assignRole("artist", { userId: 3 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    project = (await batch("admin", [{ op: "create", type: "project", fields: { name: "Moon" } }])).records[0]!.id;
  });
  after(async () => {
    await app?.close();
    await db?.drop();
  });

  test("the rules hold exactly when the rollup would write, and write what it suggests, on every mix of up to 4 linked values", async () => {
    const schema = await meta.load();
    for (const rollup of [ROLLUP, { ...ROLLUP, else: null }, { ...ROLLUP, rules: [] }]) {
      const rules = rulesFromRollup(schema, "shot", "status", rollup, "x");
      const conditions = rules.map((r) => {
        const v = validateFilter((r.definition as { condition: unknown }).condition, schema.schema, "shot", { related: true });
        assert.ok(v.ok, JSON.stringify(v));
        return { filter: v.filter, writes: ((r.definition as { actions: Array<{ set: { status: string } }> }).actions[0]!.set.status) };
      });
      for (const mix of mixes(4))
        for (const current of ["wtg", "fin", null]) {
          const shot: EntityRecord = { type: "shot", id: 1, fields: { status: current } };
          const tasks: EntityRecord[] = mix.map((status, i) => ({ type: "task", id: 10 + i, fields: { status, entity: { type: "shot", id: 1 } } }));
          const holding = conditions.filter((c) => evaluateFilter(c.filter, shot, () => undefined, () => tasks));
          const counts = new Map<string, number>();
          for (const v of mix) counts.set(v ?? "", (counts.get(v ?? "") ?? 0) + 1);
          const s = suggest(rollup, counts);
          const at = `${JSON.stringify(mix)} on ${current} (else ${rollup.else}, ${rollup.rules.length} steps)`;
          if (s === null || s === current) assert.equal(holding.length, 0, at);
          else assert.deepEqual(holding.map((h) => h.writes), [s], at);
        }
    }
  });

  test("administrators only; a field with no rollup is refused", async () => {
    assert.equal((await call("ann", "POST", "/api/automation/from-rollup", { type: "shot", field: "status" })).status, 403);
    const none = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "status" });
    assert.equal(none.status, 400);
    assert.match(none.body.error.message, /no status rollup/);
    assert.equal((await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "nope" })).status, 404);
  });

  test("a dry run lists the rules and writes nothing; the conversion makes them and switches auto off in one transaction", async () => {
    await setRollup(ROLLUP);
    const before = Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s);
    const dry = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "status", dryRun: true });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual(dry.body.rules.map((r: { key: string }) => r.key), ["shot_status_rollup_1", "shot_status_rollup_2", "shot_status_rollup_3", "shot_status_rollup_else"]);
    assert.equal(dry.body.rules[0].name, "Status from Tasks: Final");
    assert.match(dry.body.rules[1].description, /any of the Tasks has Status In progress, Review, and no rule before it holds/);
    assert.equal(dry.body.wasAuto, true);
    assert.equal(Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s), before, "a dry run journals nothing");
    assert.equal((await rollupNow()).auto, true);

    const made = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "status" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.rules.map((r: { key: string; type: string; enabled: boolean }) => [r.key, r.type, r.enabled]), [
      ["shot_status_rollup_1", "shot", true],
      ["shot_status_rollup_2", "shot", true],
      ["shot_status_rollup_3", "shot", true],
      ["shot_status_rollup_else", "shot", true],
    ]);
    const after = await rollupNow();
    assert.equal(after.auto, false, "auto switched off");
    assert.deepEqual({ ...after, auto: true }, ROLLUP, "the rollup stays, as a suggestion");
    // The rule events and the field's schema event share one database transaction.
    const ev = await db.pool.query("SELECT entity_type, xmin::text AS x FROM events WHERE seq > $1 ORDER BY seq", [before]);
    assert.deepEqual(ev.rows.map((r) => r.entity_type), ["_automation", "_automation", "_automation", "_automation", "_schema"]);
    assert.equal(new Set(ev.rows.map((r) => r.x)).size, 1);

    const again = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "status" });
    assert.equal(again.status, 409);
    assert.match(again.body.error.message, /shot_status_rollup_1.*delete them first/);
  });

  test("the rules do the follower's work inside the artist's write, and one Undo takes it back", async () => {
    const created = await batch("admin", [
      { op: "create", type: "shot", ref: "s", fields: { project: { type: "project", id: project }, code: "sh1", status: "wtg" } },
      ...["wtg", "wtg"].map((status, i) => ({ op: "create", type: "task", fields: { project: { type: "project", id: project }, name: `t${i}`, status, entity: { type: "shot", ref: "s" } } })),
      { op: "create", type: "shot", fields: { project: { type: "project", id: project }, code: "empty", status: "ip" } },
    ]);
    const [shot, t0, t1, empty] = created.records as [Rec, Rec, Rec, Rec];
    const shotStatus = async () => (await read("shot", [shot.id]))[0]!.fields.status;
    const set = async (t: Rec, status: string | null) => {
      const cur = (await read("task", [t.id]))[0]!;
      return batch("ann", [{ op: "update", type: "task", id: t.id, version: cur.version, fields: { status } }]);
    };
    await set(t0, "ip");
    assert.equal(await shotStatus(), "ip", "any task in progress");
    await set(t0, "fin");
    assert.equal(await shotStatus(), "wtg", "otherwise");
    const last = await set(t1, "omt");
    assert.equal(await shotStatus(), "fin", "all Final or Omitted");
    assert.equal(last.automation?.changed, 1);
    const ev = await db.pool.query(
      "SELECT e.actor_id::int AS actor, e.source, r.key FROM events e JOIN automation_rules r ON r.id = e.rule_id WHERE e.tx_seq = (SELECT tx_seq FROM events WHERE seq = $1) AND e.entity_type = 'shot'",
      [last.seq!.last],
    );
    assert.deepEqual(ev.rows, [{ actor: 2, source: "automation", key: "shot_status_rollup_1" }], "by the rule, on behalf of Ann, in her transaction");
    // A task with no status is in no list.
    await set(t0, null);
    assert.equal(await shotStatus(), "wtg");
    // Undo takes back the artist's change and the rule's together.
    const tx = Number((await db.pool.query("SELECT tx_seq FROM events WHERE seq = $1", [last.seq!.last])).rows[0].tx_seq);
    await set(t0, "fin");
    assert.equal(await shotStatus(), "fin");
    const lastTx = Number((await db.pool.query("SELECT max(tx_seq) AS t FROM events WHERE entity_type = 'task'")).rows[0].t);
    assert.ok(lastTx > tx);
    const undo = await call("ann", "POST", "/api/undo", { tx: lastTx });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal(await shotStatus(), "wtg");
    // Deleting the last tasks leaves the shot as it is (no linked records: no suggestion), as the follower did.
    for (const t of [t0, t1]) {
      const cur = (await read("task", [t.id]))[0]!;
      await batch("admin", [{ op: "delete", type: "task", id: t.id, version: cur.version }]);
    }
    assert.equal(await shotStatus(), "fin", "the one task left is Omitted: all Final or Omitted comes first");
    assert.equal((await read("shot", [empty.id]))[0]!.fields.status, "ip", "a shot with no tasks is left alone");
  });

  test("two people change two tasks of one shot and the first undoes: the undo settles the shot in its transaction", async () => {
    const created = await batch("admin", [
      { op: "create", type: "shot", ref: "s", fields: { project: { type: "project", id: project }, code: "sh2", status: "ip" } },
      ...["ip", "ip"].map((status, i) => ({ op: "create", type: "task", fields: { project: { type: "project", id: project }, name: `t${i}`, status, entity: { type: "shot", ref: "s" } } })),
    ]);
    const [shot, t0, t1] = created.records as [Rec, Rec, Rec];
    const shotStatus = async () => (await read("shot", [shot.id]))[0]!.fields.status;
    const set = async (who: string, t: Rec, status: string) => {
      const cur = (await read("task", [t.id]))[0]!;
      return batch(who, [{ op: "update", type: "task", id: t.id, version: cur.version, fields: { status } }]);
    };
    const ann = await set("ann", t0, "fin");
    assert.equal(await shotStatus(), "ip", "one task still in progress");
    const bob = await set("bob", t1, "fin");
    assert.equal(await shotStatus(), "fin", "both Final");
    // Ann undoes her change: her task is in progress again, so the shot is too, in the undo's own transaction.
    const undo = await call("ann", "POST", "/api/undo", { tx: ann.seq!.first });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.deepEqual(undo.body.automation, { changed: 1, failed: 0 }, "no rule details for an artist");
    assert.equal(await shotStatus(), "ip");
    const byRule = async (tx: number) =>
      (
        await db.pool.query(
          "SELECT e.entity_type, e.actor_id::int AS actor, e.source, r.key FROM events e LEFT JOIN automation_rules r ON r.id = e.rule_id WHERE e.tx_seq = $1 ORDER BY e.seq",
          [tx],
        )
      ).rows;
    assert.deepEqual(await byRule(undo.body.tx), [
      { entity_type: "task", actor: 2, source: null, key: null },
      { entity_type: "shot", actor: 2, source: "automation", key: "shot_status_rollup_2" },
    ]);
    const runs = await call("admin", "GET", "/api/automation/runs?rule=shot_status_rollup_2");
    assert.equal(runs.body.runs[0].tx, undo.body.tx, "the settle pass is in the run log");

    // Redo (undo of the undo) puts back both, the settle write as the system; the rules find nothing more to do.
    const redo = await call("ann", "POST", "/api/undo", { tx: undo.body.tx });
    assert.equal(redo.status, 200, JSON.stringify(redo.body));
    assert.equal(await shotStatus(), "fin");
    assert.deepEqual(await byRule(redo.body.tx), [
      { entity_type: "task", actor: 2, source: null, key: null },
      { entity_type: "shot", actor: 2, source: "automation", key: "shot_status_rollup_2" },
    ]);
    // Undoing the redo settles again.
    const again = await call("ann", "POST", "/api/undo", { tx: redo.body.tx });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(await shotStatus(), "ip");

    // Bob undoes his change: the shot's change by the rule was changed since, which is left as it is and not named to
    // Bob; his task goes back and the settle pass keeps the shot right.
    const bobUndo = await call("bob", "POST", "/api/undo", { tx: bob.seq!.first });
    assert.equal(bobUndo.status, 200, JSON.stringify(bobUndo.body));
    assert.deepEqual(bobUndo.body.conflicts, []);
    assert.equal((await read("task", [t1.id]))[0]!.fields.status, "ip");
    assert.equal(await shotStatus(), "ip");
    // An administrator is told about the rule's change that could not be undone.
    const t0now = (await read("task", [t0.id]))[0]!;
    const adminTx = await batch("admin", [{ op: "update", type: "task", id: t0.id, version: t0now.version, fields: { status: "fin" } }]);
    await set("bob", t1, "fin");
    assert.equal(await shotStatus(), "fin");
    await set("bob", t1, "ip");
    const asAdmin = await call("admin", "POST", "/api/undo", { tx: adminTx.seq!.first });
    assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin.body));
    assert.equal(await shotStatus(), "ip");
  });

  test("a rule that wrote in the undone transaction still settles the shot when its condition holds", async () => {
    const created = await batch("admin", [
      { op: "create", type: "shot", ref: "s", fields: { project: { type: "project", id: project }, code: "sh3", status: "fin" } },
      ...["fin", "fin"].map((status, i) => ({ op: "create", type: "task", fields: { project: { type: "project", id: project }, name: `t${i}`, status, entity: { type: "shot", ref: "s" } } })),
    ]);
    const [shot, t0, t1] = created.records as [Rec, Rec, Rec];
    const shotStatus = async () => (await read("shot", [shot.id]))[0]!.fields.status;
    const set = async (who: string, t: Rec, status: string) => {
      const cur = (await read("task", [t.id]))[0]!;
      return batch(who, [{ op: "update", type: "task", id: t.id, version: cur.version, fields: { status } }]);
    };
    const ann = await set("ann", t0, "ip");
    assert.equal(await shotStatus(), "ip", "the in-progress rule wrote the shot in Ann's transaction");
    await set("bob", t1, "rev");
    assert.equal(await shotStatus(), "ip", "unchanged: the rule finds nothing to write");
    // Ann's undo reverts her task and the rule's write (back to Final), then the same rule settles the shot from Bob's task.
    const undo = await call("ann", "POST", "/api/undo", { tx: ann.seq!.first });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal((await read("task", [t0.id]))[0]!.fields.status, "fin");
    assert.equal(await shotStatus(), "ip");
  });

  test("converting again after the rules were deleted takes the next free keys", async () => {
    await deleteRules();
    await setRollup({ ...ROLLUP, auto: false });
    const made = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "status" });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.wasAuto, false);
    assert.deepEqual(made.body.rules.map((r: { key: string }) => r.key), ["shot_status_rollup_v2_1", "shot_status_rollup_v2_2", "shot_status_rollup_v2_3", "shot_status_rollup_v2_else"]);
    const again = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "status" });
    assert.equal(again.status, 409, "live rules of the second conversion count too");
    await deleteRules();
  });

  test("another field whose rule keys share the key base only takes keys; it does not count as converted", async () => {
    // Long keys cut to the same 32-character base.
    const keys = ["approval_status_for_the_lead_a", "approval_status_for_the_lead_b"];
    for (const key of keys) {
      await meta.createField(null, "shot", { key, label: key, type: "status", settings: { statusList: "st" } });
      assert.equal((await call("admin", "PATCH", `/api/schema/entity-types/shot/fields/${key}`, { settings: { rollup: { ...ROLLUP, rules: [ROLLUP.rules[0]!] } } })).status, 200);
    }
    assert.equal(rollupKeyBase("shot", keys[0]!), rollupKeyBase("shot", keys[1]!));
    const a = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: keys[0] });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    const b = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: keys[1] });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    const base = rollupKeyBase("shot", keys[0]!);
    assert.deepEqual(a.body.rules.map((r: { key: string }) => r.key), [`${base}_1`, `${base}_else`]);
    assert.deepEqual(b.body.rules.map((r: { key: string }) => r.key), [`${base}_v2_1`, `${base}_v2_else`]);
    assert.equal((await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: keys[1] })).status, 409, "its own rules still count");
    await deleteRules();
  });

  test("a rollup that suggests nothing, or no longer fits the schema, is refused", async () => {
    await setRollup({ type: "task", via: "entity", field: "status", rules: [] });
    const nothing = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "status" });
    assert.equal(nothing.status, 400);
    assert.match(nothing.body.error.message, /suggests nothing/);
    // Broken by hand (a schema change after the rollup was saved).
    await db.pool.query(`UPDATE fields SET settings = jsonb_set(settings, '{rollup}', '{"type":"task","via":"name","field":"status","rules":[],"else":"wtg"}') WHERE entity_type = 'shot' AND key = 'status'`);
    await db.pool.query("UPDATE meta_version SET version = version + 1");
    const broken = await call("admin", "POST", "/api/automation/from-rollup", { type: "shot", field: "status" });
    assert.equal(broken.status, 400);
    assert.match(broken.body.error.message, /does not fit the schema/);
  });
});
