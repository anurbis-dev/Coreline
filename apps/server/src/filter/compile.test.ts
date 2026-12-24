// Runs the shared filter cases (packages/shared) against PostgreSQL, with fields stored in JSONB
// and with fields promoted to real columns (ADR-0001). Needs DATABASE_URL; CI provides one.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { CASE_CONTEXT, CASE_RECORDS, CASE_SCHEMA, FILTER_CASES, RELATED_CASES, validateFilter, type EntityRecord, type FieldDef } from "@coreline/shared";
import { compileFilter, escapeLike, type FieldStorage, type StorageResolver } from "./compile.ts";

test("escapeLike escapes wildcards and backslash", () => {
  assert.equal(escapeLike("50%_a\\b"), "50\\%\\_a\\\\b");
});

test("negative operators compile to null-safe IS NOT TRUE", () => {
  const v = validateFilter({ field: "status", op: "is_not", value: "ip" }, CASE_SCHEMA, "task");
  assert.ok(v.ok);
  const out = compileFilter(v.filter, jsonOnly("s"), { alias: "t", entityType: "task", paramOffset: 2 });
  assert.equal(out.sql, `((((t.data->>'status') = $3::text)) IS NOT TRUE)`);
  assert.deepEqual(out.params, ["ip"]);
});

function jsonOnly(schema: string): StorageResolver {
  return { table: (type) => `"${schema}"."e_${type}"`, field: (_type, f) => ({ kind: "json", key: f.key }) };
}

// Fields promoted to columns in the "columns" variant; everything else stays in JSONB.
const PROMOTED: Record<string, Record<string, FieldStorage>> = {
  task: {
    project: { kind: "column", column: "project_id" },
    status: { kind: "column", column: "status" },
    bid: { kind: "column", column: "bid" },
    due: { kind: "column", column: "due" },
    started_at: { kind: "column", column: "started_at" },
    approved: { kind: "column", column: "approved" },
    entity: { kind: "column", column: "entity_id", typeColumn: "entity_type" },
    assignees: { kind: "column", column: "assignees" },
  },
  shot: { sequence: { kind: "column", column: "sequence" }, cut_in: { kind: "column", column: "cut_in" } },
  asset: { project: { kind: "column", column: "project_id" } },
};
const COLUMN_TYPES: Record<string, string> = {
  project_id: "bigint",
  status: "text",
  bid: "numeric",
  due: "date",
  started_at: "timestamptz",
  approved: "boolean",
  entity_id: "bigint",
  entity_type: "text",
  assignees: "jsonb",
  sequence: "text",
  cut_in: "numeric",
};

function columnsResolver(schema: string): StorageResolver {
  return {
    table: (type) => `"${schema}"."e_${type}"`,
    field: (type, f: FieldDef) => PROMOTED[type]?.[f.key] ?? { kind: "json", key: f.key },
  };
}

const url = process.env.DATABASE_URL;
if (!url && process.env.CI) throw new Error("DATABASE_URL is required in CI: the SQL compiler must pass the shared filter cases");

