// Query fields (ADR-0070): values, filters and sorts from one per-reader expression; definitions, guards, refusals.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaError, MetaService, type LoadedSchema } from "../meta/meta.ts";
import { FieldJobs } from "../meta/field-jobs.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch, WriteError } from "./write.ts";
import { countRecords, queryIds, queryRecords, QueryError } from "./query.ts";
import { facetCounts, runAggregates } from "./aggregate.ts";
import { CountsCache } from "./counts-cache.ts";
import { computeColumns } from "./columns.ts";
import { exportSchema, importSchema } from "../meta/transfer.ts";
import { forgetSelectivity, queryFieldTypes, selectiveTypes, selectivity } from "./query-fields.ts";
import { AuthService, type User } from "../auth/auth.ts";
import { PermissionService, type Access } from "../auth/permissions.ts";

describe("query fields", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let schema: LoadedSchema;
  let perms: PermissionService;
  const users: Record<string, User> = {};
  const access = async (name: string): Promise<Access> => perms.accessFor(users[name]!, schema);
  const P1 = { type: "project", id: 1 };
  const ids: Record<string, number> = {};
  const reload = async () => (schema = await meta.load());

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "S", statuses: ["wtg", "ip", "rev", "fin"].map((k) => ({ key: k, label: k })) });
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text" });
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createField(null, "asset", { key: "code", label: "Code", type: "text" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    const f = (key: string, type: string, filterable: boolean, settings?: Record<string, unknown>) => meta.createField(null, "task", { key, label: key, type: type as never, filterable, ...(settings ? { settings } : {}) });
    await f("name", "text", true);
    await f("status", "status", true, { statusList: "st" });
    await f("entity", "entity", true, { targets: ["shot", "asset"] });
    await f("loose", "entity", false, { targets: ["shot"] });
    await f("assignees", "multi_entity", true, { targets: ["person"] });
    // In JSONB: summaries read them as well as columns.
    await f("bid", "number", false, { decimals: 1 });
    await f("due", "date", true);
    await f("started_at", "datetime", false);
    await reload();
    const seed = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "One" } },
      { op: "create", type: "person", ref: "ann", fields: { name: "Ann" } },
      { op: "create", type: "person", ref: "bob", fields: { name: "Bob" } },
      { op: "create", type: "shot", ref: "s1", fields: { project: P1, code: "s1" } },
      { op: "create", type: "shot", ref: "s2", fields: { project: P1, code: "s2" } },
      { op: "create", type: "shot", ref: "s3", fields: { project: P1, code: "s3" } },
      { op: "create", type: "asset", ref: "a1", fields: { project: P1, code: "a1" } },
    ]);
    for (const r of seed.records) if (r.fields.code || r.fields.name) ids[String(r.fields.code ?? r.fields.name)] = r.id;
    const shot = (code: string) => ({ type: "shot", id: ids[code]! });
    const person = (name: string) => ({ type: "person", id: ids[name]! });
    const tasks = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "task", fields: { project: P1, name: "anim1", status: "ip", entity: shot("s1"), assignees: [person("Ann")], bid: 2, due: "2026-11-01", started_at: "2026-10-01T10:00:00Z" } },
      { op: "create", type: "task", fields: { project: P1, name: "comp", status: "fin", entity: shot("s1"), assignees: [person("Bob")], bid: 3, due: "2026-11-05" } },
      { op: "create", type: "task", fields: { project: P1, name: "anim2", status: "wtg", entity: shot("s1"), assignees: [person("Ann"), person("Bob")], bid: 1, due: "2026-11-10" } },
      { op: "create", type: "task", fields: { project: P1, name: "light", status: "fin", entity: shot("s2"), assignees: [person("Bob")], bid: 5, due: "2026-10-20" } },
      // The same id as a shot, on an asset: the link's type keeps it off that shot.
      { op: "create", type: "task", fields: { project: P1, name: "model", status: "ip", entity: { type: "asset", id: ids.a1! }, bid: 7 } },
      { op: "create", type: "task", fields: { project: P1, name: "gone", status: "ip", entity: shot("s1"), bid: 100 } },
    ]);
    const gone = tasks.records.find((r) => r.fields.name === "gone")!;
    await applyBatch(db.pool, schema, null, [{ op: "delete", type: "task", id: gone.id, version: gone.version }]);

    const q = (key: string, query: Record<string, unknown>, type = "shot") => meta.createField(null, type, { key, label: key, settings: { query } } as never);
    await q("n_tasks", { type: "task", via: "entity", op: "count" });
    await q("n_open", { type: "task", via: "entity", op: "count", filter: { field: "status", op: "in", value: ["wtg", "ip"] } });
    await q("bid_sum", { type: "task", via: "entity", op: "sum", field: "bid" });
    await q("last_due", { type: "task", via: "entity", op: "max", field: "due" });
    await q("anim_status", { type: "task", via: "entity", op: "latest", field: "status", filter: { field: "name", op: "starts_with", value: "anim" }, sort: [{ field: "due", dir: "desc" }] });
    await q("first_start", { type: "task", via: "entity", op: "min", field: "started_at" });
    await q("n_mine", { type: "task", via: "entity", op: "count", filter: { field: "assignees", op: "contains", value: { me: true } } });
    await q("n_tasks", { type: "task", via: "assignees", op: "count" }, "person");
    await reload();

    const auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    users.ann = await auth.createUser({ login: "ann", name: "Ann", person: person("Ann") });
    users.nobid = await auth.createUser({ login: "nobid", name: "No bids" });
    users.notasks = await auth.createUser({ login: "notasks", name: "No tasks" });
    const others = ["project", "person", "shot", "asset"].map((t) => ({ entityType: t, ops: ["view"] as const }));
    await perms.saveRole("mine", "Mine", [...others, { entityType: "task", ops: ["view"], where: { field: "assignees", op: "contains", value: { me: true } } }]);
    await perms.saveRole("nobid", "No bids", [...others, { entityType: "task", ops: ["view"], fields: { view: ["name", "status", "entity", "due", "assignees"] } }]);
    await perms.saveRole("notasks", "No tasks", others);
    await perms.assignRole("mine", { userId: users.ann.id });
    await perms.assignRole("nobid", { userId: users.nobid.id });
    await perms.assignRole("notasks", { userId: users.notasks.id });
  });
  after(() => db.drop());

  const shots = async (input: { filter?: unknown; sort?: Array<{ field: string; dir?: "asc" | "desc" }>; limit?: number; cursor?: string | null } = {}, a?: Access) =>
    (await queryRecords(db.pool, schema, { type: "shot", ...input }, a)).records;
  const pick = (r: { fields: Record<string, unknown> }, ...keys: string[]) => keys.map((k) => r.fields[k]);

  test("the schema describes a query field with its derived type, read-only", () => {
    const t = schema.types.get("shot")!;
    const n = t.fields.get("n_tasks")!;
    assert.equal(n.storage.kind, "query");
    assert.deepEqual([n.def.type, n.def.computed, n.def.decimals], ["number", true, 0]);
    assert.deepEqual([t.fields.get("bid_sum")!.def.type, t.fields.get("bid_sum")!.def.decimals], ["number", 1]);
    assert.equal(t.fields.get("last_due")!.def.type, "date");
    const latest = t.fields.get("anim_status")!;
    assert.deepEqual([latest.def.type, latest.def.values, latest.settings.statusList], ["status", ["wtg", "ip", "rev", "fin"], "st"]);
    assert.equal(t.fields.get("first_start")!.def.type, "datetime");
  });

  test("values are read with the records", async () => {
    const [s1, s2, s3] = await shots({ sort: [{ field: "code" }] });
    assert.deepEqual(pick(s1!, "n_tasks", "n_open", "bid_sum", "last_due", "anim_status", "first_start"), [3, 2, 6, "2026-11-10", "wtg", "2026-10-01T10:00:00.000Z"]);
    assert.deepEqual(pick(s2!, "n_tasks", "n_open", "bid_sum", "last_due", "anim_status", "first_start"), [1, 0, 5, "2026-10-20", null, null]);
    assert.deepEqual(pick(s3!, "n_tasks", "n_open", "bid_sum", "last_due", "anim_status"), [0, 0, null, null, null]);
    // Through a multi link.
    const people = (await queryRecords(db.pool, schema, { type: "person", sort: [{ field: "name" }] })).records;
    assert.deepEqual(people.map((p) => p.fields.n_tasks), [2, 3]);
  });

  test("filters and sorts use the same values", async () => {
    const codes = (rs: Array<{ fields: Record<string, unknown> }>) => rs.map((r) => r.fields.code);
    assert.deepEqual(codes(await shots({ filter: { field: "n_tasks", op: "gte", value: 1 }, sort: [{ field: "code" }] })), ["s1", "s2"]);
    assert.deepEqual(codes(await shots({ filter: { field: "bid_sum", op: "is_null" } })), ["s3"]);
    assert.deepEqual(codes(await shots({ filter: { field: "anim_status", op: "in", value: ["wtg"] } })), ["s1"]);
    assert.deepEqual(codes(await shots({ filter: { field: "last_due", op: "lt", value: "2026-11-01" } })), ["s2"]);
    assert.deepEqual(codes(await shots({ filter: { not: { field: "n_open", op: "gt", value: 0 } }, sort: [{ field: "code" }] })), ["s2", "s3"]);
    assert.deepEqual(codes(await shots({ sort: [{ field: "n_tasks", dir: "desc" }] })), ["s1", "s2", "s3"]);
    assert.deepEqual(codes(await shots({ sort: [{ field: "bid_sum" }] })), ["s2", "s1", "s3"]);
    // Keyset pages follow the same order.
    const order: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page = await queryRecords(db.pool, schema, { type: "shot", sort: [{ field: "n_open", dir: "desc" }, { field: "code", dir: "desc" }], limit: 1, cursor });
      order.push(...codes(page.records));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(order, ["s1", "s3", "s2"]);
    const shotIds = await queryIds(db.pool, schema, { type: "shot", filter: { field: "n_tasks", op: "gt", value: 0 }, sort: [{ field: "n_tasks" }] });
    assert.deepEqual(shotIds, [ids.s2, ids.s1]);
    assert.equal(await countRecords(db.pool, schema, { type: "shot", filter: { field: "n_tasks", op: "is", value: 0 } }), 1);
    // A path that ends on a query field of the linked record.
    const tasks = (await queryRecords(db.pool, schema, { type: "task", filter: { field: "entity:shot.n_tasks", op: "gt", value: 2 }, sort: [{ field: "name" }] })).records;
    assert.deepEqual(tasks.map((t) => t.fields.name), ["anim1", "anim2", "comp"]);
    const bySum = (await queryRecords(db.pool, schema, { type: "task", filter: { field: "entity", op: "type_is", value: "shot" }, sort: [{ field: "entity:shot.bid_sum", dir: "desc" }, { field: "name" }] })).records;
    assert.deepEqual(bySum.map((t) => t.fields.name), ["anim1", "anim2", "comp", "light"]);
  });

  test("only records and fields the reader may see count (rule 3)", async () => {
    const ann = await access("ann");
    const [s1, s2] = await shots({ sort: [{ field: "code" }] }, ann);
    // Ann sees her own tasks only: anim1 and anim2 on s1.
    assert.deepEqual(pick(s1!, "n_tasks", "n_open", "bid_sum", "n_mine"), [2, 2, 3, 2]);
    assert.deepEqual(pick(s2!, "n_tasks", "bid_sum"), [0, null]);
    // Her filters and sorts agree with what she is shown, so nothing hidden shows through an order.
    assert.deepEqual((await shots({ filter: { field: "n_tasks", op: "gt", value: 0 } }, ann)).map((r) => r.fields.code), ["s1"]);
    assert.deepEqual((await shots({ sort: [{ field: "n_tasks", dir: "desc" }, { field: "code" }] }, ann)).map((r) => r.fields.code), ["s1", "s2", "s3"]);
    // `me` in a definition is the reader.
    assert.deepEqual((await shots({ sort: [{ field: "code" }] })).map((r) => r.fields.n_mine), [0, 0, 0]);
    // A summarized field the reader may not see reads as null; counts still count.
    const [b1] = await shots({ sort: [{ field: "code" }] }, await access("nobid"));
    assert.deepEqual(pick(b1!, "n_tasks", "bid_sum", "last_due"), [3, null, "2026-11-10"]);
    // No access to the child type: every value is null.
    const notasks = await access("notasks");
    const [n1] = await shots({ sort: [{ field: "code" }] }, notasks);
    assert.deepEqual(pick(n1!, "n_tasks", "n_open", "anim_status"), [null, null, null]);
    assert.deepEqual((await shots({ filter: { field: "n_tasks", op: "gt", value: 0 } }, notasks)).length, 0);
    // Nothing they could see changes those values, so nothing about the child type reaches them (realtime, caches).
    assert.deepEqual(queryFieldTypes(schema, notasks, "shot", "n_tasks"), []);
    assert.deepEqual(queryFieldTypes(schema, ann, "shot", "n_tasks"), ["task"]);
  });

  test("the grouped pass is used only under a selective row condition, by the planner's estimate", async () => {
    await db.pool.query("ANALYZE e_task");
    forgetSelectivity();
    const ann = await access("ann");
    // Ann's condition keeps 3 of 6 task rows here: not selective at the default share.
    assert.deepEqual([...(await selectiveTypes(db.pool, schema, ann, "shot", [{ field: "n_tasks" }]))], []);
    selectivity.share = 1;
    try {
      assert.deepEqual([...(await selectiveTypes(db.pool, schema, ann, "shot", [{ field: "n_tasks" }, { field: "code" }]))], ["task"]);
    } finally {
      selectivity.share = 0.1;
      forgetSelectivity();
    }
    // A condition on a JSONB field (no statistics) that keeps most rows is counted, not guessed: not selective.
    const auth = new AuthService(db.pool);
    const u = await auth.createUser({ login: "bidders", name: "Bidders" });
    await perms.saveRole("bidders", "Bidders", [
      ...["project", "person", "shot", "asset"].map((t) => ({ entityType: t, ops: ["view"] as const })),
      { entityType: "task", ops: ["view"], where: { field: "bid", op: "gt", value: 0 } },
    ]);
    await perms.assignRole("bidders", { userId: u.id });
    selectivity.share = 0.5;
    try {
      assert.deepEqual([...(await selectiveTypes(db.pool, schema, await perms.accessFor(u, schema), "shot", [{ field: "n_tasks" }]))], []);
    } finally {
      selectivity.share = 0.1;
      forgetSelectivity();
    }
    // No row condition, a path sort, or a stored field: nothing to decide.
    assert.deepEqual([...(await selectiveTypes(db.pool, schema, undefined, "shot", [{ field: "n_tasks" }]))], []);
    assert.deepEqual([...(await selectiveTypes(db.pool, schema, ann, "task", [{ field: "entity:shot.n_tasks" }, { field: "name" }]))], []);
  });

  for (const share of [0.1, 1]) test(`under a row condition, whole-set sorts agree with the values shown (${share === 1 ? "grouped pass" : "lookup per row"})`, async () => {
    selectivity.share = share;
    forgetSelectivity();
    try {
    const ann = await access("ann");
    const sorted = async (type: string, field: string, dir: "asc" | "desc") =>
      (await queryRecords(db.pool, schema, { type, sort: [{ field, dir }, { field: "id" }] }, ann)).records.map((r) => [r.id, r.fields[field] ?? null]);
    for (const [field, dir] of [["n_tasks", "desc"], ["n_tasks", "asc"], ["last_due", "desc"], ["anim_status", "asc"], ["first_start", "desc"], ["n_mine", "desc"]] as const) {
      const rows = await sorted("shot", field, dir);
      const values = rows.map(([, v]) => v);
      // The order follows the values the page shows (computed per row); empty sorts as the largest value, as in SQL.
      const rank = (v: unknown) => (v === null ? Infinity : typeof v === "number" ? v : String(v));
      const expected = [...values].sort((a, b) => {
        const x = rank(a), y = rank(b);
        if (x === y) return 0;
        // Mixed text and Infinity: Infinity is the larger.
        const less = x === Infinity ? false : y === Infinity ? true : x < y;
        return less === (dir === "asc") ? -1 : 1;
      });
      assert.deepEqual(values, expected, `${field} ${dir}`);
    }
    // Ann's tasks: anim1 and anim2 on s1, so s1 first with 2, the others 0, in id order.
    assert.deepEqual(await sorted("shot", "n_tasks", "desc"), [[ids.s1, 2], [ids.s2, 0], [ids.s3, 0]]);
    assert.deepEqual((await sorted("shot", "anim_status", "asc"))[0], [ids.s1, "wtg"]);
    // Through a multi link: people by the tasks Ann may see that name them.
    assert.deepEqual(await sorted("person", "n_tasks", "desc"), [[ids.Ann, 2], [ids.Bob, 1]]);
    // Keyset pages over a grouped sort give the same order.
    const order: number[] = [];
    let cursor: string | null = null;
    do {
      const page = await queryRecords(db.pool, schema, { type: "shot", sort: [{ field: "n_tasks", dir: "desc" }, { field: "code" }], limit: 1, cursor }, ann);
      order.push(...page.records.map((r) => r.id));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(order, [ids.s1, ids.s2, ids.s3]);
    assert.deepEqual(await queryIds(db.pool, schema, { type: "shot", sort: [{ field: "n_tasks", dir: "desc" }, { field: "code" }] }, ann), [ids.s1, ids.s2, ids.s3]);
    } finally {
      selectivity.share = 0.1;
      forgetSelectivity();
    }
  });

  test("query fields are never written, and records from writes leave them out", async () => {
    const s1 = { type: "shot", id: ids.s1! };
    const current = (await shots({ filter: { field: "code", op: "is", value: "s1" } }))[0]!;
    await assert.rejects(applyBatch(db.pool, schema, null, [{ op: "update", type: "shot", id: s1.id, version: current.version, fields: { n_tasks: 9 } }]), WriteError);
    await assert.rejects(applyBatch(db.pool, schema, null, [{ op: "create", type: "shot", fields: { project: P1, code: "s9", bid_sum: 1 } }]), WriteError);
    await assert.rejects(applyBatch(db.pool, schema, null, [{ op: "update", type: "shot", id: s1.id, version: current.version, fields: {}, compute: { n_tasks: { add: 1 } } }]), WriteError);
    const w = await applyBatch(db.pool, schema, null, [{ op: "update", type: "shot", id: s1.id, version: current.version, fields: { code: "s1" } }]);
    assert.equal("n_tasks" in w.records[0]!.fields, false);
  });

  test("columns_stale refresh: a { field } column", async () => {
    const out = await computeColumns(db.pool, schema, await access("ann"), "shot", [ids.s1!, ids.s2!], [{ field: "n_tasks" }]);
    assert.deepEqual([out.get(ids.s1!)!.n_tasks, out.get(ids.s2!)!.n_tasks], [2, 0]);
    await assert.rejects(computeColumns(db.pool, schema, await access("ann"), "shot", [ids.s1!], [{ field: "code" }]), QueryError);
  });

  for (const share of [0.1, 1]) test(`grouping by and summarizing query fields, per reader (${share === 1 ? "grouped pass" : "lookup per row"})`, async () => {
    selectivity.share = share;
    forgetSelectivity();
    try {
      const run = async (query: Record<string, unknown>, a?: Access, type = "shot") => (await runAggregates(db.pool, schema, { type, queries: [query as never] }, a))[0]!;
      const groups = (r: { groups: Array<{ by: unknown[]; count: number; values: Record<string, unknown> }> }) => r.groups.map((g) => [g.by[0], g.count]);
      // All tasks: s1 has 3, s2 1, s3 none (0, not empty).
      assert.deepEqual(groups(await run({ groupBy: [{ field: "n_tasks" }] })), [[0, 1], [1, 1], [3, 1]]);
      const sums = await run({ aggregates: [{ op: "sum", field: "bid_sum" }, { op: "avg", field: "n_tasks" }, { op: "max", field: "last_due" }, { op: "percent", field: "anim_status", values: ["wtg"] }] });
      assert.deepEqual([sums.values["bid_sum:sum"], Number(sums.values["n_tasks:avg"]), sums.values["last_due:max"], Math.round(Number(sums.values["anim_status:percent"]))], [11, 4 / 3, "2026-11-10", 33]);
      // Per group: open tasks by the latest anim status.
      const nested = await run({ groupBy: [{ field: "anim_status" }], aggregates: [{ op: "sum", field: "n_open" }] });
      assert.deepEqual(nested.groups.map((g) => [g.by[0], g.count, g.values["n_open:sum"]]), [["wtg", 1, 2], [null, 2, 0]]);
      // Buckets: numbers by width, dates by month.
      assert.deepEqual(groups(await run({ groupBy: [{ field: "n_tasks", bucket: { width: 2 } }] })), [[0, 2], [2, 1]]);
      assert.deepEqual(groups(await run({ groupBy: [{ field: "last_due", bucket: "month" }] })), [["2026-10-01", 1], ["2026-11-01", 1], [null, 1]]);
      // Ann sees only her tasks (anim1, anim2 on s1): her groups and sums count those alone (rule 3).
      const ann = await access("ann");
      assert.deepEqual(groups(await run({ groupBy: [{ field: "n_tasks" }] }, ann)), [[0, 2], [2, 1]]);
      assert.equal((await run({ aggregates: [{ op: "sum", field: "n_tasks" }] }, ann)).values["n_tasks:sum"], 2);
      // A reader who may not see tasks reads no value: one empty group, an empty sum.
      const notasks = await access("notasks");
      assert.deepEqual(groups(await run({ groupBy: [{ field: "n_tasks" }] }, notasks)), [[null, 3]]);
      assert.equal((await run({ aggregates: [{ op: "sum", field: "bid_sum" }] }, notasks)).values["bid_sum:sum"], null);
      // A reader who may not see bids: a sum of bids is empty for them, a count still counts.
      const nobid = await access("nobid");
      assert.deepEqual(groups(await run({ groupBy: [{ field: "bid_sum" }] }, nobid)), [[null, 3]]);
      // Through a path: tasks by their shot's task count; the asset's task has no shot.
      assert.deepEqual(groups(await run({ groupBy: [{ field: "entity:shot.n_tasks" }] }, undefined, "task")), [[1, 1], [3, 3], [null, 1]]);
      assert.deepEqual(groups(await run({ groupBy: [{ field: "entity:shot.n_tasks" }] }, ann, "task")), [[2, 2]]);
      // The filter panel's sections, with a filter on another query field.
      const counts = await facetCounts(db.pool, schema, { type: "shot", filter: { field: "n_tasks", op: "gt", value: 0 }, sections: [{ field: "anim_status" }, { field: "n_open", order: "count" }] }, ann);
      assert.deepEqual(counts.anim_status!.groups, [{ value: "wtg", count: 1 }]);
      assert.deepEqual(counts.n_open!.groups, [{ value: 2, count: 1 }]);
    } finally {
      selectivity.share = 0.1;
      forgetSelectivity();
    }
  });

  test("the filter panel's counts of a query field follow changes of the records it counts (cache)", async () => {
    const cache = new CountsCache(db.pool);
    const section = async () => (await facetCounts(db.pool, schema, { type: "shot", sections: [{ field: "n_tasks" }] }, undefined, undefined, cache)).n_tasks!.groups;
    const before = await section();
    assert.deepEqual(before, [{ value: 0, count: 1 }, { value: 1, count: 1 }, { value: 3, count: 1 }]);
    assert.deepEqual(await section(), before);
    assert.equal(cache.hits, 1);
    // A task on s3: no shot record changes, but the counts must.
    const made = await applyBatch(db.pool, schema, null, [{ op: "create", type: "task", fields: { project: P1, name: "extra", entity: { type: "shot", id: ids.s3! } } }]);
    assert.deepEqual(await section(), [{ value: 1, count: 2 }, { value: 3, count: 1 }]);
    await applyBatch(db.pool, schema, null, [{ op: "delete", type: "task", id: made.records[0]!.id, version: made.records[0]!.version }]);
  });

  test("definitions are checked", async () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ type: "nope", via: "entity", op: "count" }, /unknown entity type/],
      [{ type: "task", via: "name", op: "count" }, /not a link/],
      [{ type: "task", via: "assignees", op: "count" }, /does not link to "shot"/],
      [{ type: "task", via: "loose", op: "count" }, /fast filter/],
      [{ type: "task", via: "entity", op: "median" }, /op must be/],
      [{ type: "task", via: "entity", op: "count", field: "bid" }, /count takes no field/],
      [{ type: "task", via: "entity", op: "sum", field: "status" }, /sum does not apply/],
      [{ type: "task", via: "entity", op: "max", field: "nope" }, /not a field/],
      [{ type: "task", via: "entity", op: "count", filter: { field: "nope", op: "is_null" } }, /query.filter/],
      [{ type: "task", via: "entity", op: "count", filter: { field: "entity:shot.n_tasks", op: "gt", value: 1 } }, /cannot be used in another query field/],
      [{ type: "task", via: "entity", op: "count", sort: [{ field: "due" }] }, /goes with latest/],
      [{ type: "task", via: "entity", op: "count", extra: 1 }, /unknown key/],
    ];
    for (const [query, message] of bad) await assert.rejects(meta.createField(null, "shot", { key: "bad", label: "Bad", settings: { query } } as never), message, JSON.stringify(query));
    await assert.rejects(meta.createField(null, "shot", { key: "bad", label: "Bad", type: "text", settings: { query: { type: "task", via: "entity", op: "count" } } }), /derived/);
    await assert.rejects(meta.createField(null, "shot", { key: "bad", label: "Bad", filterable: true, settings: { query: { type: "task", via: "entity", op: "count" } } } as never), /computed/);
    await assert.rejects(meta.createField(null, "shot", { key: "bad", label: "Bad" } as never), /needs a type/);
  });

  test("what a query field reads cannot be retired or unindexed while it exists", async () => {
    await assert.rejects(meta.retireField(null, "task", "bid"), /bid_sum/);
    await assert.rejects(meta.retireField(null, "task", "entity"), MetaError);
    await assert.rejects(meta.retireField(null, "task", "name"), /anim_status/);
    await assert.rejects(meta.retireEntityType(null, "task"), /query field/);
    await assert.rejects(new FieldJobs(db.pool).request("task", "entity", false), /needs its index/);
    await assert.rejects(new FieldJobs(db.pool).request("shot", "n_tasks", true), /computed/);
    // The query field itself can be retired, and then what it read can be too.
    await meta.createField(null, "task", { key: "spare", label: "Spare", type: "number" });
    await meta.createField(null, "shot", { key: "spare_sum", label: "Spare sum", settings: { query: { type: "task", via: "entity", op: "sum", field: "spare" } } } as never);
    await assert.rejects(meta.retireField(null, "task", "spare"), /spare_sum/);
    await meta.retireField(null, "shot", "spare_sum");
    await meta.retireField(null, "task", "spare");
    await reload();
  });

  test("a new definition changes the derived type, journaled", async () => {
    await meta.createField(null, "shot", { key: "probe", label: "Probe", settings: { query: { type: "task", via: "entity", op: "count" } } } as never);
    await meta.updateField(null, "shot", "probe", { label: "Latest due", settings: { query: { type: "task", via: "entity", op: "latest", field: "due" } } });
    await reload();
    const f = schema.types.get("shot")!.fields.get("probe")!;
    assert.deepEqual([f.label, f.def.type, f.def.computed], ["Latest due", "date", true]);
    const [s1] = await shots({ sort: [{ field: "code" }] });
    // Newest first by creation; the three tasks share a creation time, so the newest id (anim2) comes first.
    assert.equal(s1!.fields.probe, "2026-11-10");
    await assert.rejects(meta.updateField(null, "shot", "probe", { required: true }), /computed/);
    await assert.rejects(meta.updateField(null, "shot", "code", { settings: { query: { type: "task", via: "entity", op: "count" } } }), /stored field/);
    const ev = await db.pool.query("SELECT changes FROM events WHERE entity_type = '_schema' ORDER BY seq DESC LIMIT 1");
    assert.equal((ev.rows[0].changes as { field: [unknown, { type: string }] }).field[1].type, "date");
    await meta.retireField(null, "shot", "probe");
    await reload();
  });

  test("a row condition naming a query field grants nothing", async () => {
    const auth = new AuthService(db.pool);
    const u = await auth.createUser({ login: "busy", name: "Busy shots" });
    await perms.saveRole("busy", "Busy", [{ entityType: "shot", ops: ["view"], where: { field: "n_tasks", op: "gt", value: 0 } }]);
    await perms.assignRole("busy", { userId: u.id });
    await assert.rejects(queryRecords(db.pool, schema, { type: "shot" }, await perms.accessFor(u, schema)), QueryError);
  });

  test("a retired query field comes back only if its definition still checks", async () => {
    await meta.createField(null, "task", { key: "link2", label: "Link 2", type: "entity", filterable: true, settings: { targets: ["shot"] } });
    await meta.createField(null, "shot", { key: "n_link2", label: "Via link 2", settings: { query: { type: "task", via: "link2", op: "count" } } } as never);
    await meta.retireField(null, "shot", "n_link2");
    await meta.retireField(null, "task", "link2");
    await assert.rejects(meta.restoreField(null, "shot", "n_link2"), /query.via/);
    await meta.restoreField(null, "task", "link2");
    await meta.restoreField(null, "shot", "n_link2");
    await meta.retireField(null, "shot", "n_link2");
    await reload();
  });

  test("summary columns, sorts in them and default search leave query fields out", async () => {
    const a = await access("ann");
    await assert.rejects(computeColumns(db.pool, schema, a, "project", [1], [{ summary: { type: "shot", via: "project", op: "sum", field: "n_tasks" } }]), /query field/);
    await assert.rejects(computeColumns(db.pool, schema, a, "project", [1], [{ summary: { type: "shot", via: "project", op: "latest", field: "code", sort: [{ field: "n_tasks" }] } }]), /query field/);
    // A text query field is not searched unless named.
    await meta.createField(null, "shot", { key: "last_name", label: "Last task", settings: { query: { type: "task", via: "entity", op: "latest", field: "name" } } } as never);
    await reload();
    assert.deepEqual((await shots({ filter: { search: "anim" } })).length, 0);
    assert.deepEqual((await shots({ filter: { search: "anim", fields: ["last_name"] } })).map((r) => r.fields.code), ["s1"]);
    await meta.retireField(null, "shot", "last_name");
    await reload();
  });

  test("a schema with query fields exports and imports into an empty server", async () => {
    const doc = await exportSchema(db.pool);
    const target = await createTestDb();
    try {
      const m = new MetaService(target.pool);
      await m.ensureBuiltins();
      const plan = await importSchema(target.pool, m, null, doc);
      assert.ok(plan.fields.includes("shot.n_tasks") && plan.fields.includes("person.n_tasks"));
      const loaded = await m.load();
      assert.deepEqual([loaded.types.get("shot")!.fields.get("anim_status")!.def.type, loaded.types.get("shot")!.fields.get("n_tasks")!.storage.kind], ["status", "query"]);
      // A document whose query field reads a field that is not there is refused before anything changes.
      const broken = structuredClone(doc);
      const shot = broken.entityTypes.find((t) => t.key === "shot")!;
      shot.fields.push({ key: "n_ghost", label: "Ghost", type: "number", required: false, filterable: false, settings: { query: { type: "task", via: "ghost", op: "count" } } });
      await assert.rejects(importSchema(target.pool, m, null, broken), /n_ghost/);
    } finally {
      await target.drop();
    }
  });
});
