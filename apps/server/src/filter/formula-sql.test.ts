// Runs the shared formula cases (packages/shared, ADR-0093) against PostgreSQL, with fields in JSONB and with fields
// promoted to real columns, then compares the SQL compiler with the JavaScript evaluator on generated formulas.
// Needs DATABASE_URL; CI provides one.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {
  FIELD_TYPES_FOR_RESULT,
  FORMULA_CASES,
  FORMULA_RECORDS,
  FORMULA_SCHEMA,
  FORMULA_TODAY,
  checkFormula,
  evaluateFormula,
  formulaValue,
  validateFilter,
  type EntityRecord,
  type FieldDef,
} from "@coreline/shared";
import type { FieldStorage, StorageResolver } from "./compile.ts";
import { compileFormula, formulaOutputSql, type FormulaCompileOptions } from "./formula-sql.ts";

const PROMOTED: Record<string, Record<string, FieldStorage>> = {
  task: {
    project: { kind: "column", column: "project_id" },
    status: { kind: "column", column: "status" },
    bid: { kind: "column", column: "bid" },
    ratio: { kind: "column", column: "ratio" },
    code: { kind: "column", column: "code" },
    due: { kind: "column", column: "due" },
    started_at: { kind: "column", column: "started_at" },
    finished_at: { kind: "column", column: "finished_at" },
    approved: { kind: "column", column: "approved" },
    entity: { kind: "column", column: "entity_id", typeColumn: "entity_type" },
    assignees: { kind: "column", column: "assignees" },
    tags: { kind: "column", column: "tags" },
  },
  shot: { cut_in: { kind: "column", column: "cut_in" }, status: { kind: "column", column: "status" } },
};
const COLUMN_TYPES: Record<string, string> = {
  project_id: "bigint",
  status: "text",
  bid: "numeric",
  ratio: "numeric",
  code: "text",
  due: "date",
  started_at: "timestamptz",
  finished_at: "timestamptz",
  approved: "boolean",
  entity_id: "bigint",
  entity_type: "text",
  assignees: "jsonb",
  tags: "jsonb",
  cut_in: "numeric",
};

const url = process.env.DATABASE_URL;
if (!url && process.env.CI) throw new Error("DATABASE_URL is required in CI: the formula compiler must pass the shared formula cases");

const EXTREME: EntityRecord = { type: "task", id: 97, fields: { name: "Extreme", logged: 1e308, ratio: 5e-324, bid: -1.7e308, due: "2026-01-01", approved: false } };
const tasks = FORMULA_RECORDS.filter((r) => r.type === "task");
const byKey = new Map(FORMULA_RECORDS.map((r) => [`${r.type}:${r.id}`, r]));
const lookup = (type: string, id: number): EntityRecord | undefined => byKey.get(`${type}:${id}`);

