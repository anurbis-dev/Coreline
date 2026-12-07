import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch, type WriteOp } from "./write.ts";
import { countRecords, queryRecords, QueryError, type SortKey } from "./query.ts";
import { groupCounts } from "./aggregate.ts";
import type { StoredRecord } from "./records.ts";

describe("queries", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let schema: LoadedSchema;
  let all: StoredRecord[] = [];
  const P1 = { type: "project", id: 1 };
  const P2 = { type: "project", id: 2 };

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "S", statuses: ["wtg", "ip", "rev", "fin"].map((k) => ({ key: k, label: k })) });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text" });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number", filterable: true });
    await meta.createField(null, "task", { key: "due", label: "Due", type: "date" });
    await meta.createField(null, "task", { key: "done", label: "Done", type: "checkbox", filterable: true });
    schema = await meta.load();
    await applyBatch(db.pool, schema, null, [
      { op: "create", type: "project", fields: { name: "One" } },
      { op: "create", type: "project", fields: { name: "Two" } },
    ]);
    const statuses = ["wtg", "ip", "rev", "fin", null];
    const ops: WriteOp[] = Array.from({ length: 157 }, (_, i) => ({
      op: "create",
      type: "task",
      fields: {
        project: i % 3 === 0 ? P2 : P1,
        name: `n${String((i * 37) % 157).padStart(3, "0")}`,
        status: statuses[i % 5],
        bid: i % 7 === 0 ? null : (i * 13) % 10,
        due: i % 4 === 0 ? null : `2026-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 27) + 1).padStart(2, "0")}`,
        done: i % 2 === 0,
      },
    }));
    all = (await applyBatch(db.pool, schema, null, ops)).records;
    const del = all[5]!;
    await applyBatch(db.pool, schema, null, [{ op: "delete", type: "task", id: del.id, version: del.version }]);
    all = all.filter((r) => r.id !== del.id);
  });
  after(() => db.drop());

  // Reference ordering: ASC nulls last, DESC nulls first, id in the direction of the first key.
  function expected(sort: SortKey[], records = all): number[] {
    const cmp = (a: unknown, b: unknown) => (a === b ? 0 : (a as number) < (b as number) ? -1 : 1);
    return [...records]
      .sort((x, y) => {
        for (const s of sort) {
          const a = x.fields[s.field] ?? null;
          const b = y.fields[s.field] ?? null;
          if (a === b) continue;
          if (a === null) return s.dir === "desc" ? -1 : 1;
          if (b === null) return s.dir === "desc" ? 1 : -1;
          return s.dir === "desc" ? -cmp(a, b) : cmp(a, b);
        }
        return sort[0]?.dir === "desc" ? y.id - x.id : x.id - y.id;
      })
      .map((r) => r.id);
  }

  async function allPages(sort: SortKey[], filter?: unknown, limit = 7): Promise<number[]> {
    const ids: number[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 100; guard++) {
      const page = await queryRecords(db.pool, schema, { type: "task", sort, limit, cursor, filter });
      ids.push(...page.records.map((r) => r.id));
      cursor = page.nextCursor;
      if (!cursor) return ids;
    }
    throw new Error("pagination did not end");
  }

  const sorts: SortKey[][] = [
    [],
    [{ field: "status" }],
    [{ field: "status", dir: "desc" }],
    [{ field: "bid", dir: "desc" }, { field: "name" }],
    [{ field: "due" }, { field: "bid", dir: "desc" }],
    [{ field: "done" }, { field: "due", dir: "desc" }, { field: "status" }],
    [{ field: "updated_at", dir: "desc" }],
  ];
  for (const sort of sorts) {
    test(`keyset pages match the full order: ${JSON.stringify(sort)}`, async () => {
      assert.deepEqual(await allPages(sort), expected(sort));
    });
  }

  test("filter, pages, and count agree", async () => {
    const filter = { and: [{ field: "project", op: "is", value: P1 }, { field: "status", op: "in", value: ["ip", "rev"] }] };
    const sort: SortKey[] = [{ field: "bid" }];
    const matching = all.filter((r) => r.projectId === 1 && ["ip", "rev"].includes(r.fields.status as string));
    assert.deepEqual(await allPages(sort, filter, 5), expected(sort, matching));
    assert.equal(await countRecords(db.pool, schema, { type: "task", filter }), matching.length);
  });

  test("group counts per status, empty last", async () => {
    const groups = await groupCounts(db.pool, schema, { type: "task", field: "status" });
    const tally = (v: unknown) => all.filter((r) => (r.fields.status ?? null) === v).length;
    assert.deepEqual(
      groups,
      ["fin", "ip", "rev", "wtg", null].map((v) => ({ value: v, count: tally(v) })),
    );
    const byProject = await groupCounts(db.pool, schema, { type: "task", field: "project", filter: { field: "done", op: "is", value: true } });
    assert.deepEqual(byProject.map((g) => g.value), [P1, P2]);
    assert.equal(
      byProject.reduce((s, g) => s + g.count, 0),
      all.filter((r) => r.fields.done === true).length,
    );
  });

  test("deleted records are hidden unless asked for", async () => {
    assert.equal(await countRecords(db.pool, schema, { type: "task" }), all.length);
    const withDeleted = await queryRecords(db.pool, schema, { type: "task", includeDeleted: true, limit: 1000 });
    assert.equal(withDeleted.records.length, all.length + 1);
    assert.equal(withDeleted.records.filter((r) => r.deleted).length, 1);
  });

  test("rejects bad input", async () => {
    const bad: Array<Parameters<typeof queryRecords>[2]> = [
      { type: "nope" },
      { type: "task", filter: { field: "nope", op: "is", value: 1 } },
      { type: "task", sort: [{ field: "project" }] },
      { type: "task", sort: [{ field: "nope" }] },
      { type: "task", limit: 0 },
      { type: "task", limit: 5000 },
      { type: "task", cursor: "garbage" },
      { type: "task", sort: [{ field: "status" }], cursor: Buffer.from(JSON.stringify({ v: [], id: 1 })).toString("base64url") },
    ];
    for (const input of bad) await assert.rejects(queryRecords(db.pool, schema, input), QueryError, JSON.stringify(input));
  });
});
