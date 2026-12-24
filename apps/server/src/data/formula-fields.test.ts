// Formula fields (ADR-0093, step 3): definitions and their guards, values on every read path from one per-reader
// expression, permissions (a hidden operand nulls the whole value, finance derived), refusals, transfer, the check.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { FormulaCheckError, MetaError, MetaService, type LoadedSchema } from "../meta/meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch, WriteError } from "./write.ts";
import { countRecords, queryRecords, QueryError } from "./query.ts";
import { facetCounts, runAggregates } from "./aggregate.ts";
import { exportSchema, importSchema } from "../meta/transfer.ts";
import { checkFormulaValues } from "./formula-check.ts";
import { computedFieldTypes, todayIn } from "./computed.ts";
import { localFormulas, servedRecord } from "./formula-values.ts";
import { rowToRecord, selectColumns } from "./records.ts";
import { compileRule } from "../automation/rules.ts";
import { AuthService, type User } from "../auth/auth.ts";
import { adminAccess, PermissionService, type Access } from "../auth/permissions.ts";
import { describeSchema } from "../api/routes.ts";

describe("formula fields", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let schema: LoadedSchema;
  let perms: PermissionService;
  const users: Record<string, User> = {};
  const access = async (name: string): Promise<Access> => perms.accessFor(users[name]!, schema);
  const P1 = { type: "project", id: 1 };
  const ids: Record<string, number> = {};
  const reload = async () => (schema = await meta.load());
  const formula = (type: string, key: string, source: string, extra: Record<string, unknown> = {}) =>
    meta.createField(null, type, { key, label: key, ...(extra.type ? { type: extra.type as never } : {}), settings: { formula: source, ...(extra.settings as object | undefined) } } as never);
  const read = async (type: string, a?: Access, input: Record<string, unknown> = {}) =>
    (await queryRecords(db.pool, schema, { type, sort: [{ field: "id" }], ...input }, a)).records.map((r) => r.fields);

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "S", statuses: ["wtg", "ip", "fin"].map((k) => ({ key: k, label: k })) });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text" });
    // One operand in a column, one in JSONB: the compiled SQL reads both.
    await meta.createField(null, "shot", { key: "cut_in", label: "In", type: "number", filterable: true });
    await meta.createField(null, "shot", { key: "cut_out", label: "Out", type: "number" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    const f = (key: string, type: string, filterable: boolean, settings?: Record<string, unknown>) => meta.createField(null, "task", { key, label: key, type: type as never, filterable, ...(settings ? { settings } : {}) });
    await f("name", "text", true);
    await f("status", "status", true, { statusList: "st" });
    await f("entity", "entity", true, { targets: ["shot"] });
    await f("bid", "number", false, { decimals: 1 });
    await f("spent", "number", false);
    await f("due", "date", false);
    await f("cost", "currency", false, { currency: "USD", finance: true });
    await reload();
    const seed = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "One" } },
      { op: "create", type: "shot", fields: { project: P1, code: "s1", cut_in: 1001, cut_out: 1100 } },
      { op: "create", type: "shot", fields: { project: P1, code: "s2", cut_in: 1001, cut_out: 1010 } },
      { op: "create", type: "shot", fields: { project: P1, code: "s3" } },
    ]);
    for (const r of seed.records) if (r.fields.code) ids[String(r.fields.code)] = r.id;
    const shot = (code: string) => ({ type: "shot", id: ids[code]! });
    const tasks = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "task", fields: { project: P1, name: "anim", status: "ip", entity: shot("s1"), bid: 4, spent: 1.5, due: "2026-12-30", cost: 100 } },
      { op: "create", type: "task", fields: { project: P1, name: "comp", status: "fin", entity: shot("s1"), bid: 2, spent: 3, cost: 40 } },
      { op: "create", type: "task", fields: { project: P1, name: "light", status: "wtg", entity: shot("s2"), bid: 1 } },
      { op: "create", type: "task", fields: { project: P1, name: "free", status: "wtg" } },
    ]);
    for (const r of tasks.records) ids[String(r.fields.name)] = r.id;
    await meta.createField(null, "shot", { key: "n_tasks", label: "Tasks", settings: { query: { type: "task", via: "entity", op: "count" } } } as never);

    await formula("shot", "frames", "cut_out - cut_in + 1");
    await formula("shot", "label", 'code & "-" & text(frames, 0)');
    await formula("shot", "busy", "n_tasks + 1");
    await formula("task", "remaining", "bid - coalesce(spent, 0)", { type: "duration" });
    await formula("task", "over", "spent > bid");
    await formula("task", "done", 'status = "fin"');
    await formula("task", "shot_frames", "entity.frames");
    await formula("task", "days_left", "days_between(today(), due)");
    await formula("task", "margin", "bid * 10 - cost");
    await reload();

    const auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    users.nobid = await auth.createUser({ login: "nobid", name: "No bids" });
    users.money = await auth.createUser({ login: "money", name: "Money" });
    users.noshots = await auth.createUser({ login: "noshots", name: "No shots" });
    const all = ["project", "shot", "task"].map((t) => ({ entityType: t, ops: ["view"] as const }));
    await perms.saveRole("nobid", "No bids", [...all.slice(0, 2), { entityType: "task", ops: ["view"], fields: { view: ["name", "status", "entity", "spent", "remaining", "over", "done", "shot_frames", "days_left"] } }]);
    await perms.saveRole("money", "Money", all, ["finance"]);
    await perms.saveRole("noshots", "No s1", [all[0]!, { entityType: "shot", ops: ["view"], where: { field: "code", op: "is_not", value: "s1" } }, all[2]!]);
    await perms.assignRole("nobid", { userId: users.nobid.id });
    await perms.assignRole("money", { userId: users.money.id });
    await perms.assignRole("noshots", { userId: users.noshots.id });
  });
  after(() => db.drop());

  test("fields are computed, typed from their result and classified for realtime", () => {
    const def = (t: string, k: string) => schema.types.get(t)!.fields.get(k)!.def;
    assert.deepEqual(def("shot", "frames"), { key: "frames", type: "number", computed: true, formula: "local" });
    assert.equal(def("shot", "label").formula, "local");
    assert.equal(def("shot", "label").type, "text");
    assert.equal(def("shot", "busy").formula, "read");
    assert.equal(def("task", "remaining").type, "duration");
    assert.equal(def("task", "over").type, "checkbox");
    assert.equal(def("task", "shot_frames").formula, "read");
    assert.equal(def("task", "days_left").formula, "read");
    const s = schema.types.get("task")!.fields.get("shot_frames")!.storage;
    assert.ok(s.kind === "formula" && s.hops.includes("shot") && s.reads.some((r) => r.type === "shot" && r.field === "cut_in"));
    assert.deepEqual(computedFieldTypes(schema, undefined, "task", "shot_frames"), ["shot"]);
    assert.ok(computedFieldTypes(schema, undefined, "shot", "busy").includes("task"));
    // Clients are told which formulas use today(), to read them again when their date changes.
    const described = (t: string, k: string) => describeSchema(schema).entityTypes.find((x) => x.key === t)!.fields.find((f) => f.key === k) as { volatile?: boolean };
    assert.equal(described("task", "days_left").volatile, true);
    assert.equal(described("task", "shot_frames").volatile, undefined);
    assert.equal(described("shot", "frames").volatile, undefined);
  });

  test("values on read: nested formulas, paths, query fields, today()", async () => {
    const shots = await read("shot");
    assert.deepEqual(shots.map((r) => [r.code, r.frames, r.label, r.busy]), [
      ["s1", 100, "s1-100", 3],
      ["s2", 10, "s2-10", 2],
      // An empty operand gives null; & counts null as empty text.
      ["s3", null, "s3-", 1],
    ]);
    const tasks = await read("task");
    assert.deepEqual(tasks.map((r) => [r.name, r.remaining, r.over, r.done, r.shot_frames]), [
      ["anim", 2.5, false, false, 100],
      ["comp", -1, true, true, 100],
      ["light", 1, null, false, 10],
      ["free", null, null, false, null],
    ]);
    const today = todayIn();
    const days = Math.round((Date.parse("2026-12-30") - Date.parse(today)) / 86_400_000);
    assert.equal(tasks[0]!.days_left, days);
    // Record reads (by id) go through the same path.
    const one = await queryRecords(db.pool, schema, { type: "task", filter: { field: "id", op: "is", value: ids.comp } });
    assert.equal(one.records[0]!.fields.remaining, -1);
  });

  test("filters, sorts, group counts and summaries use the same expression", async () => {
    const names = async (input: Record<string, unknown>, a?: Access) => (await read("task", a, input)).map((r) => r.name);
    assert.deepEqual(await names({ filter: { field: "over", op: "is", value: true } }), ["comp"]);
    assert.deepEqual(await names({ filter: { field: "remaining", op: "gt", value: 0 } }), ["anim", "light"]);
    assert.deepEqual(await names({ filter: { field: "entity.label", op: "is", value: "s2-10" } }), ["light"]);
    assert.deepEqual(await names({ sort: [{ field: "remaining", dir: "desc" }] }), ["free", "anim", "light", "comp"]);
    // Pages of a sort by a formula go on from their cursor.
    const first = await queryRecords(db.pool, schema, { type: "task", sort: [{ field: "remaining" }], limit: 2 });
    const second = await queryRecords(db.pool, schema, { type: "task", sort: [{ field: "remaining" }], limit: 2, cursor: first.nextCursor });
    assert.deepEqual([...first.records, ...second.records].map((r) => r.fields.name), ["comp", "light", "anim", "free"]);
    assert.deepEqual((await read("shot", undefined, { sort: [{ field: "label" }], filter: { field: "frames", op: "lt", value: 50 } })).map((r) => r.code), ["s2"]);
    assert.equal(await countRecords(db.pool, schema, { type: "task", filter: { field: "done", op: "is", value: true } }), 1);
    const [byDone] = await runAggregates(db.pool, schema, { type: "task", queries: [{ groupBy: [{ field: "done" }], aggregates: [{ op: "sum", field: "remaining" }] }] });
    assert.deepEqual(byDone!.groups.map((g) => [g.by[0], g.count]), [[false, 3], [true, 1]]);
    assert.deepEqual(byDone!.values, { "remaining:sum": 2.5 });
    const panel = await facetCounts(db.pool, schema, { type: "task", sections: [{ field: "over" }] });
    assert.deepEqual(panel.over!.groups.map((g) => [g.value, g.count]), [[false, 1], [true, 1], [null, 2]]);
  });

  test("a reader who may not see an operand gets null for the whole value, in values, filters and sorts", async () => {
    const nobid = await access("nobid");
    const tasks = await read("task", nobid);
    // remaining reads bid (hidden): null even where coalesce could have answered; over likewise.
    assert.deepEqual(tasks.map((r) => [r.name, r.remaining, r.over, r.done]), [
      ["anim", null, null, false],
      ["comp", null, null, true],
      ["light", null, null, false],
      ["free", null, null, false],
    ]);
    assert.equal(await countRecords(db.pool, schema, { type: "task", filter: { field: "over", op: "is", value: true } }, nobid), 0);
    // A sort by it tells nothing: every value is null, so the id breaks the tie.
    assert.deepEqual((await read("task", nobid, { sort: [{ field: "remaining" }] })).map((r) => r.name), ["anim", "comp", "light", "free"]);
    // The source of a formula is not given to a reader who could not read its operands.
    // A path through a row-hidden record reads null at that operand, as a path filter does.
    const noshots = await access("noshots");
    assert.deepEqual((await read("task", noshots)).map((r) => r.shot_frames), [null, null, 10, null]);
  });

  test("a formula over a finance field is a finance field", async () => {
    const plain = await access("nobid");
    assert.equal(plain.schema.types.get("task")!.fields.has("margin"), false);
    await assert.rejects(queryRecords(db.pool, schema, { type: "task", filter: { field: "margin", op: "gt", value: 0 } }, plain), QueryError);
    const money = await access("money");
    assert.deepEqual((await read("task", money)).map((r) => r.margin), [-60, -20, null, null]);
    const noFinance = await access("noshots");
    assert.equal(noFinance.schema.types.get("task")!.fields.has("margin"), false);
    assert.equal(noFinance.schema.types.get("task")!.fields.has("remaining"), true);
  });

  test("writes are refused", async () => {
    const r = (await read("task"))[0]!;
    await assert.rejects(
      applyBatch(db.pool, schema, null, [{ op: "update", type: "task", id: ids.anim!, version: 1, fields: { remaining: 3 } }]),
      (e: unknown) => e instanceof WriteError && /formula field/.test(e.message),
    );
    await assert.rejects(applyBatch(db.pool, schema, null, [{ op: "create", type: "task", fields: { project: P1, name: "x", over: true } }]), WriteError);
    assert.ok(r);
  });

  test("definitions are checked on save, with positions", async () => {
    const refused = async (source: string, code: string, type = "task") => {
      const e = await formula(type, "bad", source).then(
        () => null,
        (x: unknown) => x,
      );
      assert.ok(e instanceof FormulaCheckError, `${source}: ${String(e)}`);
      assert.equal(e.errors[0]!.code, code, source);
      return e.errors[0]!;
    };
    const unknown = await refused("bid + nope", "formula.error.unknownField");
    assert.deepEqual([unknown.at, unknown.length], [6, 4]);
    await refused('status = "fni"', "formula.error.unknownChoice");
    await refused('name + 1', "formula.error.operand");
    await refused("bad + 1", "formula.error.unknownField");
    // The field type must be one the result allows; settings follow the type.
    await assert.rejects(formula("task", "bad", "bid * 2", { type: "text" }), /can be a field of type number/);
    await assert.rejects(formula("task", "bad", "bid * 2", { settings: { currency: "USD" } }), /takes settings.formula and decimals/);
    await assert.rejects(meta.createField(null, "task", { key: "bad", label: "Bad", filterable: true, settings: { formula: "bid" } } as never), /computed/);
    // A query field cannot read a formula field (ADR-0093: every chain is finite).
    await assert.rejects(meta.createField(null, "shot", { key: "bad", label: "Bad", settings: { query: { type: "task", via: "entity", op: "sum", field: "remaining" } } } as never), /computed field/);
    // Nor a formula be the display field.
    await assert.rejects(meta.updateEntityType(null, "shot", { displayField: "label" }), /display field/);
  });

  test("cycles, nesting depth and type changes are refused; what a formula reads cannot go away", async () => {
    // frames reading label (which reads frames) is a cycle.
    const cycle = await meta.updateField(null, "shot", "frames", { settings: { formula: "len(label)" } }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(cycle instanceof FormulaCheckError && cycle.errors[0]!.code === "formula.error.cycle", String(cycle));
    assert.match(cycle.message, /label → frames/);
    // Formulas read formulas at most 5 levels deep.
    await formula("shot", "d1", "frames + 1");
    await formula("shot", "d2", "d1 + 1");
    await formula("shot", "d3", "d2 + 1");
    await formula("shot", "d4", "d3 + 1");
    await formula("shot", "d5", "d4 + 1");
    await assert.rejects(formula("shot", "d6", "d5 + 1"), (e: unknown) => e instanceof FormulaCheckError && e.errors[0]!.code === "formula.error.nestedTooDeep");
    // A change that pushes a reader past the limit is refused too.
    await formula("shot", "x0", "cut_in");
    await assert.rejects(meta.updateField(null, "shot", "frames", { settings: { formula: "x0 + 1" } }), /formula shot\.d5 reads "shot\.frames" and would stop checking/);
    for (const k of ["d5", "d4", "d3", "d2", "d1", "x0"]) await meta.retireField(null, "shot", k);
    // label reads frames as a number: frames cannot become text while label exists.
    await assert.rejects(meta.updateField(null, "shot", "frames", { settings: { formula: "code" } }), /value type/);
    // A number formula can change to another number type, keeping what it reads.
    await meta.updateField(null, "shot", "frames", { type: "percent" });
    await reload();
    assert.equal(schema.types.get("shot")!.fields.get("frames")!.def.type, "percent");
    await meta.updateField(null, "shot", "frames", { type: "number", settings: { decimals: 0 } });
    // What a formula reads cannot be retired, nor its type.
    await assert.rejects(meta.retireField(null, "task", "spent"), /formula task\.remaining/);
    await assert.rejects(meta.retireField(null, "shot", "frames"), /formula shot\.label/);
    await assert.rejects(meta.retireField(null, "shot", "n_tasks"), /formula shot\.busy/);
    await assert.rejects(meta.retireEntityType(null, "shot"), MetaError);
    // A retired formula comes back only if it still checks.
    await formula("task", "tmp", "spent * 2");
    await meta.retireField(null, "task", "tmp");
    await meta.restoreField(null, "task", "tmp");
    await meta.retireField(null, "task", "tmp");
    await reload();
  });

  test("an edit moves the versions of every type the formula reads (ADR-0060)", async () => {
    const before = (await db.pool.query("SELECT entity_type, version FROM schema_type_versions")).rows;
    const v = (rows: Array<{ entity_type: string; version: string }>, t: string) => Number(rows.find((r) => r.entity_type === t)?.version ?? 0);
    await meta.updateField(null, "task", "shot_frames", { settings: { formula: "entity.cut_out" } });
    const after = (await db.pool.query("SELECT entity_type, version FROM schema_type_versions")).rows;
    assert.ok(v(after, "task") > v(before, "task"));
    assert.ok(v(after, "shot") > v(before, "shot"));
    const event = (await db.pool.query("SELECT changes FROM events WHERE op = 'schema' ORDER BY seq DESC LIMIT 1")).rows[0].changes;
    assert.deepEqual([...event.types].sort(), ["shot", "task"]);
    await meta.updateField(null, "task", "shot_frames", { settings: { formula: "entity.frames" } });
    await reload();
  });

  test("stamped row-local values equal the SQL read for every reader (step 3b)", async () => {
    // As realtime and the write answer serve them: stored records stamped by the shared evaluator, cut per reader.
    for (const type of ["shot", "task"]) {
      const meta_ = schema.types.get(type)!;
      const local = [...localFormulas(meta_)].map((f) => f.def.key);
      assert.ok(local.length >= 2, type);
      const rows = (await db.pool.query(`SELECT ${selectColumns(meta_)} FROM "${meta_.table}" ORDER BY id`)).rows;
      for (const who of [undefined, "nobid", "money", "noshots"]) {
        const a = who ? await access(who) : undefined;
        const fresh = await read(type, a);
        // Rows the reader may see (a row condition hides some); realtime only serves those.
        const byId = new Map(rows.map((r) => [Number(r.id), r]));
        const served = fresh.map((f) => servedRecord(schema, a, rowToRecord(meta_, byId.get(Number(f.id))!)).fields);
        for (const [i, f] of fresh.entries())
          for (const key of local) {
            assert.equal(key in served[i]!, key in f, `${type}.${key} for ${who ?? "everyone"}: present`);
            if (key in f) assert.deepEqual(served[i]![key], f[key], `${type}.${key} #${i} for ${who ?? "everyone"}`);
          }
      }
    }
    // Nested formulas are stamped after what they read; read formulas are left out (deltas carry none).
    const shot = servedRecord(schema, undefined, rowToRecord(schema.types.get("shot")!, (await db.pool.query(`SELECT ${selectColumns(schema.types.get("shot")!)} FROM e_shot WHERE id = $1`, [ids.s1])).rows[0]));
    assert.deepEqual([shot.fields.frames, shot.fields.label, "busy" in shot.fields], [100, "s1-100", false]);
    // A reader who sees a formula but not an operand gets an explicit null, never the value.
    const nobid = await access("nobid");
    const task = rowToRecord(schema.types.get("task")!, (await db.pool.query(`SELECT ${selectColumns(schema.types.get("task")!)} FROM e_task WHERE id = $1`, [ids.anim])).rows[0]);
    const cut = servedRecord(schema, nobid, task).fields;
    assert.ok("remaining" in cut && cut.remaining === null && cut.over === null && !("bid" in cut) && !("margin" in cut));
    assert.equal(cut.done, false);
    // The write answer is stamped the same way (servedRecord, as for a reader with an access).
    const w = await applyBatch(db.pool, schema, null, [{ op: "update", type: "task", id: ids.light!, fields: { spent: 0.25 } }]);
    assert.deepEqual([w.records[0]!.fields.remaining, w.records[0]!.fields.over, w.records[0]!.fields.done], [0.75, false, false]);
    const admin = await applyBatch(db.pool, schema, null, [{ op: "update", type: "task", id: ids.light!, fields: { spent: null } }]);
    assert.deepEqual([admin.records[0]!.fields.remaining, admin.records[0]!.fields.over], [1, null]);
    assert.ok("over" in admin.records[0]!.fields);
  });

  test("formula fields cannot trigger rules or webhooks", () => {
    assert.throws(
      () => compileRule(schema, { id: 1, key: "r", name: "R", type: "task", position: 0 }, { triggers: [{ on: "update", fields: ["remaining"] }], actions: [{ target: "self", set: { status: "ip" } }] }),
      /formula field.*watch "bid", "spent"/,
    );
  });

  test("the formula check gives errors, the result type, allowed types and values", async () => {
    const admin = adminAccess(users.money!, schema);
    const ok = await checkFormulaValues(db.pool, schema, admin, { type: "shot", formula: "frames * 2", sample: [ids.s2!, ids.s1!] });
    assert.equal(ok.ok, true);
    assert.equal(ok.resultType, "number");
    assert.deepEqual(ok.allowedTypes, ["number", "percent", "currency", "duration", "timecode"]);
    assert.deepEqual(ok.values, [
      { id: ids.s1, display: "s1", value: 200 },
      { id: ids.s2, display: "s2", value: 20 },
    ]);
    const bad = await checkFormulaValues(db.pool, schema, admin, { type: "shot", formula: "frames +" });
    assert.equal(bad.ok, false);
    assert.equal(bad.errors[0]!.code, "formula.error.unexpectedEnd");
    const cycle = await checkFormulaValues(db.pool, schema, admin, { type: "shot", field: "frames", formula: "len(label)" });
    assert.equal(cycle.errors[0]!.code, "formula.error.cycle");
    const dates = await checkFormulaValues(db.pool, schema, admin, { type: "task", formula: "add_days(due, 2)", sample: [ids.anim!] });
    assert.deepEqual(dates.values.map((v) => v.value), ["2027-01-01"]);
  });

  test("schema export and import carry formula fields, nested ones after what they read", async () => {
    const doc = await exportSchema(db.pool);
    const target = await createTestDb();
    try {
      const other = new MetaService(target.pool);
      await other.ensureBuiltins();
      // Put the reader before what it reads, so the import has to wait for it.
      const shot = (doc as { entityTypes: Array<{ key: string; fields: Array<{ key: string }> }> }).entityTypes.find((t) => t.key === "shot")!;
      shot.fields.sort((a, b) => (a.key === "label" ? -1 : b.key === "label" ? 1 : 0));
      await importSchema(target.pool, other, null, doc);
      const loaded = await other.load();
      const label = loaded.types.get("shot")!.fields.get("label")!;
      assert.equal(label.storage.kind, "formula");
      assert.ok(label.storage.kind === "formula" && label.storage.checked);
      assert.equal(loaded.types.get("task")!.fields.get("margin")!.storage.kind, "formula");
    } finally {
      await target.drop();
    }
  });
});