for (const variant of ["json", "columns"] as const) {
  describe(`shared formula cases on PostgreSQL (${variant})`, { skip: url ? false : "DATABASE_URL not set" }, () => {
    const schemaName = `formula_test_${variant}_${process.pid}`;
    const resolver: StorageResolver = {
      table: (type) => `"${schemaName}"."e_${type}"`,
      field: (type, f: FieldDef) => (variant === "columns" ? PROMOTED[type]?.[f.key] : undefined) ?? { kind: "json", key: f.key },
    };
    let client: pg.Client;

    before(async () => {
      client = new pg.Client({ connectionString: url });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE; CREATE SCHEMA "${schemaName}"`);
      for (const type of Object.keys(FORMULA_SCHEMA)) {
        const extra = variant === "columns"
          ? Object.values(PROMOTED[type] ?? {})
              .flatMap((s) => (s.kind === "column" ? [s.column, ...(s.typeColumn ? [s.typeColumn] : [])] : []))
              .map((c) => `, "${c}" ${COLUMN_TYPES[c]}`)
              .join("")
          : "";
        await client.query(`CREATE TABLE "${schemaName}"."e_${type}" (id bigint PRIMARY KEY, deleted_at timestamptz, data jsonb NOT NULL DEFAULT '{}'${extra})`);
      }
      for (const r of FORMULA_RECORDS) await insert(r);
      // A deleted shot: a task linking to it reads null through the path.
      await insert({ type: "shot", id: 99, fields: { cut_in: 1, cut_out: 2, status: "fin" } });
      await client.query(`UPDATE "${schemaName}"."e_shot" SET deleted_at = now() WHERE id = 99`);
      await insert({ type: "task", id: 98, fields: { name: "To a deleted shot", entity: { type: "shot", id: 99 }, approved: false } });
      // Stored numbers far outside the formula domain (written by an import or by hand): nothing may raise.
      await insert(EXTREME);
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
        const def = FORMULA_SCHEMA[r.type]!.fields.find((f) => f.key === key)!;
        const s = resolver.field(r.type, def);
        if (s.kind === "json") {
          // Stored records drop null keys.
          if (value !== null) data[key] = value;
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
          values.push(Array.isArray(value) ? JSON.stringify(value) : (value ?? null));
        }
      }
      const names = ["id", "data", ...columns].map((c) => `"${c}"`).join(", ");
      const placeholders = ["$1", "$2", ...columns.map((_, i) => `$${i + 3}`)].join(", ");
      await client.query(`INSERT INTO "${schemaName}"."e_${r.type}" (${names}) VALUES (${placeholders})`, [r.id, JSON.stringify(data), ...values]);
    }

    /** Values of a formula for tasks 1–7 (and 98 when asked), read through SQL and formulaValue. */
    async function sqlValues(formula: string, field?: Pick<FieldDef, "type" | "decimals">, extra: Partial<FormulaCompileOptions> = {}, ids = [1, 2, 3, 4, 5, 6, 7]): Promise<unknown[]> {
      const checked = checkFormula(formula, FORMULA_SCHEMA, "task");
      assert.ok(checked.ok, JSON.stringify(!checked.ok && checked.errors));
      const served = field ?? { type: FIELD_TYPES_FOR_RESULT[checked.formula.type][0]! };
      const compiled = compileFormula(checked.formula, resolver, { alias: "t", paramOffset: 1, today: FORMULA_TODAY, field: served, ...extra });
      const res = await client.query(
        `SELECT t.id, ${formulaOutputSql(compiled)} AS v FROM "${schemaName}"."e_task" t WHERE t.id = ANY ($1::bigint[]) ORDER BY t.id`,
        [ids, ...compiled.params],
      );
      assert.deepEqual(res.rows.map((r) => Number(r.id)), ids);
      return res.rows.map((r) => formulaValue(served, r.v));
    }

    for (const c of FORMULA_CASES) {
      test(c.name, async () => {
        assert.deepEqual(await sqlValues(c.formula, c.field), c.expect);
      });
    }

    test("the compiled expression filters and sorts as it reads", async () => {
      const checked = checkFormula("bid / 3", FORMULA_SCHEMA, "task");
      assert.ok(checked.ok);
      const compiled = compileFormula(checked.formula, resolver, { alias: "t", field: { type: "number", decimals: 2 } });
      const res = await client.query(
        `SELECT t.id FROM "${schemaName}"."e_task" t WHERE t.deleted_at IS NULL AND ${compiled.sql} = 1.67 ORDER BY ${compiled.sql} DESC NULLS LAST, t.id`,
        compiled.params,
      );
      assert.deepEqual(res.rows.map((r) => Number(r.id)), [3]);
    });

    test("a path through a deleted record reads null, and isblank sees it as blank", async () => {
      assert.deepEqual(await sqlValues("entity:shot.cut_in", undefined, {}, [98]), [null]);
      assert.deepEqual(await sqlValues("isblank(entity:shot.status)", undefined, {}, [98]), [true]);
    });

    test("stored numbers outside the domain never raise", async () => {
      for (const formula of ["logged * logged", "ratio * ratio", "bid / ratio", "round(logged, 2)", "text(bid, 10)", "add_days(due, logged)", "left(name, bid)", "isblank(logged)", "isblank(ratio)", "isblank(bid + 1)"]) {
        const checked = checkFormula(formula, FORMULA_SCHEMA, "task");
        assert.ok(checked.ok);
        const field = { type: FIELD_TYPES_FOR_RESULT[checked.formula.type][0]! };
        const js = formulaValue(field, evaluateFormula(checked.formula.expr, EXTREME, lookup, { today: FORMULA_TODAY }));
        assert.deepEqual(await sqlValues(formula, field, {}, [97]), [js], formula);
      }
    });

    test("a field the reader may not read makes the whole value null", async () => {
      const hidden = (owner: string, def: FieldDef) => !(owner === "task" && def.key === "bid");
      assert.deepEqual(await sqlValues("coalesce(bid, 0)", undefined, { canRead: hidden }), [null, null, null, null, null, null, null]);
      assert.deepEqual(await sqlValues("coalesce(ratio, 0)", undefined, { canRead: hidden }), [0.1, 0.2, 0, -2.5, 2.675, 1.005, 0]);
      // A link on the path counts too.
      const noLink = (owner: string, def: FieldDef) => !(owner === "task" && def.key === "entity");
      assert.deepEqual(await sqlValues("isblank(entity:shot.cut_in)", undefined, { canRead: noLink }), [null, null, null, null, null, null, null]);
    });

    test("row permissions apply on every hop", async () => {
      const onlyFin = validateFilter({ field: "status", op: "is", value: "fin" }, FORMULA_SCHEMA, "shot");
      assert.ok(onlyFin.ok);
      const rowFilter = (type: string) => (type === "shot" ? onlyFin.filter : null);
      assert.deepEqual(await sqlValues("entity:shot.cut_in", undefined, { rowFilter }), [null, null, 1009, null, null, null, null]);
      const sunOnly = validateFilter({ field: "name", op: "is", value: "Sun" }, FORMULA_SCHEMA, "project");
      assert.ok(sunOnly.ok);
      assert.deepEqual(await sqlValues('entity:shot.project.name & "/"', undefined, { rowFilter: (type) => (type === "project" ? sunOnly.filter : null) }), ["/", "/", "/", "/", "/", "/", "/"]);
    });

    test("query fields come from the computed hook, numbered after the formula's own parameters", async () => {
      const schema = { ...FORMULA_SCHEMA, task: { ...FORMULA_SCHEMA.task!, fields: [...FORMULA_SCHEMA.task!.fields, { key: "logged_total", type: "number" as const, computed: true }] } };
      const checked = checkFormula("logged_total + bid", schema, "task");
      assert.ok(checked.ok);
      const withQuery: StorageResolver = { ...resolver, field: (type, f) => (f.key === "logged_total" ? { kind: "query", spec: { type: "task", via: "entity", op: "count" } } : resolver.field(type, f)) };
      const compiled = compileFormula(checked.formula, withQuery, {
        alias: "t",
        paramOffset: 1,
        computed: (alias, _owner, _def, params, offset) => {
          params.push(100);
          return `(${alias}.id * $${offset + params.length}::float8)`;
        },
      });
      const res = await client.query(`SELECT ${compiled.sql} AS v FROM "${schemaName}"."e_task" t WHERE t.id = $1`, [1, ...compiled.params]);
      assert.equal(res.rows[0].v, 103);
    });

    test("generated formulas agree with the JavaScript evaluator and never raise", async () => {
      const random = mulberry32(93);
      const formulas = Array.from({ length: 150 }, () => numberExpr(random, 4));
      formulas.push(...Array.from({ length: 50 }, () => textExpr(random, 3)), ...Array.from({ length: 50 }, () => boolExpr(random, 3)));
      for (const formula of formulas) {
        const checked = checkFormula(formula, FORMULA_SCHEMA, "task");
        assert.ok(checked.ok, `${formula}: ${JSON.stringify(!checked.ok && checked.errors)}`);
        const field = { type: FIELD_TYPES_FOR_RESULT[checked.formula.type][0]! };
        const js = tasks.map((t) => formulaValue(field, evaluateFormula(checked.formula.expr, t, lookup, { today: FORMULA_TODAY })));
        assert.deepEqual(await sqlValues(formula, field), js, formula);
      }
    });
  });
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T,>(random: () => number, list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
const NUMBERS = ["bid", "logged", "ratio", "entity:shot.cut_in", "0", "1", "2.5", "0.1", "1000000", "99999999999999", "0.000000001", "3"];

function numberExpr(random: () => number, depth: number): string {
  if (depth === 0 || random() < 0.25) return pick(random, NUMBERS);
  const a = () => numberExpr(random, depth - 1);
  switch (Math.floor(random() * 12)) {
    case 0:
      return `(${a()} + ${a()})`;
    case 1:
      return `(${a()} - ${a()})`;
    case 2:
      return `(${a()} * ${a()})`;
    case 3:
      return `(${a()} / ${a()})`;
    case 4:
      return `-${a()}`;
    case 5:
      return `round(${a()}, ${pick(random, ["0", "1", "2", "ratio", "bid"])})`;
    case 6:
      return `${pick(random, ["floor", "ceil", "abs"])}(${a()})`;
    case 7:
      return `${pick(random, ["min", "max", "coalesce"])}(${a()}, ${a()})`;
    case 8:
      return `if(${boolExpr(random, depth - 1)}, ${a()}, ${a()})`;
    case 9:
      return `len(${textExpr(random, depth - 1)})`;
    case 10:
      return `days_between(add_days(due, ${a()}), today())`;
    default:
      return `count(${pick(random, ["tags", "assignees", "kinds"])}) * ${a()}`;
  }
}

function textExpr(random: () => number, depth: number): string {
  if (depth === 0 || random() < 0.3) return pick(random, ["name", "code", "notes", "status", '"ab"', '""', "entity:asset.code"]);
  const n = () => numberExpr(random, depth - 1);
  switch (Math.floor(random() * 4)) {
    case 0:
      return `(${textExpr(random, depth - 1)} & ${textExpr(random, depth - 1)})`;
    case 1:
      return `${pick(random, ["left", "right"])}(${textExpr(random, depth - 1)}, ${n()})`;
    case 2:
      return `text(${n()}, ${pick(random, ["0", "2", "ratio"])})`;
    default:
      return `if(${boolExpr(random, depth - 1)}, ${textExpr(random, depth - 1)}, ${textExpr(random, depth - 1)})`;
  }
}

function boolExpr(random: () => number, depth: number): string {
  if (depth === 0 || random() < 0.3) return pick(random, ["approved", "true", "isblank(notes)", 'has(tags, "urgent")', "started_at < finished_at"]);
  const n = () => numberExpr(random, depth - 1);
  switch (Math.floor(random() * 5)) {
    case 0:
      return `(${n()} ${pick(random, ["=", "!=", "<", "<=", ">", ">="])} ${n()})`;
    case 1:
      return `(${boolExpr(random, depth - 1)} ${pick(random, ["and", "or"])} ${boolExpr(random, depth - 1)})`;
    case 2:
      return `not ${boolExpr(random, depth - 1)}`;
    case 3:
      return `contains(${textExpr(random, depth - 1)}, ${textExpr(random, depth - 1)})`;
    default:
      return `(${textExpr(random, depth - 1)} = ${textExpr(random, depth - 1)})`;
  }
}
