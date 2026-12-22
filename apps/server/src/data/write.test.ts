import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MetaService, type LoadedSchema } from "../meta/meta.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";
import { applyBatch, ConflictError, StaleSchemaError, WriteError } from "./write.ts";
import { appendEvents } from "../journal.ts";
import type { StoredRecord } from "./records.ts";

describe("batch writes with journal", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let meta: MetaService;
  let schema: LoadedSchema;
  const P = { type: "project", id: 1 };

  const events = async (afterSeq = 0) => (await db.pool.query("SELECT * FROM events WHERE seq > $1 AND op <> 'schema' ORDER BY seq", [afterSeq])).rows;
  const maxSeq = async () => Number((await db.pool.query("SELECT seq FROM journal_counter")).rows[0].seq);

  before(async () => {
    db = await createTestDb();
    meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createStatusList(null, { key: "st", label: "Status", statuses: [{ key: "wtg", label: "W" }, { key: "ip", label: "IP" }, { key: "fin", label: "F" }] });
    await meta.createEntityType(null, { key: "shot", label: "Shot" });
    await meta.createEntityType(null, { key: "asset", label: "Asset" });
    await meta.createEntityType(null, { key: "task", label: "Task" });
    await meta.createField(null, "shot", { key: "code", label: "Code", type: "text", required: true, filterable: true });
    await meta.createField(null, "shot", { key: "cut_in", label: "Cut in", type: "number" });
    await meta.createField(null, "asset", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "asset", { key: "slug", label: "Slug", type: "text", filterable: true });
    await meta.updateField(null, "asset", "slug", { unique: true });
    await meta.createField(null, "task", { key: "name", label: "Name", type: "text", required: true });
    await meta.createField(null, "task", { key: "status", label: "Status", type: "status", filterable: true, settings: { statusList: "st" } });
    await meta.createField(null, "task", { key: "entity", label: "Link", type: "entity", filterable: true, settings: { targets: ["shot", "asset"] } });
    await meta.createField(null, "task", { key: "bid", label: "Bid", type: "number", filterable: true });
    await meta.createField(null, "task", { key: "notes", label: "Notes", type: "longtext" });
    await meta.createField(null, "task", { key: "approved", label: "Approved", type: "checkbox" });
    await meta.createField(null, "task", { key: "tags", label: "Tags", type: "tags", filterable: true });
    await meta.createField(null, "task", { key: "due", label: "Due", type: "date", filterable: true });
    schema = await meta.load();
    await applyBatch(db.pool, schema, 1, [{ op: "create", type: "project", fields: { name: "Moon" } }]);
  });
  after(() => db.drop());

  test("creates linked records in one batch with consecutive events", async () => {
    const start = await maxSeq();
    const res = await applyBatch(db.pool, schema, 7, [
      { op: "create", type: "shot", ref: "s1", fields: { project: P, code: "sh010", cut_in: 1001 } },
      {
        op: "create",
        type: "task",
        fields: { project: P, name: "Anim", status: "ip", entity: { type: "shot", ref: "s1" }, bid: 2.5, tags: ["anim"], due: "2026-11-01", notes: "" },
      },
    ]);
    assert.deepEqual(res.seq, { first: start + 1, last: start + 2 });
    const [shot, task] = res.records;
    assert.equal(task!.fields.entity && (task!.fields.entity as { id: number }).id, shot!.id);
    assert.deepEqual(task!.fields.entity, { type: "shot", id: shot!.id });
    assert.equal(task!.fields.status, "ip");
    assert.equal(task!.fields.bid, 2.5);
    assert.equal(task!.fields.due, "2026-11-01");
    assert.equal(task!.fields.notes, null);
    assert.equal(task!.fields.approved, false);
    assert.equal(task!.version, 1);
    const ev = await events(start);
    assert.equal(ev.length, 2);
    assert.deepEqual(ev.map((e) => e.tx_seq), [start + 1, start + 1]);
    assert.equal(ev[1].actor_id, 7);
    assert.deepEqual(ev[1].changes.status, [null, "ip"]);
    assert.deepEqual(ev[1].changes.project, [null, P]);
    assert.equal("notes" in ev[1].changes, false);
  });

  test("update records only real changes and bumps the version", async () => {
    const created = await applyBatch(db.pool, schema, 1, [{ op: "create", type: "task", fields: { project: P, name: "Comp", status: "wtg", notes: "first" } }]);
    const t = created.records[0]!;
    const start = await maxSeq();
    const res = await applyBatch(db.pool, schema, 2, [{ op: "update", type: "task", id: t.id, version: 1, fields: { status: "ip", name: "Comp", notes: null } }]);
    const after = res.records[0]!;
    assert.equal(after.version, 2);
    assert.equal(after.fields.status, "ip");
    assert.equal(after.fields.notes, null);
    const ev = await events(start);
    assert.equal(ev.length, 1);
    assert.deepEqual(ev[0].changes, { status: ["wtg", "ip"], notes: ["first", null] });
    const raw = await db.pool.query("SELECT data FROM e_task WHERE id = $1", [t.id]);
    assert.equal("notes" in raw.rows[0].data, false);

    const noop = await applyBatch(db.pool, schema, 2, [{ op: "update", type: "task", id: t.id, version: 2, fields: { status: "ip" } }]);
    assert.equal(noop.seq, null);
    assert.equal(noop.records[0]!.version, 2);
  });

  test("stale version is a conflict carrying the current record", async () => {
    const t = (await applyBatch(db.pool, schema, 1, [{ op: "create", type: "task", fields: { project: P, name: "Fx" } }])).records[0]!;
    await applyBatch(db.pool, schema, 1, [{ op: "update", type: "task", id: t.id, version: 1, fields: { bid: 1 } }]);
    await assert.rejects(
      applyBatch(db.pool, schema, 2, [{ op: "update", type: "task", id: t.id, version: 1, fields: { bid: 2 } }]),
      (e: unknown) => e instanceof ConflictError && e.current?.version === 2 && e.current.fields.bid === 1,
    );
    await assert.rejects(applyBatch(db.pool, schema, 2, [{ op: "delete", type: "task", id: 999999, version: 1 }]), ConflictError);
  });

  test("updates of one type in a row are written together, each with its own change, event and checks", async () => {
    const made = await applyBatch(db.pool, schema, 1, [
      { op: "create", type: "shot", ref: "s", fields: { project: P, code: "sh900" } },
      ...[1, 2, 3, 4].map((i) => ({ op: "create" as const, type: "task", fields: { project: P, name: `run${i}`, bid: i, notes: `n${i}`, tags: ["a"] } })),
    ]);
    const [shot, a, b, c, d] = made.records as [StoredRecord, StoredRecord, StoredRecord, StoredRecord, StoredRecord];
    const start = await maxSeq();
    // Different fields per record: columns (bid, due, link, tags) and JSON (notes) mixed, one unchanged, one computed.
    const res = await applyBatch(db.pool, schema, 3, [
      { op: "update", type: "task", id: a.id, version: a.version, fields: { bid: 10, notes: null } },
      { op: "update", type: "task", id: b.id, version: b.version, fields: { due: "2027-01-02", entity: { type: "shot", id: shot.id } } },
      { op: "update", type: "task", id: c.id, version: c.version, fields: { bid: 3 } },
      { op: "update", type: "task", id: d.id, fields: { tags: ["a", "b"] }, compute: { bid: { add: 1 } } },
    ]);
    const [ra, rb, rc, rd] = res.records;
    assert.deepEqual([ra!.fields.bid, ra!.fields.notes, ra!.version], [10, null, a.version + 1]);
    assert.deepEqual([rb!.fields.bid, rb!.fields.due, rb!.fields.entity, rb!.fields.notes], [2, "2027-01-02", { type: "shot", id: shot.id }, "n2"]);
    assert.equal(rc!.version, c.version, "no change, no new version");
    assert.deepEqual([rd!.fields.bid, rd!.fields.tags, rd!.fields.notes], [5, ["a", "b"], "n4"]);
    const ev = await events(start);
    assert.deepEqual(ev.map((e) => Number(e.entity_id)), [a.id, b.id, d.id]);
    assert.deepEqual(ev[0].changes, { bid: [1, 10], notes: ["n1", null] });
    assert.deepEqual(Object.keys(ev[1].changes).sort(), ["due", "entity"]);
    assert.equal((await db.pool.query("SELECT updated_by FROM e_task WHERE id = $1", [b.id])).rows[0].updated_by, 3);
    // The first failing operation is named, and nothing is written.
    const now = await maxSeq();
    await assert.rejects(
      applyBatch(db.pool, schema, 3, [
        { op: "update", type: "task", id: a.id, fields: { bid: 11 } },
        { op: "update", type: "task", id: b.id, version: 1, fields: { bid: 12 } },
      ]),
      (e: unknown) => e instanceof ConflictError && e.index === 1 && e.current?.id === b.id,
    );
    await assert.rejects(applyBatch(db.pool, schema, 3, [{ op: "update", type: "task", id: a.id, fields: { bid: 11 } }, { op: "update", type: "task", id: 999999, fields: { bid: 1 } }]), (e: unknown) => e instanceof ConflictError && e.index === 1 && e.current === null);
    await assert.rejects(applyBatch(db.pool, schema, 3, [{ op: "update", type: "task", id: a.id, fields: { bid: 11 } }, { op: "update", type: "task", id: b.id, fields: { name: null } }]), (e: unknown) => e instanceof WriteError && e.index === 1 && e.field === "name");
    await applyBatch(db.pool, schema, 3, [{ op: "delete", type: "task", id: c.id }]);
    await assert.rejects(applyBatch(db.pool, schema, 3, [{ op: "update", type: "task", id: a.id, fields: { bid: 11 } }, { op: "update", type: "task", id: c.id, fields: { bid: 1 } }]), /deleted/);
    assert.equal(await maxSeq(), now + 1, "only the delete was written");
    assert.equal((await db.pool.query("SELECT f_bid FROM e_task WHERE id = $1", [a.id])).rows[0].f_bid, 10);
    // A column a row does not change keeps its stored value exactly, even when another row of the run changes it.
    await db.pool.query("UPDATE e_task SET f_bid = 12345678901234567.89 WHERE id = $1", [d.id]);
    const dv = Number((await db.pool.query("SELECT version FROM e_task WHERE id = $1", [d.id])).rows[0].version);
    await applyBatch(db.pool, schema, 3, [{ op: "update", type: "task", id: a.id, fields: { bid: 30 } }, { op: "update", type: "task", id: d.id, version: dv, fields: { notes: "kept" } }]);
    assert.equal((await db.pool.query("SELECT f_bid::text AS b FROM e_task WHERE id = $1", [d.id])).rows[0].b, "12345678901234567.89");
    // Updates that swap unique values are applied one by one, so each sees the one before it.
    const [x, y] = (await applyBatch(db.pool, schema, 1, [{ op: "create", type: "asset", fields: { project: P, slug: "x" } }, { op: "create", type: "asset", fields: { project: P, slug: "y" } }])).records as [StoredRecord, StoredRecord];
    const swapped = await applyBatch(db.pool, schema, 1, [
      { op: "update", type: "asset", id: x.id, fields: { slug: "z" } },
      { op: "update", type: "asset", id: y.id, fields: { slug: "x" } },
    ]);
    assert.deepEqual(swapped.records.map((r) => r.fields.slug), ["z", "x"]);
    // The same record twice in a row is applied in order, the second on top of the first.
    const twice = await applyBatch(db.pool, schema, 3, [{ op: "update", type: "task", id: a.id, fields: { bid: 20 } }, { op: "update", type: "task", id: a.id, fields: {}, compute: { bid: { add: 1 } } }]);
    assert.equal(twice.records[1]!.fields.bid, 21);
  });

  test("a failing operation rolls back the whole batch and writes no events", async () => {
    const start = await maxSeq();
    const count = Number((await db.pool.query("SELECT count(*) FROM e_task")).rows[0].count);
    const bad: Array<[string, unknown[]]> = [
      ["invalid status", [{ op: "create", type: "task", fields: { project: P, name: "ok" } }, { op: "create", type: "task", fields: { project: P, name: "x", status: "nope" } }]],
      ["missing required", [{ op: "create", type: "task", fields: { project: P } }]],
      ["missing project", [{ op: "create", type: "task", fields: { name: "x" } }]],
      ["unknown field", [{ op: "create", type: "task", fields: { project: P, name: "x", nope: 1 } }]],
      ["built-in field", [{ op: "create", type: "task", fields: { project: P, name: "x", created_at: "2026-01-01T00:00:00Z" } }]],
      ["link to missing record", [{ op: "create", type: "task", fields: { project: P, name: "x", entity: { type: "shot", id: 424242 } } }]],
      ["unknown ref", [{ op: "create", type: "task", fields: { project: P, name: "x", entity: { type: "shot", ref: "zz" } } }]],
      ["unknown type", [{ op: "create", type: "nope", fields: {} }]],
    ];
    for (const [name, ops] of bad) await assert.rejects(applyBatch(db.pool, schema, 1, ops as never), WriteError, name);
    assert.equal(await maxSeq(), start);
    assert.equal(Number((await db.pool.query("SELECT count(*) FROM e_task")).rows[0].count), count);
  });

  test("delete and restore are soft, versioned, and journaled", async () => {
    const s = (await applyBatch(db.pool, schema, 1, [{ op: "create", type: "shot", fields: { project: P, code: "sh900" } }])).records[0]!;
    const del = await applyBatch(db.pool, schema, 1, [{ op: "delete", type: "shot", id: s.id, version: 1 }]);
    assert.equal(del.records[0]!.deleted, true);
    await assert.rejects(applyBatch(db.pool, schema, 1, [{ op: "update", type: "shot", id: s.id, version: 2, fields: { code: "x" } }]), WriteError);
    await assert.rejects(
      applyBatch(db.pool, schema, 1, [{ op: "create", type: "task", fields: { project: P, name: "x", entity: { type: "shot", id: s.id } } }]),
      /does not exist/,
    );
    const res = await applyBatch(db.pool, schema, 1, [{ op: "restore", type: "shot", id: s.id, version: 2 }]);
    assert.equal(res.records[0]!.deleted, false);
    assert.equal(res.records[0]!.version, 3);
    const ops = (await db.pool.query("SELECT op FROM events WHERE entity_type = 'shot' AND entity_id = $1 ORDER BY seq", [s.id])).rows.map((r) => r.op);
    assert.deepEqual(ops, ["create", "delete", "restore"]);
  });

  test("a batch against an outdated schema is refused", async () => {
    await meta.createField(null, "asset", { key: "kind", label: "Kind", type: "text" });
    await assert.rejects(applyBatch(db.pool, schema, 1, [{ op: "create", type: "asset", fields: { project: P, code: "a" } }]), StaleSchemaError);
    schema = await meta.load();
    await applyBatch(db.pool, schema, 1, [{ op: "create", type: "asset", fields: { project: P, code: "a", kind: "prop" } }]);
  });

  test("concurrent batches get gap-free seq numbers in commit order", async () => {
    const start = await maxSeq();
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        applyBatch(db.pool, schema, i, [
          { op: "create", type: "task", fields: { project: P, name: `p${i}a` } },
          { op: "create", type: "task", fields: { project: P, name: `p${i}b` } },
        ]),
      ),
    );
    const seqs = (await events(start)).map((e) => Number(e.seq));
    assert.deepEqual(seqs, Array.from({ length: 60 }, (_, i) => start + i + 1));
  });

  test("a transaction holding the counter makes later writers wait, so readers never skip a seq", async () => {
    const slow = await db.pool.connect();
    try {
      await slow.query("BEGIN");
      const { last } = await appendEvents(slow, null, [{ entityType: "task", entityId: 1, op: "update", projectId: 1, changes: {} }]);
      let fastDone = false;
      const fast = applyBatch(db.pool, schema, 1, [{ op: "create", type: "task", fields: { project: P, name: "fast" } }]).then((r) => {
        fastDone = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(fastDone, false, "second writer must wait for the counter lock");
      const visible = await db.pool.query("SELECT max(seq) AS m FROM events");
      assert.ok(Number(visible.rows[0].m) < last, "uncommitted seq is not visible");
      await slow.query("COMMIT");
      const r = await fast;
      assert.equal(r.seq!.first, last + 1);
    } finally {
      slow.release();
    }
  });
});
