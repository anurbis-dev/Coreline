// The aggregation engine (ADR-0048): facet counts and summaries, with fields in real columns and in JSONB.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch, type WriteOp } from "./write.ts";
import { queryIds, queryRecords, QueryError, type SortKey } from "./query.ts";
import { checkDefinition } from "./views.ts";
import { CountsCache } from "./counts-cache.ts";
import { facetCounts, forgetColumnStatistics, groupCounts, panelSectionProblem, runAggregates, type AggregateQuery } from "./aggregate.ts";
import { parseTree, treeCondition, treeNodeCondition } from "@coreline/shared";
import { AuthService, type User } from "../auth/auth.ts";
import { PermissionService, type Access } from "../auth/permissions.ts";

describe("aggregation engine", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let schema: LoadedSchema;
  let perms: PermissionService;
  const users: Record<string, User> = {};
  const access = async (name: string): Promise<Access> => perms.accessFor(users[name]!, schema);
  const P1 = { type: "project", id: 1 };
  const person = (id: number) => ({ type: "person", id });

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "S", statuses: ["wtg", "ip", "rev", "fin"].map((k) => ({ key: k, label: k })) });
    await meta.createEntityType(null, { key: "person", label: "Person", projectScoped: false });
    await meta.createField(null, "person", { key: "name", label: "Name", type: "text" });
    await meta.createEntityType(null, { key: "sequence", label: "Sequence" });
    await meta.createField(null, "sequence", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "sequence", { key: "status", label: "Status", type: "status", settings: { statusList: "st" } });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "shot", { key: "sequence", label: "Sequence", type: "entity", settings: { targets: ["sequence"] } });
    await meta.createField(null, "shot", { key: "tags", label: "Tags", type: "tags" });
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createField(null, "asset", { key: "code", label: "Code", type: "text" });
    // The same task type twice: fields in real columns (fast filters) and in JSONB.
    for (const [key, filterable] of [["task_c", true], ["task_j", false]] as const) {
      await meta.createEntityType(null, { key, label: key });
      const f = (k: string, type: string, settings?: Record<string, unknown>) => meta.createField(null, key, { key: k, label: k, type: type as never, filterable, ...(settings ? { settings } : {}) });
      await f("name", "text");
      await f("status", "status", { statusList: "st" });
      await f("entity", "entity", { targets: ["shot", "asset"] });
      await f("assignees", "multi_entity", { targets: ["person"] });
      await f("tags", "tags");
      await f("kinds", "multi_enum", { values: [{ key: "a", label: "A" }, { key: "b", label: "B" }, { key: "c", label: "C" }] });
      await f("bid", "number");
      await f("due", "date");
      await f("started_at", "datetime");
      await f("approved", "checkbox");
      await meta.createField(null, key, { key: "notes", label: "notes", type: "longtext" });
    }
    schema = await meta.load();
    const seed = await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "One" } },
      { op: "create", type: "person", fields: { name: "Ann" } },
      { op: "create", type: "person", fields: { name: "Bob" } },
      { op: "create", type: "person", fields: { name: "Chen" } },
      { op: "create", type: "sequence", ref: "sq1", fields: { project: P1, code: "sq1", status: "ip" } },
      { op: "create", type: "shot", ref: "s1", fields: { project: P1, code: "s1", sequence: { type: "sequence", ref: "sq1" }, tags: ["hero"] } },
      { op: "create", type: "shot", ref: "s2", fields: { project: P1, code: "s2", sequence: { type: "sequence", ref: "sq1" }, tags: [] } },
      { op: "create", type: "shot", ref: "s3", fields: { project: P1, code: "s3", tags: ["hero", "night"] } },
      { op: "create", type: "asset", ref: "a1", fields: { project: P1, code: "a1" } },
    ]);
    assert.equal(seed.records.filter((r) => r.type === "person").map((r) => r.id).join(), "1,2,3");
    const ref = (type: string, code: string) => ({ type, id: seed.records.find((r) => r.type === type && r.fields.code === code)!.id });
    const rows = [
      { name: "t1", status: "ip", entity: ref("shot", "s1"), assignees: [person(1)], tags: ["anim", "urgent"], kinds: ["a"], bid: 3, due: "2026-11-02", started_at: "2026-10-20T23:30:00Z", approved: false },
      { name: "t2", status: "rev", entity: ref("shot", "s1"), assignees: [person(2), person(3)], tags: ["comp"], kinds: ["a", "b"], bid: 1.5, due: "2026-11-15", started_at: "2026-10-25T18:30:00Z", approved: true },
      { name: "t3", status: "fin", entity: ref("shot", "s2"), assignees: [person(1)], tags: [], kinds: [], bid: 5, due: "2026-10-01", approved: true },
      { name: "t4", status: "ip", entity: ref("asset", "a1"), assignees: [], bid: 0, approved: false },
      { name: "t5", entity: ref("shot", "s3"), assignees: [person(3)], tags: ["urgent"], kinds: ["c"], due: "2026-11-03", started_at: "2026-11-01T01:00:00Z", approved: false },
    ];
    const ops: WriteOp[] = ["task_c", "task_j"].flatMap((type) => rows.map((fields): WriteOp => ({ op: "create", type, fields: { project: P1, ...fields } })));
    // A deleted task never counts.
    ops.push({ op: "create", type: "task_c", fields: { project: P1, name: "gone", status: "ip" } }, { op: "create", type: "task_j", fields: { project: P1, name: "gone", status: "ip" } });
    const w = await applyBatch(db.pool, schema, null, ops);
    const gone = w.records.filter((r) => r.fields.name === "gone");
    await applyBatch(db.pool, schema, null, gone.map((r) => ({ op: "delete" as const, type: r.type, id: r.id, version: r.version })));

    const auth = new AuthService(db.pool);
    perms = new PermissionService(db.pool);
    users.ann = await auth.createUser({ login: "ann", name: "Ann", person: person(1) });
    users.seqless = await auth.createUser({ login: "seqless", name: "No sequences" });
    users.nobid = await auth.createUser({ login: "nobid", name: "No bids" });
    const others = ["project", "person", "shot", "asset"].map((t) => ({ entityType: t, ops: ["view"] as const }));
    await perms.saveRole("mine", "Mine", [...others, { entityType: "sequence", ops: ["view"] }, ...["task_c", "task_j"].map((t) => ({ entityType: t, ops: ["view"] as const, where: { field: "assignees", op: "contains", value: { me: true } } }))]);
    // Sequences are visible as a type, but no sequence passes the row condition: hops through them read as empty.
    await perms.saveRole("seqless", "Seqless", [...others, { entityType: "sequence", ops: ["view"], where: { field: "code", op: "is", value: "nope" } }, ...["task_c", "task_j"].map((t) => ({ entityType: t, ops: ["view"] as const }))]);
    await perms.saveRole("nobid", "No bids", [...others, { entityType: "sequence", ops: ["view"] }, ...["task_c", "task_j"].map((t) => ({ entityType: t, ops: ["view"] as const, fields: { view: ["name", "status", "tags"] } }))]);
    await perms.assignRole("mine", { userId: users.ann.id });
    await perms.assignRole("seqless", { userId: users.seqless.id });
    await perms.assignRole("nobid", { userId: users.nobid.id });
  });
  after(() => db.drop());

  const counts = (groups: Array<{ value: unknown; count: number }>) => groups.map((g) => [g.value, g.count]);

  for (const type of ["task_c", "task_j"]) {
    describe(type === "task_c" ? "fields in columns" : "fields in JSONB", () => {
      const group = async (field: string, extra: Record<string, unknown> = {}, a?: Access) => counts(await groupCounts(db.pool, schema, { type, field, ...extra }, a));

      test("single values, ordered by value with empty last", async () => {
        assert.deepEqual(await group("status"), [["fin", 1], ["ip", 2], ["rev", 1], [null, 1]]);
        assert.deepEqual(await group("approved"), [[false, 3], [true, 2]]);
        assert.deepEqual(await group("bid"), [[0, 1], [1.5, 1], [3, 1], [5, 1], [null, 1]]);
        assert.deepEqual(await group("entity", { filter: { field: "entity", op: "type_is", value: "asset" } }), [[{ type: "asset", id: 1 }, 1]]);
      });

      test("multi-value fields count a record once per value, an empty list once as empty", async () => {
        assert.deepEqual(await group("tags"), [["anim", 1], ["comp", 1], ["urgent", 2], [null, 2]]);
        assert.deepEqual(await group("assignees"), [[person(1), 2], [person(2), 1], [person(3), 2], [null, 1]]);
        assert.deepEqual(await group("kinds"), [["a", 2], ["b", 1], ["c", 1], [null, 2]]);
      });

      test("link paths, including a list at the end", async () => {
        assert.deepEqual(await group("entity:shot.sequence"), [[{ type: "sequence", id: 1 }, 3], [null, 2]]);
        assert.deepEqual(await group("entity:shot.sequence.status"), [["ip", 3], [null, 2]]);
        assert.deepEqual(await group("entity:shot.tags"), [["hero", 3], ["night", 1], [null, 2]]);
        assert.deepEqual(await group("entity:asset.code"), [["a1", 1], [null, 4]]);
      });

      test("date, date-time and number buckets", async () => {
        assert.deepEqual(await group("due", { bucket: "week" }), [["2026-09-28", 1], ["2026-11-02", 2], ["2026-11-09", 1], [null, 1]]);
        assert.deepEqual(await group("due", { bucket: "month" }), [["2026-10-01", 1], ["2026-11-01", 3], [null, 1]]);
        assert.deepEqual(await group("started_at", { bucket: "day" }), [["2026-10-20", 1], ["2026-10-25", 1], ["2026-11-01", 1], [null, 2]]);
        assert.deepEqual(await group("started_at", { bucket: "day", timeZone: "Asia/Tokyo" }), [["2026-10-21", 1], ["2026-10-26", 1], ["2026-11-01", 1], [null, 2]]);
        assert.deepEqual(await group("bid", { bucket: { width: 2 } }), [[0, 2], [2, 1], [4, 1], [null, 1]]);
      });

      test("sections in one round: each ignores its own selection", async () => {
        const r = await facetCounts(db.pool, schema, {
          type,
          sections: [
            { field: "status", selection: { field: "status", op: "in", value: ["ip"] } },
            { field: "tags", selection: { field: "tags", op: "contains_any", value: ["urgent"] } },
            { key: "seq", field: "entity:shot.sequence" },
          ],
        });
        assert.deepEqual(counts(r.status!.groups), [["ip", 1], [null, 1]]);
        assert.equal(r.status!.total, 2);
        assert.deepEqual(counts(r.tags!.groups), [["anim", 1], ["urgent", 1], [null, 1]]);
        assert.equal(r.tags!.total, 2, "the total counts records, not values");
        assert.deepEqual(counts(r.seq!.groups), [[{ type: "sequence", id: 1 }, 1]], "every selection applies to a section without one");
        assert.equal(r.seq!.truncated, false);
      });

      test("a tree section's pieces: within narrows one piece, a group ignores its own selection (ADR-0094)", async () => {
        const tree = parseTree("entity:shot>sequence")!;
        const sq1 = { type: "sequence", id: 1 };
        const s1 = (await queryRecords(db.pool, schema, { type: "shot", filter: { field: "code", op: "is", value: "s1" } })).records[0]!;
        const r = await facetCounts(db.pool, schema, {
          type,
          sections: [
            { key: "status", field: "status", selection: { field: "status", op: "in", value: ["ip", "fin"] } },
            { key: "tree", field: tree.fields[0]!, group: "tree", within: tree.scope, selection: treeCondition(tree, [{ level: 1, value: { type: "shot", id: s1.id } }])! },
            { key: "tree#sq1", field: tree.fields[1]!, group: "tree", within: treeNodeCondition(tree, 0, sq1) },
            { key: "tree#none", field: tree.fields[1]!, group: "tree", within: treeNodeCondition(tree, 0, null) },
          ],
        });
        assert.deepEqual(counts(r.status!.groups), [["ip", 1], ["rev", 1]], "the tree's ticks apply to other sections, its within does not");
        assert.deepEqual(counts(r.tree!.groups), [[sq1, 2]], "tasks on shots only, the status ticks applied, the tree's own not");
        assert.deepEqual(counts(r["tree#sq1"]!.groups).map(([, n]) => n), [1, 1]);
        assert.deepEqual(counts(r["tree#none"]!.groups), [], "t5 has no status, so the status ticks leave nothing");
        await assert.rejects(facetCounts(db.pool, schema, { type, sections: [{ field: "status", within: { field: "nope", op: "is_null" } }] }), /section 0 within/);
      });

      test("which trees a reader can count (ADR-0094)", async () => {
        assert.equal(panelSectionProblem(schema, type, { field: "entity:shot>sequence" }), null);
        assert.equal(panelSectionProblem(schema, type, { field: "entity:shot>sequence>status" }), null);
        assert.match(panelSectionProblem(schema, type, { field: "entity:shot>tags" }) ?? "", /not a list/);
        assert.match(panelSectionProblem(schema, type, { field: "entity:shot>code>x" }) ?? "", /level/);
        assert.match(panelSectionProblem(schema, type, { field: "entity>sequence" }) ?? "", /level/);
        assert.match(panelSectionProblem(schema, type, { field: "entity:shot>sequence", bucket: "week" }) ?? "", /bucket/);
        assert.match(panelSectionProblem(schema, type, { field: "entity:shot>>x" }) ?? "", /expected a tree/);
        assert.equal(panelSectionProblem(schema, type, { field: "status" }), null);
        assert.match(panelSectionProblem((await access("nobid")).schema, type, { field: "entity:shot>sequence" }) ?? "", /level/, "a hidden leaf field hides the tree");
      });

      test("ordered by count and cut at the limit", async () => {
        const r = await facetCounts(db.pool, schema, { type, sections: [{ field: "assignees", order: "count", limit: 2 }] });
        assert.deepEqual(counts(r.assignees!.groups), [[person(1), 2], [person(3), 2]]);
        assert.equal(r.assignees!.truncated, true);
        assert.equal(r.assignees!.total, 5);
      });

      test("the reader's permissions: own rows, hops and fields", async () => {
        assert.deepEqual(await group("status", {}, await access("ann")), [["fin", 1], ["ip", 1]]);
        // The link on a visible shot is a visible value, as in path columns; the hidden sequence's own fields are not.
        assert.deepEqual(await group("entity:shot.sequence", {}, await access("seqless")), [[{ type: "sequence", id: 1 }, 3], [null, 2]]);
        assert.deepEqual(await group("entity:shot.sequence.status", {}, await access("seqless")), [[null, 5]], "a hidden sequence counts as empty");
        const nobid = await access("nobid");
        await assert.rejects(groupCounts(db.pool, schema, { type, field: "bid" }, nobid), QueryError);
        await assert.rejects(runAggregates(db.pool, schema, { type, queries: [{ aggregates: [{ op: "sum", field: "bid" }] }] }, nobid), QueryError);
        await assert.rejects(facetCounts(db.pool, schema, { type, sections: [{ field: "status", selection: { field: "bid", op: "gt", value: 1 } }] }, nobid), /section 0 selection/);
      });

      test("summaries over the whole filter", async () => {
        const [r] = await runAggregates(db.pool, schema, {
          type,
          queries: [
            {
              aggregates: [
                { op: "count" },
                { op: "sum", field: "bid" },
                { op: "avg", field: "bid" },
                { op: "min", field: "bid" },
                { op: "max", field: "bid" },
                { op: "earliest", field: "due" },
                { op: "latest", field: "due" },
                { op: "latest", field: "started_at" },
                { op: "count_value", field: "due" },
                { op: "count_empty", field: "due" },
                { op: "count_distinct", field: "tags" },
                { op: "count_distinct", field: "entity" },
                { op: "breakdown", field: "status" },
                { op: "breakdown", field: "tags" },
                { op: "percent", field: "status", values: ["fin", "rev"] },
                { key: "approved", op: "percent", field: "approved", values: [true] },
                { op: "max", field: "entity:shot.code" },
              ],
            },
          ],
        });
        assert.equal(r!.count, 5);
        assert.deepEqual(r!.values, {
          count: 5,
          "bid:sum": 9.5,
          "bid:avg": 2.375,
          "bid:min": 0,
          "bid:max": 5,
          "due:earliest": "2026-10-01",
          "due:latest": "2026-11-15",
          "started_at:latest": "2026-11-01T01:00:00.000Z",
          "due:count_value": 4,
          "due:count_empty": 1,
          "tags:count_distinct": 3,
          "entity:count_distinct": 4,
          "status:breakdown": [
            { value: "ip", count: 2 },
            { value: "fin", count: 1 },
            { value: "rev", count: 1 },
            { value: null, count: 1 },
          ],
          "tags:breakdown": [
            { value: "urgent", count: 2 },
            { value: null, count: 2 },
            { value: "anim", count: 1 },
            { value: "comp", count: 1 },
          ],
          "status:percent": 40,
          approved: 40,
          "entity:shot.code:max": "s3",
        });
        assert.deepEqual(r!.groups, []);
      });

      test("summaries per group, on several levels, and through a list level", async () => {
        const q: AggregateQuery = {
          groupBy: [{ field: "status" }, { field: "entity:shot.sequence" }],
          aggregates: [{ op: "sum", field: "bid" }, { op: "breakdown", field: "tags" }, { op: "count_distinct", field: "tags" }],
        };
        const [r] = await runAggregates(db.pool, schema, { type, queries: [q] });
        const sq1 = { type: "sequence", id: 1 };
        assert.equal(r!.count, 5);
        assert.equal(r!.values["bid:sum"], 9.5);
        const level1 = r!.groups.filter((g) => g.by.length === 1);
        assert.deepEqual(
          level1.map((g) => [g.by[0], g.count, g.values["bid:sum"], g.values["tags:count_distinct"]]),
          [
            ["fin", 1, 5, 0],
            ["ip", 2, 3, 2],
            ["rev", 1, 1.5, 1],
            [null, 1, null, 1],
          ],
        );
        assert.deepEqual(level1[1]!.values["tags:breakdown"], [
          { value: "anim", count: 1 },
          { value: "urgent", count: 1 },
          { value: null, count: 1 },
        ]);
        assert.deepEqual(
          r!.groups.filter((g) => g.by.length === 2).map((g) => [g.by, g.count]),
          [
            [["fin", sq1], 1],
            [["ip", sq1], 1],
            [["ip", null], 1],
            [["rev", sq1], 1],
            [[null, null], 1],
          ],
        );

        // Grouped by a list, the totals still count each record once.
        const [byTag] = await runAggregates(db.pool, schema, { type, queries: [{ groupBy: [{ field: "tags" }], aggregates: [{ op: "sum", field: "bid" }, { op: "breakdown", field: "status" }] }] });
        assert.equal(byTag!.count, 5);
        assert.equal(byTag!.values["bid:sum"], 9.5);
        assert.deepEqual(
          byTag!.groups.map((g) => [g.by[0], g.count, g.values["bid:sum"]]),
          [
            ["anim", 1, 3],
            ["comp", 1, 1.5],
            ["urgent", 2, 3],
            [null, 2, 5],
          ],
        );
        assert.deepEqual(byTag!.groups[2]!.values["status:breakdown"], [
          { value: "ip", count: 1 },
          { value: null, count: 1 },
        ]);
      });

      test("a list grouped by and aggregated counts the records' other elements too", async () => {
        const [r] = await runAggregates(db.pool, schema, {
          type,
          queries: [{ groupBy: [{ field: "tags" }], aggregates: [{ op: "count_distinct", field: "tags" }, { op: "breakdown", field: "tags" }] }],
        });
        const urgent = r!.groups.find((g) => g.by[0] === "urgent")!;
        // t1 is anim + urgent, t5 is urgent: in the "urgent" group both anim and urgent appear.
        assert.equal(urgent.values["tags:count_distinct"], 2);
        assert.deepEqual(urgent.values["tags:breakdown"], [
          { value: "urgent", count: 2 },
          { value: "anim", count: 1 },
        ]);
        assert.equal(r!.values["tags:count_distinct"], 3);
      });

      test("a breakdown of the field grouped by keeps its values", async () => {
        const [r] = await runAggregates(db.pool, schema, { type, queries: [{ groupBy: [{ field: "status" }], aggregates: [{ op: "breakdown", field: "status" }] }] });
        assert.deepEqual(r!.values["status:breakdown"], [
          { value: "ip", count: 2 },
          { value: "fin", count: 1 },
          { value: "rev", count: 1 },
          { value: null, count: 1 },
        ]);
        assert.deepEqual(r!.groups[1]!.values["status:breakdown"], [{ value: "ip", count: 2 }]);
      });

      test("nested levels are cut within their kept parents", async () => {
        const [r] = await runAggregates(db.pool, schema, { type, queries: [{ groupBy: [{ field: "status" }, { field: "tags" }], limit: 1 }] });
        // Level 1 keeps "fin" (first by value); level 2 keeps one group under it and none under the cut parents.
        assert.deepEqual(
          r!.groups.map((g) => g.by),
          [["fin"], ["fin", null]],
        );
        assert.equal(r!.truncated, true);
        // Ordered by count, nested levels could not be cut in SQL: refused rather than returned whole.
        await assert.rejects(runAggregates(db.pool, schema, { type, queries: [{ groupBy: [{ field: "status" }, { field: "assignees" }], limit: 1, order: "count" }] }), /one group level/);
        const [byCount] = await runAggregates(db.pool, schema, { type, queries: [{ groupBy: [{ field: "assignees" }], limit: 1, order: "count" }] });
        assert.deepEqual(byCount!.groups.map((g) => [g.by, g.count]), [[[person(1)], 2]]);
      });

      test("sorting by a link path, page by page, under the reader's permissions", async () => {
        const names = async (sort: SortKey[], a?: Access, limit = 2) => {
          const out: string[] = [];
          let cursor: string | null = null;
          do {
            const page = await queryRecords(db.pool, schema, { type, sort, limit, cursor }, a);
            out.push(...page.records.map((r) => r.fields.name as string));
            cursor = page.nextCursor;
          } while (cursor);
          return out;
        };
        // Shots s1, s1, s2, an asset (no shot), s3: ties by id, empty last ascending and first descending.
        assert.deepEqual(await names([{ field: "entity:shot.code" }]), ["t1", "t2", "t3", "t5", "t4"]);
        assert.deepEqual(await names([{ field: "entity:shot.code", dir: "desc" }]), ["t4", "t5", "t3", "t2", "t1"]);
        assert.deepEqual(await names([{ field: "entity:shot.code" }], undefined, 1000), ["t1", "t2", "t3", "t5", "t4"]);
        // Two hops; a sequence the reader may not see sorts as empty.
        const bySeq: SortKey[] = [{ field: "entity:shot.sequence.code", dir: "desc" }, { field: "name" }];
        assert.deepEqual(await names(bySeq), ["t4", "t5", "t1", "t2", "t3"]);
        assert.deepEqual(await names(bySeq, await access("seqless")), ["t1", "t2", "t3", "t4", "t5"]);
        const ids = await queryIds(db.pool, schema, { type, sort: [{ field: "entity:shot.code", dir: "desc" }] });
        assert.equal(ids.length, 5);
        await assert.rejects(queryRecords(db.pool, schema, { type, sort: [{ field: "entity:shot.tags" }] }), /cannot sort/);
        await assert.rejects(queryRecords(db.pool, schema, { type, sort: [{ field: "entity.code" }] }), /several types/);
        // Saved views take path sorts and path grouping, but not a path to a field that cannot be sorted.
        const a = await access("seqless");
        assert.doesNotThrow(() => checkDefinition(db.pool, schema, a, type, { sort: [{ field: "entity:shot.code" }], groupBy: "entity:shot.sequence" }));
        assert.throws(() => checkDefinition(db.pool, schema, a, type, { sort: [{ field: "entity:shot.tags" }] }), /cannot sort/);
        assert.throws(() => checkDefinition(db.pool, schema, a, type, { groupBy: "entity:shot.nope" }), /unknown group field/);
      });

      test("section counts are cached until the journal shows a change they depend on", async () => {
        const cache = new CountsCache(db.pool);
        const sections = [{ field: "status" }, { field: "tags" }, { key: "seq", field: "entity:shot.sequence.status" }];
        const run = (a?: Access, extra: Array<{ field: string; selection?: unknown }> = sections) => facetCounts(db.pool, schema, { type, sections: extra }, a, undefined, cache);
        const first = await run();
        assert.deepEqual([cache.hits, cache.misses], [0, 3]);
        assert.deepEqual(await run(), first);
        assert.deepEqual([cache.hits, cache.misses], [3, 3], "the same request again comes from the cache");

        // Ticking a status: its own section's filter is unchanged (hit); the other two are counted again.
        const ticked = sections.map((s) => (s.field === "status" ? { ...s, selection: { field: "status", op: "in", value: ["ip"] } } : s));
        await run(undefined, ticked);
        assert.deepEqual([cache.hits, cache.misses], [4, 5]);

        // Another reader's rules never share entries; their counts are their own.
        const annCounts = await run(await access("ann"));
        assert.deepEqual(counts(annCounts.status!.groups), [["fin", 1], ["ip", 1]]);
        assert.equal(cache.misses, 8);

        // A change to a type the counts do not depend on keeps them; a change to a sequence drops only the path section.
        const person = (await queryRecords(db.pool, schema, { type: "person", limit: 1 })).records[0]!;
        await applyBatch(db.pool, schema, null, [{ op: "update", type: "person", id: person.id, version: person.version, fields: { name: "Ann B" } }]);
        await run();
        assert.deepEqual([cache.hits, cache.misses], [7, 8]);
        const sq = (await queryRecords(db.pool, schema, { type: "sequence", limit: 1 })).records[0]!;
        await applyBatch(db.pool, schema, null, [{ op: "update", type: "sequence", id: sq.id, version: sq.version, fields: { status: "fin" } }]);
        const afterSeq = await run();
        assert.deepEqual([cache.hits, cache.misses], [9, 9]);
        assert.deepEqual(counts(afterSeq.seq!.groups), [["fin", 3], [null, 2]]);

        // A change to the type itself drops every section of it, and the new counts are right.
        const t = (await queryRecords(db.pool, schema, { type, filter: { field: "name", op: "is", value: "t3" } })).records[0]!;
        await applyBatch(db.pool, schema, null, [{ op: "update", type, id: t.id, version: t.version, fields: { status: "ip" } }]);
        const afterTask = await run();
        assert.deepEqual([cache.hits, cache.misses], [9, 12]);
        assert.deepEqual(counts(afterTask.status!.groups), [["ip", 3], ["rev", 1], [null, 1]]);
        // Put things back for the tests that follow.
        await applyBatch(db.pool, schema, null, [
          { op: "update", type, id: t.id, version: t.version + 1, fields: { status: "fin" } },
          { op: "update", type: "sequence", id: sq.id, version: sq.version + 1, fields: { status: "ip" } },
          { op: "update", type: "person", id: person.id, version: person.version + 1, fields: { name: "Ann" } },
        ]);
      });

      test("lists counted per distinct list give the per-record counts", async () => {
        // Count-only queries over a list count rows per distinct list first; a query with another aggregate counts per
        // record. Both must give the same groups: lists, a list through a link hop, two list levels, and a cut by count.
        const cases: AggregateQuery[] = [
          { groupBy: [{ field: "tags" }] },
          { groupBy: [{ field: "assignees" }] },
          { groupBy: [{ field: "kinds" }] },
          { groupBy: [{ field: "entity:shot.tags" }] },
          { groupBy: [{ field: "entity:shot.sequence" }] },
          { groupBy: [{ field: "tags" }, { field: "assignees" }] },
          { groupBy: [{ field: "status" }, { field: "kinds" }] },
          { groupBy: [{ field: "assignees" }], order: "count", limit: 2 },
        ];
        const shape = (r: { groups: Array<{ by: unknown[]; count: number }>; count: number; truncated: boolean }) => ({ groups: r.groups.map((g) => [g.by, g.count]), count: r.count, truncated: r.truncated });
        for (const q of cases) {
          const [pre] = await runAggregates(db.pool, schema, { type, queries: [q] });
          const [perRecord] = await runAggregates(db.pool, schema, { type, queries: [{ ...q, aggregates: [{ op: "count" }] }] });
          assert.deepEqual(shape(pre!), shape(perRecord!), JSON.stringify(q));
        }
      });

      test("buckets and link hops counted per raw value give the per-record counts", async () => {
        // Count-only queries count rows per raw value first: a date bucket always, a number bucket when the planner
        // statistics say the column has few values, and link hops looked up once per link value.
        await db.pool.query(`ANALYZE "e_${type}"`);
        forgetColumnStatistics();
        const cases: AggregateQuery[] = [
          { groupBy: [{ field: "due", bucket: "week" }] },
          { groupBy: [{ field: "due", bucket: "day" }] },
          { groupBy: [{ field: "bid", bucket: { width: 2 } }] },
          { groupBy: [{ field: "started_at", bucket: "day" }] },
          { groupBy: [{ field: "entity:shot.sequence" }] },
          { groupBy: [{ field: "entity:shot.sequence.code" }] },
          { groupBy: [{ field: "entity:shot.sequence.status" }, { field: "due", bucket: "month" }] },
          { groupBy: [{ field: "status" }, { field: "bid", bucket: { width: 0.5 } }] },
          { groupBy: [{ field: "entity:shot.code" }], order: "count", limit: 1 },
        ];
        const shape = (r: { groups: Array<{ by: unknown[]; count: number }>; count: number; truncated: boolean }) => ({ groups: r.groups.map((g) => [g.by, g.count]), count: r.count, truncated: r.truncated });
        for (const q of cases) {
          const [pre] = await runAggregates(db.pool, schema, { type, queries: [q] });
          const [perRecord] = await runAggregates(db.pool, schema, { type, queries: [{ ...q, aggregates: [{ op: "count" }] }] });
          assert.deepEqual(shape(pre!), shape(perRecord!), JSON.stringify(q));
        }
        // A reader who sees no sequence: the hops after the count still read as empty.
        const seqless = await access("seqless");
        const [hidden] = await runAggregates(db.pool, schema, { type, queries: [{ groupBy: [{ field: "entity:shot.sequence.code" }] }] }, seqless);
        assert.deepEqual(hidden!.groups.map((g) => [g.by, g.count]), [[[null], 5]]);
      });

      test("bad requests are refused", async () => {
        const bad: AggregateQuery[] = [
          { aggregates: [{ op: "sum", field: "name" }] },
          { aggregates: [{ op: "nope" as never, field: "bid" }] },
          { aggregates: [{ op: "count", field: "bid" }] },
          { aggregates: [{ op: "percent", field: "status" }] },
          { aggregates: [{ op: "percent", field: "status", values: ["bogus"] }] },
          { aggregates: [{ op: "sum", field: "bid" }, { op: "sum", field: "bid" }] },
          { aggregates: [{ op: "sum", field: "assignees.name" }] },
          { groupBy: [{ field: "started_at" }] },
          { groupBy: [{ field: "notes" }] },
          { groupBy: [{ field: "status", bucket: "week" }] },
          { groupBy: [{ field: "bid", bucket: { width: 0 } }] },
          { groupBy: [{ field: "due", bucket: "fortnight" as never }] },
          { groupBy: [{ field: "status" }, { field: "tags" }, { field: "bid" }, { field: "due" }] },
          { limit: 0 },
        ];
        for (const q of bad) await assert.rejects(runAggregates(db.pool, schema, { type, queries: [q] }), QueryError, JSON.stringify(q));
        await assert.rejects(runAggregates(db.pool, schema, { type, timeZone: "Mars/Olympus", queries: [{}] }), /time zone/);
        await assert.rejects(facetCounts(db.pool, schema, { type, sections: [{ field: "status" }, { field: "status" }] }), /used twice/);
      });
    });
  }
});
