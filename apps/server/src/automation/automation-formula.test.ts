// Formulas as automation values (ADR-0093, step 5): checked on save with positioned errors, evaluated on the subject in
// SQL inside the write transaction, the result given the target field's form, today() in the writer's time zone.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

type Rec = { id: number; version: number; fields: Record<string, any> };

describe("automation formula values (ADR-0093, step 5)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  const tokens: Record<string, string> = {};
  let project = 0;

  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const batch = async (who: string, ops: unknown[], timeZone?: string) => {
    const r = await call(who, "POST", "/api/batch", { ops, ...(timeZone ? { timeZone } : {}) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { seq: { first: number; last: number } | null; records: Rec[]; automation?: { changed: number; failed: number; errors?: Array<{ message: string }> } };
  };
  const one = async (type: string, id: number): Promise<Rec> => {
    const r = await call("admin", "POST", "/api/query", { type, filter: { field: "id", op: "is", value: id }, limit: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records[0];
  };
  const rule = async (key: string, type: string, actions: unknown[], triggers: unknown[] = [{ on: "update", fields: ["trigger"] }]) => {
    const r = await call("admin", "POST", "/api/automation/rules", { key, name: key, type, definition: { triggers, actions } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.rule as { key: string; version: number };
  };
  const disable = async (key: string) => {
    const cur = (await call("admin", "GET", `/api/automation/rules/${key}`)).body.rule;
    assert.equal((await call("admin", "PATCH", `/api/automation/rules/${key}`, { version: cur.version, enabled: false })).status, 200);
  };
  const P = () => ({ type: "project", id: project });
  /** Touches the record's `trigger` field, which the rules of this file watch. */
  const touch = async (type: string, rec: Rec, timeZone?: string) => batch("admin", [{ op: "update", type, id: rec.id, version: rec.version, fields: { trigger: Math.random() } }], timeZone);

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "Waiting" }, { key: "ip", label: "In progress" }, { key: "fin", label: "Final" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    const field = (type: string, key: string, t: string, settings?: Record<string, unknown>) => meta.createField(null, type, { key, label: key, type: t as never, ...(settings ? { settings } : {}) });
    await field("shot", "code", "text");
    await field("shot", "trigger", "number");
    await field("shot", "cut_in", "number");
    await field("shot", "cut_out", "number");
    await field("shot", "frames_copy", "number");
    await field("shot", "label", "text");
    await field("shot", "status", "status", { statusList: "st" });
    await field("shot", "kind", "enum", { values: [{ key: "hero", label: "Hero" }, { key: "bg", label: "Background" }] });
    await field("shot", "ratio", "number", { decimals: 2 });
    await field("shot", "due", "date");
    await field("shot", "seen", "datetime");
    await field("shot", "long", "checkbox");
    await field("shot", "count_copy", "number");
    await field("shot", "budget", "currency", { currency: "USD", finance: true });
    await field("shot", "budget_copy", "currency", { currency: "USD", finance: true });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await field("task", "name", "text");
    await field("task", "trigger", "number");
    await meta.createField(null, "task", { key: "entity", label: "entity", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await field("task", "note", "text");
    await field("task", "days", "number");
    await meta.createField(null, "shot", { key: "frames", label: "Frames", settings: { formula: "cut_out - cut_in + 1" } } as never);
    await meta.createField(null, "shot", { key: "n_tasks", label: "Tasks", settings: { query: { type: "task", via: "entity", op: "count" } } } as never);
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await perms.saveRole("artist", "Artist", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.assignRole("artist", { userId: 2 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    project = (await batch("admin", [{ op: "create", type: "project", fields: { name: "Moon" } }])).records[0]!.id;
  });
  after(async () => {
    await app?.close();
    await db?.drop();
  });

  test("a formula is checked on save: positioned errors, the target type, choice literals and finance", async () => {
    const save = (set: Record<string, unknown>) =>
      call("admin", "POST", "/api/automation/rules", { key: "bad", name: "Bad", type: "shot", definition: { triggers: [{ on: "update" }], actions: [{ target: "self", set }] } });
    const syntax = await save({ cut_in: { formula: "cut_out - * 2" } });
    assert.equal(syntax.status, 400);
    const [e] = syntax.body.error.details.errors;
    assert.equal(e.at, "/actions/0/set/cut_in/formula");
    assert.deepEqual({ at: e.formula.at, code: e.formula.code }, { at: 10, code: "formula.error.unexpectedToken" });
    const unknown = (await save({ cut_in: { formula: "cut_out + nope" } })).body.error.details.errors[0];
    assert.deepEqual([unknown.formula.code, unknown.formula.at, unknown.formula.length], ["formula.error.unknownField", 10, 4]);
    const type = (await save({ cut_in: { formula: 'code & "x"' } })).body.error.details.errors[0];
    assert.equal(type.formula.code, "formula.error.targetType");
    assert.match(type.message, /text cannot be written into a field of type number/);
    const choice = (await save({ kind: { formula: 'if(cut_in > 5, "hero", "villain")' } })).body.error.details.errors[0];
    assert.deepEqual([choice.formula.code, choice.formula.at, choice.formula.length], ["formula.error.unknownChoice", 23, 9]);
    const finance = (await save({ cut_in: { formula: "budget * 2" } })).body.error.details.errors[0];
    assert.equal(finance.formula.code, "formula.error.targetFinance");
    const extra = (await save({ cut_in: { formula: "1", add: 2 } })).body.error.details.errors[0];
    assert.equal(extra.at, "/actions/0/set/cut_in");
    assert.equal((await save({ cut_in: { formula: "  " } })).body.error.details.errors[0].at, "/actions/0/set/cut_in/formula");
    // Formula fields stay unwritable as targets, and a finance formula into a finance field is allowed.
    assert.equal((await save({ frames: { formula: "1" } })).status, 400);
    assert.equal((await save({ budget_copy: { formula: "budget * 2" } })).status, 201);
    await disable("bad");
  });

  test("values are evaluated on the subject: arithmetic, nested formulas, query fields, paths, coercion and null", async () => {
    await rule("calc", "shot", [
      {
        target: "self",
        set: {
          frames_copy: { formula: "frames * 2" },
          label: { formula: 'code & "_" & text(frames, 0)' },
          ratio: { formula: "cut_in / 3" },
          long: { formula: "frames > 50" },
          count_copy: { formula: "n_tasks" },
          kind: { formula: 'if(frames > 50, "hero", "bg")' },
          due: { formula: 'add_days(date("2026-12-01"), frames)' },
          budget_copy: { formula: "coalesce(budget, 0) + 1" },
        },
      },
    ]);
    const created = await batch("admin", [
      { op: "create", type: "shot", ref: "s", fields: { project: P(), code: "sh010", cut_in: 1001, cut_out: 1100, budget: 10 } },
      { op: "create", type: "task", fields: { project: P(), name: "a", entity: { type: "shot", ref: "s" } } },
      { op: "create", type: "task", fields: { project: P(), name: "b", entity: { type: "shot", ref: "s" } } },
    ]);
    const shot = created.records[0]!;
    const done = await touch("shot", shot);
    assert.equal(done.automation?.changed, 1);
    const f = (await one("shot", shot.id)).fields;
    assert.equal(f.frames_copy, 200);
    assert.equal(f.label, "sh010_100");
    assert.equal(f.ratio, 333.67, "rounded to the target's decimals");
    assert.equal(f.long, true);
    assert.equal(f.count_copy, 2, "a query field read inside the transaction");
    assert.equal(f.kind, "hero");
    assert.equal(f.due, "2027-03-11");
    assert.equal(f.budget_copy, 11);
    // A formula that comes out null clears the field.
    const cur = await one("shot", shot.id);
    await batch("admin", [{ op: "update", type: "shot", id: shot.id, version: cur.version, fields: { cut_out: null } }]);
    const again = await touch("shot", await one("shot", shot.id));
    assert.equal(again.automation?.failed, 0);
    const g = (await one("shot", shot.id)).fields;
    assert.equal(g.frames_copy ?? null, null);
    assert.equal(g.label, "sh010_", "text of null is empty: & joins it as empty text");
    assert.equal(g.long, false, "a checkbox stores an empty value as unchecked");
    assert.equal(g.kind, "bg");
    await disable("calc");
  });

  test("a formula reads the batch's writes, follows links from the subject, and writes into related records", async () => {
    await rule("path", "task", [{ target: "self", set: { note: { formula: 'entity.code & ":" & text(entity.frames, 0)' } } }]);
    await rule("down", "shot", [{ target: { related: "task.entity" }, set: { days: { formula: "frames + 1000" } } }]);
    const created = await batch("admin", [
      { op: "create", type: "shot", ref: "s", fields: { project: P(), code: "sh020", cut_in: 1, cut_out: 10 } },
      { op: "create", type: "task", ref: "t", fields: { project: P(), name: "a", entity: { type: "shot", ref: "s" } } },
    ]);
    const [shot, task] = created.records as [Rec, Rec];
    // The same batch changes the shot and touches the task: the task's rule sees the new cut_out.
    const done = await batch("admin", [
      { op: "update", type: "shot", id: shot.id, version: shot.version, fields: { cut_out: 20 } },
      { op: "update", type: "task", id: task.id, version: task.version, fields: { trigger: 1 } },
    ]);
    assert.equal(done.automation?.failed, 0);
    assert.equal((await one("task", task.id)).fields.note, "sh020:20");
    await touch("shot", await one("shot", shot.id));
    assert.equal((await one("task", task.id)).fields.days, 1020, "evaluated on the subject, written to each target");
    await disable("path");
    await disable("down");
  });

  test("today() is the writer's date in their time zone, as the dynamic today value", async () => {
    await rule("dates", "shot", [{ target: "self", set: { due: { formula: "today()" }, cut_in: { formula: "days_between(date(\"2026-01-01\"), today())" } } }]);
    const shot = (await batch("admin", [{ op: "create", type: "shot", fields: { project: P(), code: "sh030" } }])).records[0]!;
    const today = (timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      await touch("shot", await one("shot", shot.id), zone);
      const f = (await one("shot", shot.id)).fields;
      assert.equal(f.due, today(zone));
      assert.equal(f.cut_in, Math.round((Date.parse(today(zone)) - Date.parse("2026-01-01")) / 86_400_000));
    }
    await disable("dates");
  });

  test("a value the target refuses fails the rule's savepoint and is logged; the person's write stays", async () => {
    await rule("refused", "shot", [{ target: "self", set: { status: { formula: 'code & ""' }, frames_copy: { formula: "1" } } }]);
    const shot = (await batch("admin", [{ op: "create", type: "shot", fields: { project: P(), code: "nope" } }])).records[0]!;
    const done = await touch("shot", shot);
    assert.equal(done.automation?.failed, 1);
    assert.match(done.automation!.errors![0]!.message, /status/);
    const f = (await one("shot", shot.id)).fields;
    assert.equal(f.frames_copy ?? null, null, "the rule's other writes rolled back");
    assert.equal(typeof f.trigger, "number", "the person's write committed");
    await disable("refused");
  });

  test("the rule's write is journaled with the formula's value, in the transaction of the triggering change", async () => {
    await rule("journal", "shot", [{ target: "self", set: { frames_copy: { formula: "frames" } } }]);
    const shot = (await batch("ann", [{ op: "create", type: "shot", fields: { project: P(), code: "sh040", cut_in: 1, cut_out: 5 } }])).records[0]!;
    const done = await batch("ann", [{ op: "update", type: "shot", id: shot.id, version: shot.version, fields: { trigger: 1 } }]);
    const ev = await db.pool.query("SELECT source, rule_id, changes FROM events WHERE tx_seq = $1 AND source = 'automation'", [done.seq!.first]);
    assert.equal(ev.rows.length, 1, JSON.stringify(ev.rows));
    assert.deepEqual(ev.rows[0].changes.frames_copy, [null, 5]);
    await disable("journal");
  });

  test("a dry run shows a formula's value without writing it", async () => {
    const shot = (await batch("admin", [{ op: "create", type: "shot", fields: { project: P(), code: "sh050", cut_in: 1, cut_out: 3 } }])).records[0]!;
    const r = await call("admin", "POST", "/api/automation/test", {
      rule: { type: "shot", definition: { triggers: [{ on: "update" }], actions: [{ target: "self", set: { frames_copy: { formula: "frames * 10" } } }] } },
      id: shot.id,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const change = r.body.trace.flatMap((t: { changes: unknown[] }) => t.changes).find((c: { field: string }) => c.field === "frames_copy");
    assert.equal(change.after, 30);
    assert.equal((await one("shot", shot.id)).fields.frames_copy ?? null, null);
  });
});