for (const variant of ["json", "columns"] as const) {
  describe(`shared filter cases on PostgreSQL (${variant})`, { skip: url ? false : "DATABASE_URL not set" }, () => {
    const schemaName = `filter_test_${variant}_${process.pid}`;
    const resolver = variant === "json" ? jsonOnly(schemaName) : columnsResolver(schemaName);
    let client: pg.Client;

    before(async () => {
      client = new pg.Client({ connectionString: url });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE; CREATE SCHEMA "${schemaName}"`);
      for (const type of Object.keys(CASE_SCHEMA)) {
        const extra = Object.values(PROMOTED[type] ?? {})
          .filter((s) => variant === "columns" && s.kind === "column")
          .flatMap((s) => (s.kind === "column" ? [s.column, ...(s.typeColumn ? [s.typeColumn] : [])] : []))
          .map((c) => `, "${c}" ${COLUMN_TYPES[c]}`)
          .join("");
        await client.query(
          `CREATE TABLE "${schemaName}"."e_${type}" (id bigint PRIMARY KEY, deleted_at timestamptz, data jsonb NOT NULL DEFAULT '{}'${extra})`,
        );
      }
      for (const r of CASE_RECORDS) await insert(r);
      // A soft-deleted shot that a task must not reach through a path.
      await client.query(`INSERT INTO "${schemaName}"."e_shot" (id, deleted_at, data) VALUES (99, now(), '{"sequence":"sq01"}')`);
      // Soft-deleted tasks that related nodes must not count: an "ip" task of shot 3 and of person 2 (ADR-0087).
      await insert({ type: "task", id: 99, fields: { name: "Deleted", status: "ip", entity: { type: "shot", id: 3 }, assignees: [{ type: "person", id: 2 }] } });
      await client.query(`UPDATE "${schemaName}"."e_task" SET deleted_at = now() WHERE id = 99`);
    });

    after(async () => {
      await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await client.end();
    });

    async function insert(r: EntityRecord): Promise<void> {
      const columns: string[] = [];
      const values: unknown[] = [];
      const data: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(r.fields)) {
        const def = CASE_SCHEMA[r.type]!.fields.find((f) => f.key === key)!;
        const s = resolver.field(r.type, def);
        if (s.kind === "json") {
          data[key] = value;
          continue;
        }
        if (s.kind === "query" || s.kind === "formula") continue;
        if (def.type === "entity") {
          const ref = value as { type: string; id: number } | null;
          columns.push(s.column);
          values.push(ref?.id ?? null);
          if (s.typeColumn) {
            columns.push(s.typeColumn);
            values.push(ref?.type ?? null);
          }
        } else {
          columns.push(s.column);
          values.push(def.type === "multi_entity" || def.type === "tags" ? JSON.stringify(value ?? null) : (value ?? null));
        }
      }
      const names = ["id", "data", ...columns].map((c) => `"${c}"`).join(", ");
      const placeholders = ["$1", "$2", ...columns.map((_, i) => `$${i + 3}`)].join(", ");
      await client.query(`INSERT INTO "${schemaName}"."e_${r.type}" (${names}) VALUES (${placeholders})`, [r.id, JSON.stringify(data), ...values]);
    }

    for (const c of FILTER_CASES) {
      test(c.name, async () => {
        const v = validateFilter(c.filter, CASE_SCHEMA, "task", CASE_CONTEXT);
        assert.ok(v.ok, JSON.stringify(!v.ok && v.errors));
        const where = compileFilter(v.filter, resolver, { alias: "t", entityType: "task", paramOffset: 0 });
        const res = await client.query(
          `SELECT t.id FROM "${schemaName}"."e_task" t WHERE t.deleted_at IS NULL AND ${where.sql} ORDER BY t.id`,
          where.params,
        );
        assert.deepEqual(
          res.rows.map((row) => Number(row.id)),
          c.expect,
          where.sql,
        );
      });
    }

    for (const c of RELATED_CASES) {
      test(`related: ${c.name}`, async () => {
        const v = validateFilter(c.filter, CASE_SCHEMA, c.type, { ...CASE_CONTEXT, related: true });
        assert.ok(v.ok, JSON.stringify(!v.ok && v.errors));
        const where = compileFilter(v.filter, resolver, { alias: "t", entityType: c.type, paramOffset: 0 });
        const res = await client.query(`SELECT t.id FROM "${schemaName}"."e_${c.type}" t WHERE t.deleted_at IS NULL AND ${where.sql} ORDER BY t.id`, where.params);
        assert.deepEqual(
          res.rows.map((row) => Number(row.id)),
          c.expect,
          where.sql,
        );
      });
    }

    test("related: row permissions limit the records counted", async () => {
      const v = validateFilter({ related: "task.entity", count: { op: "gte", value: 2 } }, CASE_SCHEMA, "shot", { related: true });
      assert.ok(v.ok);
      const onlyIp = validateFilter({ field: "status", op: "is", value: "ip" }, CASE_SCHEMA, "task");
      assert.ok(onlyIp.ok);
      const where = compileFilter(v.filter, resolver, { alias: "t", entityType: "shot", rowFilter: (t) => (t === "task" ? onlyIp.filter : null) });
      const res = await client.query(`SELECT t.id FROM "${schemaName}"."e_shot" t WHERE t.deleted_at IS NULL AND ${where.sql} ORDER BY t.id`, where.params);
      assert.deepEqual(res.rows.map((row) => Number(row.id)), [], "shot 1 has one visible task, not two");
    });
  });
}
