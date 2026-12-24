import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

type Rec = { id: number; version: number; fields: Record<string, any> };

describe("automation rules (ADR-0087)", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let meta: MetaService;
  const tokens: Record<string, string> = {};
  let project = 0;

  const call = async (who: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const batch = async (who: string, ops: unknown[]) => {
    const r = await call(who, "POST", "/api/batch", { ops });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { seq: { first: number; last: number } | null; records: Rec[]; automation?: { changed: number; failed: number; errors?: unknown[] } };
  };
  const read = async (type: string, ids: number[]): Promise<Rec[]> => {
    const r = await call("admin", "POST", "/api/query", { type, filter: { field: "id", op: "in", value: ids }, sort: [{ field: "id" }], limit: 1000 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.records;
  };
  const one = async (type: string, id: number) => (await read(type, [id]))[0]!;
  const rule = async (body: Record<string, unknown>) => {
    const r = await call("admin", "POST", "/api/automation/rules", body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.rule as { key: string; version: number; id: number };
  };
  const disable = async (key: string) => {
    const cur = (await call("admin", "GET", `/api/automation/rules/${key}`)).body.rule;
    const r = await call("admin", "PATCH", `/api/automation/rules/${key}`, { version: cur.version, enabled: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  /** A shot with tasks in the given statuses. */
  const shotWith = async (statuses: string[], extra: Record<string, unknown> = {}) => {
    const created = await batch("admin", [
      { op: "create", type: "shot", ref: "s", fields: { project: { type: "project", id: project }, code: `sh${Math.random().toString(36).slice(2, 7)}`, status: "wtg", ...extra } },
      ...statuses.map((status, i) => ({ op: "create", type: "task", fields: { project: { type: "project", id: project }, name: `t${i}`, status, entity: { type: "shot", ref: "s" } } })),
    ]);
    return { shot: created.records[0]!, tasks: created.records.slice(1) };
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
        { key: "fin", label: "Final" },
        { key: "omt", label: "Omitted" },
      ],
    });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", filterable: true });
    await meta.createField(null, "shot", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "shot", { key: "due", label: "Due", type: "date" });
    await meta.createField(null, "shot", { key: "notes", label: "Notes", type: "text" });
    await meta.createField(null, "shot", { key: "secret", label: "Secret", type: "text" });
    for (let i = 0; i < 10; i++) await meta.createField(null, "shot", { key: `n${i}`, label: `N${i}`, type: "number" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(null, "task", { key: "due", label: "Due", type: "date" });
    await meta.createField(null, "task", { key: "code", label: "Code", type: "text" });
    await meta.updateField(null, "task", "code", { unique: true });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    // Ann sees shots without their secret, and may edit tasks only.
    await perms.saveRole("artist", "Artist", [
      { entityType: "*", ops: ["view"] },
      { entityType: "shot", ops: ["view"], fields: { view: ["code", "status", "due", "notes", ...Array.from({ length: 10 }, (_, i) => `n${i}`)] } },
      { entityType: "task", ops: ["view", "create", "edit", "delete"] },
    ]);
    await perms.assignRole("artist", { userId: 2 });
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"]] as const) tokens[who] = (await auth.login(who, pw))!.token;
    project = (await batch("admin", [{ op: "create", type: "project", fields: { name: "Moon" } }])).records[0]!.id;
  });
  after(async () => {
    await app?.close();
    await db?.drop();
  });

  test("only administrators manage rules, and definitions are checked against the schema", async () => {
    assert.equal((await call("ann", "GET", "/api/automation/rules")).status, 403);
    const body = { key: "x_rule", name: "X", type: "shot", definition: { triggers: [{ on: "update" }], actions: [{ target: "self", set: { status: "fin" } }] } };
    assert.equal((await call("ann", "POST", "/api/automation/rules", body)).status, 403);
    const bad = await call("admin", "POST", "/api/automation/rules", {
      ...body,
      definition: {
        triggers: [{ on: "related", via: "task.nope" }],
        condition: { field: "nope", op: "is", value: 1 },
        actions: [{ target: "self", set: { status: "nope", id: 3, project: null } }, { target: { related: "task.entity" }, set: { due: { copy: "code" } } }],
      },
    });
    assert.equal(bad.status, 400);
    const at = (bad.body.error.details.errors as Array<{ at: string }>).map((e) => e.at);
    assert.deepEqual(at, ["/triggers/0/via", "/condition/field", "/actions/0/set/status", "/actions/0/set/id", "/actions/0/set/project", "/actions/1/set/due/copy"]);
    const related = await call("admin", "POST", "/api/automation/rules", { ...body, definition: { ...body.definition, condition: { related: "task.entity", match: "most" } } });
    assert.equal(related.status, 400);
  });

  test("a task change sets its shot Final when all its tasks are, as the system, in the same journal transaction", async () => {
    await rule({
      key: "shot_final",
      name: "Shot Final when all tasks are",
      type: "shot",
      definition: {
        triggers: [{ on: "related", via: "task.entity", fields: ["status"] }],
        condition: { and: [{ field: "status", op: "not_in", value: ["fin", "omt"] }, { related: "task.entity", match: "all", where: { field: "status", op: "in", value: ["fin", "omt"] } }] },
        actions: [{ target: "self", set: { status: "fin", notes: { copy: "code" } } }],
      },
    });
    const { shot, tasks } = await shotWith(["fin", "ip", "omt"]);
    assert.equal((await one("shot", shot.id)).fields.status, "wtg");
    // Ann may not edit shots, yet her task change sets the shot: rules act as the system.
    const done = await batch("ann", [{ op: "update", type: "task", id: tasks[1]!.id, version: tasks[1]!.version, fields: { status: "fin" } }]);
    assert.equal(done.automation?.changed, 1);
    assert.equal(done.automation?.errors, undefined, "rule details are for administrators");
    const after1 = await one("shot", shot.id);
    assert.equal(after1.fields.status, "fin");
    assert.equal(after1.fields.notes, shot.fields.code);
    const ev = await db.pool.query("SELECT tx_seq, actor_id, entity_type, source, rule_id FROM events WHERE tx_seq = $1 ORDER BY seq", [done.seq!.first]);
    assert.deepEqual(
      ev.rows.map((e) => [e.entity_type, e.source, e.rule_id === null ? null : "rule", Number(e.actor_id)]),
      [
        ["task", null, null, 2],
        ["shot", "automation", "rule", 2],
      ],
    );
    // The activity feed and the journal say the rule wrote it on Ann's behalf, naming the rule to administrators only.
    const feed = async (who: string) => (await call(who, "GET", `/api/activity?type=shot&id=${shot.id}`)).body.events.find((e: { seq: number }) => e.seq === done.seq!.last);
    assert.deepEqual((await feed("admin")).automation, { rule: { key: "shot_final", name: "Shot Final when all tasks are" } });
    assert.deepEqual((await feed("ann")).automation, { rule: null });
    assert.equal((await feed("ann")).actor.login, "ann");
    const journal = await call("admin", "GET", `/api/journal?type=shot&id=${shot.id}`);
    assert.deepEqual(
      journal.body.events.filter((e: { tx: number }) => e.tx === done.seq!.first).map((e: { source: string; rule: unknown }) => [e.source, e.rule]),
      [["automation", { key: "shot_final", name: "Shot Final when all tasks are" }]],
    );
    const runs = await call("admin", "GET", "/api/automation/runs?rule=shot_final");
    assert.equal(runs.status, 200);
    assert.equal(runs.body.runs[0].outcome, "changed");
    assert.equal(runs.body.runs[0].tx, done.seq!.first);
    assert.equal(runs.body.runs[0].subject.id, shot.id);

    // One Undo by Ann takes back her change and the rule's, although she may not edit shots.
    const undo = await call("ann", "POST", "/api/undo", { tx: done.seq!.first });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal((await one("shot", shot.id)).fields.status, "wtg");
    assert.equal((await one("task", tasks[1]!.id)).fields.status, "ip");
    const undoEvents = await db.pool.query("SELECT entity_type, source, rule_id FROM events WHERE tx_seq = $1 ORDER BY seq", [undo.body.tx]);
    assert.deepEqual(
      undoEvents.rows.map((e) => [e.entity_type, e.source]),
      [
        ["task", null],
        ["shot", "automation"],
      ],
      "the rule's change is undone with its attribution; the settle pass finds nothing more to change",
    );
    // Redo (undo of the undo) brings both back.
    assert.equal((await call("ann", "POST", "/api/undo", { tx: undo.body.tx })).status, 200);
    assert.equal((await one("shot", shot.id)).fields.status, "fin");
  });

  test("the writer gets their records after the rules, without fields they may not see", async () => {
    await rule({
      key: "task_touches_secret",
      name: "Task stamps its own due and the shot's secret",
      type: "task",
      definition: { triggers: [{ on: "update", fields: ["name"] }], actions: [{ target: "self", set: { due: "2027-01-01" } }, { target: { link: "entity" }, set: { secret: "classified" } }] },
    });
    const { shot, tasks } = await shotWith(["wtg"]);
    const res = await batch("ann", [{ op: "update", type: "task", id: tasks[0]!.id, version: tasks[0]!.version, fields: { name: "renamed" } }]);
    assert.equal(res.records[0]!.fields.due, "2027-01-01");
    assert.equal(res.records[0]!.version, tasks[0]!.version + 2, "the version after the rule's write");
    assert.equal((await one("shot", shot.id)).fields.secret, "classified");
    // Ann's next edit with the returned version goes through.
    await batch("ann", [{ op: "update", type: "task", id: tasks[0]!.id, version: res.records[0]!.version, fields: { status: "ip" } }]);
    await disable("task_touches_secret");
  });

  test("a shot change reaches its related tasks, and copies values with a shift", async () => {
    await rule({
      key: "omit_tasks",
      name: "Omitted shot omits its open tasks",
      type: "shot",
      definition: {
        triggers: [{ on: "update", fields: ["status"] }],
        condition: { field: "status", op: "is", value: "omt" },
        actions: [{ target: { related: "task.entity", where: { field: "status", op: "is_not", value: "fin" } }, set: { status: "omt", due: { copy: "due", add: -2 } } }],
      },
    });
    const { shot, tasks } = await shotWith(["wtg", "ip", "fin"], { due: "2027-03-10" });
    const res = await batch("admin", [{ op: "update", type: "shot", id: shot.id, version: shot.version, fields: { status: "omt" } }]);
    assert.equal(res.automation?.changed, 2);
    const after1 = await read("task", tasks.map((t) => t.id));
    assert.deepEqual(after1.map((t) => [t.fields.status, t.fields.due ?? null]), [["omt", "2027-03-08"], ["omt", "2027-03-08"], ["fin", null]]);
    await disable("omit_tasks");
  });

  test("a rule acts at most once per record, so rules that feed each other stop", async () => {
    await rule({ key: "ping", name: "n1 follows n0", type: "shot", definition: { triggers: [{ on: "update", fields: ["n0"] }], actions: [{ target: "self", set: { n1: { copy: "n0", add: 1 } } }] } });
    await rule({ key: "pong", name: "n0 follows n1", type: "shot", definition: { triggers: [{ on: "update", fields: ["n1"] }], actions: [{ target: "self", set: { n0: { copy: "n1", add: 1 } } }] } });
    await rule({ key: "self_bump", name: "n2 bumps itself", type: "shot", definition: { triggers: [{ on: "update", fields: ["n2"] }], actions: [{ target: "self", compute: { n2: { add: 1 } } }] } });
    const { shot } = await shotWith([]);
    const res = await batch("admin", [{ op: "update", type: "shot", id: shot.id, version: shot.version, fields: { n0: 1, n2: 10 } }]);
    const s = await one("shot", shot.id);
    // ping: n1 = 2; pong: n0 = 3; ping again would act on the same shot: it does not.
    assert.deepEqual([s.fields.n0, s.fields.n1, s.fields.n2], [3, 2, 11]);
    assert.equal(res.automation?.failed, 0);
    for (const k of ["ping", "pong", "self_bump"]) await disable(k);
  });

  test("a cascade deeper than 8 rounds stops and is logged", async () => {
    // n0 -> n1 -> ... -> n9 needs 9 rounds.
    for (let i = 0; i < 9; i++)
      await rule({ key: `chain_${i}`, name: `chain ${i}`, type: "shot", definition: { triggers: [{ on: "update", fields: [`n${i}`] }], actions: [{ target: "self", set: { [`n${i + 1}`]: { copy: `n${i}` } } }] } });
    const { shot } = await shotWith([]);
    const res = await batch("admin", [{ op: "update", type: "shot", id: shot.id, version: shot.version, fields: { n0: 7 } }]);
    const s = await one("shot", shot.id);
    assert.equal(s.fields.n8, 7);
    assert.equal(s.fields.n9 ?? null, null);
    assert.equal(res.automation?.failed, 1);
    assert.match(JSON.stringify(res.automation?.errors), /cascade deeper than 8 rounds/);
    const runs = await call("admin", "GET", "/api/automation/runs?rule=chain_8&outcome=error");
    assert.equal(runs.body.runs.length, 1);
    assert.equal(runs.body.runs[0].tx, null);
    for (let i = 0; i < 9; i++) await disable(`chain_${i}`);
  });

  test("a failing rule is rolled back and logged, and the user's change still commits", async () => {
    await rule({
      key: "dup_codes",
      name: "Give every task the same unique code",
      type: "shot",
      definition: { triggers: [{ on: "update", fields: ["notes"] }], actions: [{ target: { related: "task.entity" }, set: { code: "same" } }] },
    });
    const { shot, tasks } = await shotWith(["wtg", "wtg"]);
    const res = await batch("admin", [{ op: "update", type: "shot", id: shot.id, version: shot.version, fields: { notes: "go" } }]);
    assert.equal((await one("shot", shot.id)).fields.notes, "go");
    assert.equal(res.automation?.failed, 1);
    assert.equal((res.automation?.errors as Array<{ rule: { key: string } }>)[0]!.rule.key, "dup_codes");
    assert.deepEqual((await read("task", tasks.map((t) => t.id))).map((t) => t.fields.code ?? null), [null, null], "the rule's writes were rolled back");
    await disable("dup_codes");
  });

  test("two writers finishing the last two tasks at once still set the shot Final (no write skew)", async () => {
    const { shot, tasks } = await shotWith(["ip", "ip"]);
    const [a, b] = await Promise.all(
      tasks.map((t) => call("ann", "POST", "/api/batch", { ops: [{ op: "update", type: "task", id: t.id, version: t.version, fields: { status: "fin" } }] })),
    );
    assert.equal(a!.status, 200, JSON.stringify(a!.body));
    assert.equal(b!.status, 200, JSON.stringify(b!.body));
    assert.equal((await one("shot", shot.id)).fields.status, "fin");
  });

  test("Test on a record shows what would change and writes nothing", async () => {
    const { shot, tasks } = await shotWith(["fin", "ip"]);
    const before1 = Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s);
    const runsBefore = Number((await db.pool.query("SELECT count(*) AS n FROM automation_runs")).rows[0].n);
    // The saved rule: its condition does not hold (a task is in progress).
    const saved = await call("admin", "POST", "/api/automation/test", { key: "shot_final", id: shot.id });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.found, true);
    assert.equal(saved.body.matched, false);
    assert.equal(saved.body.changed, 0);
    // An unsaved definition whose condition holds, with the cascade it sets off (the omitted task would finish the shot).
    const unsaved = await call("admin", "POST", "/api/automation/test", {
      id: shot.id,
      rule: {
        type: "shot",
        definition: {
          triggers: [{ on: "update" }],
          condition: { related: "task.entity", match: "any", where: { field: "status", op: "is", value: "ip" } },
          actions: [{ target: { related: "task.entity", where: { field: "status", op: "is", value: "ip" } }, set: { status: "omt" } }],
        },
      },
    });
    assert.equal(unsaved.status, 200, JSON.stringify(unsaved.body));
    assert.equal(unsaved.body.matched, true);
    assert.equal(unsaved.body.changed, 2);
    assert.deepEqual(
      unsaved.body.trace.filter((t: { matched: boolean }) => t.matched).map((t: { round: number; rule: { key: string }; changes: Array<{ type: string; field: string; after: unknown }> }) => [t.round, t.rule.key, t.changes.map((c) => `${c.type}.${c.field}=${c.after}`)]),
      [
        [1, "unsaved", ["task.status=omt"]],
        [2, "shot_final", [`shot.notes=${shot.fields.code}`, "shot.status=fin"]],
      ],
    );
    assert.equal((await one("shot", shot.id)).fields.status, "wtg");
    assert.equal((await one("task", tasks[1]!.id)).fields.status, "ip");
    assert.equal(Number((await db.pool.query("SELECT max(seq) AS s FROM events")).rows[0].s), before1);
    assert.equal(Number((await db.pool.query("SELECT count(*) AS n FROM automation_runs")).rows[0].n), runsBefore);
    assert.equal((await call("admin", "POST", "/api/automation/test", { key: "shot_final", id: 999999 })).body.found, false);
    assert.equal((await call("ann", "POST", "/api/automation/test", { key: "shot_final", id: shot.id })).status, 403);
  });

  test("disabled rules do not run, broken rules are listed and do not run, rule changes are journaled", async () => {
    await disable("shot_final");
    const { shot, tasks } = await shotWith(["ip"]);
    await batch("ann", [{ op: "update", type: "task", id: tasks[0]!.id, version: tasks[0]!.version, fields: { status: "fin" } }]);
    assert.equal((await one("shot", shot.id)).fields.status, "wtg");
    const journal = await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_automation' ORDER BY seq");
    assert.ok(journal.rows.some((e) => e.op === "create" && e.changes.key[1] === "shot_final"));
    assert.ok(journal.rows.some((e) => e.op === "update" && e.changes.key === "shot_final" && e.changes.enabled[1] === false));

    await rule({ key: "uses_notes", name: "Uses notes", type: "shot", definition: { triggers: [{ on: "update", fields: ["notes"] }], actions: [{ target: "self", set: { secret: { copy: "notes" } } }] } });
    const field = (await call("admin", "GET", "/api/schema")).body;
    assert.ok(field);
    await meta.retireField(null, "shot", "notes");
    const list = await call("admin", "GET", "/api/automation/rules");
    const broken = list.body.rules.find((r: { key: string }) => r.key === "uses_notes");
    assert.match(broken.broken, /notes/);
    await meta.restoreField(null, "shot", "notes");
    const fixed = (await call("admin", "GET", "/api/automation/rules")).body.rules.find((r: { key: string }) => r.key === "uses_notes");
    assert.equal(fixed.broken, null);
    // Order: the listed rules first.
    const ordered = await call("admin", "PUT", "/api/automation/order", { keys: ["uses_notes", "shot_final"] });
    assert.equal(ordered.status, 200, JSON.stringify(ordered.body));
    assert.deepEqual(ordered.body.rules.slice(0, 2).map((r: { key: string }) => r.key), ["uses_notes", "shot_final"]);
    const del = await call("admin", "DELETE", "/api/automation/rules/uses_notes");
    assert.equal(del.status, 200);
    const again = await call("admin", "POST", "/api/automation/rules", { key: "uses_notes", name: "Again", type: "shot", definition: { triggers: [{ on: "create" }], actions: [{ target: "self", set: { notes: "x" } }] } });
    assert.equal(again.status, 409, "a deleted rule's key stays taken");
  });
  test("Undo leaves a rule's change made again since, and names it only to an administrator", async () => {
    await rule({ key: "mark_secret", name: "Mark secret", type: "task", definition: { triggers: [{ on: "update", fields: ["due"] }], actions: [{ target: { link: "entity" }, set: { secret: "marked" } }] } });
    const { shot, tasks } = await shotWith(["ip"]);
    const done = await batch("ann", [{ op: "update", type: "task", id: tasks[0]!.id, version: tasks[0]!.version, fields: { due: "2027-01-05" } }]);
    let s = await one("shot", shot.id);
    assert.equal(s.fields.secret, "marked");
    await batch("admin", [{ op: "update", type: "shot", id: shot.id, version: s.version, fields: { secret: "changed" } }]);
    const asAdmin = await call("admin", "POST", "/api/undo", { tx: done.seq!.first });
    assert.equal(asAdmin.status, 409);
    assert.ok(JSON.stringify(asAdmin.body).includes("secret"), "an administrator is told about the rule's field");
    const undo = await call("ann", "POST", "/api/undo", { tx: done.seq!.first });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.ok(!JSON.stringify(undo.body).includes("secret"), "a field Ann may not see is never named to her");
    assert.equal((await one("task", tasks[0]!.id)).fields.due, null);
    // The undo's settle pass runs the rule again (the due date changed), but leaves the field the administrator edited.
    s = await one("shot", shot.id);
    assert.equal(s.fields.secret, "changed");
    // A write by the server (no actor) since is not a person's edit: the settle pass sets the field as the rule says.
    const t = await one("task", tasks[0]!.id);
    const again = await batch("ann", [{ op: "update", type: "task", id: t.id, version: t.version, fields: { due: "2027-01-06" } }]);
    const { applyBatch } = await import("../data/write.ts");
    await applyBatch(db.pool, await meta.load(), null, [{ op: "update", type: "shot", id: shot.id, fields: { secret: "by the server" } }]);
    assert.equal((await call("ann", "POST", "/api/undo", { tx: again.seq!.first })).status, 200);
    assert.equal((await one("shot", shot.id)).fields.secret, "marked");
    await disable("mark_secret");
  });

  test("Undo's settle pass: a rule is not triggered by the revert of its own write, and counts dates in the undoer's zone", async () => {
    // A rule that pins n6 to 1 whenever it changes.
    const pin = await rule({ key: "pin_n6", name: "Pin n6", type: "shot", definition: { triggers: [{ on: "update", fields: ["n6"] }], actions: [{ target: "self", set: { n6: 1 } }] } });
    let { shot } = await shotWith([]);
    // The administrator sets n6 and the rule pins it in the same transaction; the undo puts back the value before both,
    // and the rule does not see that revert of its own write.
    const set = await batch("admin", [{ op: "update", type: "shot", id: shot.id, version: shot.version, fields: { n6: 3 } }]);
    assert.equal((await one("shot", shot.id)).fields.n6, 1);
    const undone = await call("admin", "POST", "/api/undo", { tx: set.seq!.first });
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.equal(undone.body.automation, undefined);
    assert.equal((await one("shot", shot.id)).fields.n6 ?? null, null);
    // The same revert seen by the rule would pin it again; only the rules named for the field are blind to it.
    ({ shot } = await shotWith([]));
    const { applyBatch } = await import("../data/write.ts");
    const schema = await meta.load();
    const run = (n6: number, rules: number[]) =>
      applyBatch(db.pool, schema, 1, [], undefined, {
        systemOps: [{ op: { op: "update", type: "shot", id: shot.id, fields: { n6 } }, ruleId: rules[0] ?? pin.id }],
        automationHidden: new Map([[`shot:${shot.id}`, new Map([["n6", new Set(rules)]])]]),
      });
    assert.equal((await run(7, [pin.id])).automation, undefined);
    assert.equal((await one("shot", shot.id)).fields.n6, 7);
    assert.equal((await run(8, [])).automation?.changed, 1);
    assert.equal((await one("shot", shot.id)).fields.n6, 1);
    // Two rules wrote the field in the undone transaction (journaled as the last): neither sees the revert.
    const five = await rule({ key: "pin_n6_five", name: "Pin n6 to 5", type: "shot", definition: { triggers: [{ on: "update", fields: ["n6"] }], actions: [{ target: "self", set: { n6: 5 } }] } });
    const both = await applyBatch(db.pool, await meta.load(), 1, [], undefined, {
      systemOps: [{ op: { op: "update", type: "shot", id: shot.id, fields: { n6: 9 } }, ruleId: five.id }],
      automationHidden: new Map([[`shot:${shot.id}`, new Map([["n6", new Set([pin.id, five.id])]])]]),
    });
    assert.equal(both.automation, undefined);
    assert.equal((await one("shot", shot.id)).fields.n6, 9);
    await disable("pin_n6");
    await disable("pin_n6_five");

    // Dates the settle pass writes are counted in the zone the undo names, as for a batch.
    await meta.createField(null, "task", { key: "label", label: "Label", type: "text" });
    await rule({ key: "due_today", name: "Due today", type: "shot", definition: { triggers: [{ on: "related", via: "task.entity", fields: ["label"] }], actions: [{ target: "self", set: { due: { today: true } } }] } });
    const { shot: s2, tasks } = await shotWith(["ip"]);
    const done = await batch("ann", [{ op: "update", type: "task", id: tasks[0]!.id, version: tasks[0]!.version, fields: { label: "a" } }]);
    // Kiritimati is UTC+14 and Pago Pago UTC-11: their dates always differ.
    const today = (timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    // (The rule already set today's UTC date when the tasks were created, so a settle pass may find the date right and
    // write nothing: only the resulting date is checked.)
    const undo = await call("ann", "POST", "/api/undo", { tx: done.seq!.first, timeZone: "Pacific/Kiritimati" });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal((await one("shot", s2.id)).fields.due, today("Pacific/Kiritimati"));
    const redo = await call("ann", "POST", "/api/undo", { tx: undo.body.tx, timeZone: "Pacific/Pago_Pago" });
    assert.equal(redo.status, 200, JSON.stringify(redo.body));
    assert.equal((await one("shot", s2.id)).fields.due, today("Pacific/Pago_Pago"));
    assert.equal((await call("ann", "POST", "/api/undo", { tx: redo.body.tx, timeZone: "Not a zone!" })).status, 400);
    // A zone name with digits in its first part is a zone too.
    assert.equal((await call("ann", "POST", "/api/undo", { tx: redo.body.tx, timeZone: "EST5EDT" })).status, 200);
    await disable("due_today");
  });

  test("copying a query field is refused, and { me } on a write with no person leaves the field", async () => {
    await meta.createField(null, "shot", { key: "n_tasks", label: "Tasks", settings: { query: { type: "task", via: "entity", op: "count" } } } as never);
    const bad = await call("admin", "POST", "/api/automation/rules", { key: "copy_query", name: "Copy query", type: "shot", definition: { triggers: [{ on: "create" }], actions: [{ target: "self", set: { n0: { copy: "n_tasks" } } }] } });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.match(JSON.stringify(bad.body), /query field/);

    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createField(null, "shot", { key: "owner", label: "Owner", type: "entity", settings: { targets: ["person"] } });
    await rule({ key: "owner_me", name: "Owner me", type: "shot", definition: { triggers: [{ on: "update", fields: ["n9"] }], actions: [{ target: "self", set: { owner: { me: true }, n8: 1 } }] } });
    const person = (await batch("admin", [{ op: "create", type: "person", fields: {} }])).records[0]!;
    const { shot } = await shotWith([], { owner: { type: "person", id: person.id } });
    const { applyBatch } = await import("../data/write.ts");
    const res = await applyBatch(db.pool, await meta.load(), null, [{ op: "update", type: "shot", id: shot.id, version: shot.version, fields: { n9: 5 } }]);
    assert.equal(res.automation?.changed, 1, JSON.stringify(res.automation));
    const after = await one("shot", shot.id);
    assert.deepEqual([after.fields.owner?.id, after.fields.n8], [person.id, 1]);
    await disable("owner_me");
  });

  test("a finance value is copied only into a finance field (ADR-0088)", async () => {
    await meta.createField(null, "shot", { key: "cost", label: "Cost", type: "currency", settings: { currency: "USD", finance: true } });
    await meta.createField(null, "shot", { key: "cost_copy", label: "Cost copy", type: "currency", settings: { currency: "USD", finance: true } });
    await meta.createField(null, "shot", { key: "price", label: "Price", type: "currency", settings: { currency: "USD" } });
    await meta.createField(null, "task", { key: "price", label: "Price", type: "currency", settings: { currency: "USD" } });
    const def = (set: Record<string, unknown>, target: unknown = "self") => ({ triggers: [{ on: "create" }], actions: [{ target, set }] });
    const leak = await call("admin", "POST", "/api/automation/rules", { key: "leak", name: "Leak", type: "shot", definition: def({ price: { copy: "cost" } }) });
    assert.equal(leak.status, 400, JSON.stringify(leak.body));
    assert.match(JSON.stringify(leak.body), /finance field/);
    const down = await call("admin", "POST", "/api/automation/rules", { key: "leak_down", name: "Leak down", type: "task", definition: def({ price: { copy: "entity.cost" } }) });
    assert.equal(down.status, 400, "a copy through a link reads the finance field too");
    // A condition (or a target's filter) on a finance field picks records by their amount: only finance fields may be written.
    const big = { field: "cost", op: "gt", value: 100000 };
    const flag = await call("admin", "POST", "/api/automation/rules", { key: "big_flag", name: "Big", type: "shot", definition: { ...def({ notes: "expensive" }), condition: big } });
    assert.equal(flag.status, 400, JSON.stringify(flag.body));
    assert.match(JSON.stringify(flag.body), /\/condition.*finance/);
    const tasks = await call("admin", "POST", "/api/automation/rules", { key: "big_tasks", name: "Big tasks", type: "task", definition: def({ price: null }, { link: "entity" }) });
    assert.equal(tasks.status, 201, "a plain target and value are fine");
    await disable("big_tasks");
    const where = await call("admin", "POST", "/api/automation/rules", { key: "big_where", name: "Big where", type: "task", definition: { triggers: [{ on: "create" }], actions: [{ target: "self", set: { name: "x" } }], condition: { field: "entity.cost", op: "gt", value: 1 } } });
    assert.equal(where.status, 400, "a path to a finance field counts too");
    assert.match(JSON.stringify(where.body), /finance/);
    const finOnly = await call("admin", "POST", "/api/automation/rules", { key: "big_fin", name: "Big fin", type: "shot", definition: { ...def({ cost_copy: null }), condition: big } });
    assert.equal(finOnly.status, 201, JSON.stringify(finOnly.body));
    await disable("big_fin");
    // A read-only field is the server's own (a time log's cost): no rule writes it.
    await meta.createField(null, "shot", { key: "computed_cost", label: "Computed cost", type: "currency", settings: { currency: "USD", readOnly: true } });
    const ro = await call("admin", "POST", "/api/automation/rules", { key: "ro", name: "Read-only", type: "shot", definition: def({ computed_cost: 1 }) });
    assert.equal(ro.status, 400, JSON.stringify(ro.body));
    assert.match(JSON.stringify(ro.body), /read-only/);
    const ok = await call("admin", "POST", "/api/automation/rules", { key: "fin_copy", name: "Finance copy", type: "shot", definition: def({ cost_copy: { copy: "cost" } }) });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    await disable("fin_copy");
  });
});
