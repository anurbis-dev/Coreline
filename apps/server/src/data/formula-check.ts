// The formula editor's check (ADR-0093, `POST /api/schema/formula/check`): parse, type and nesting errors with their
// positions, the result type and the field types it allows, and the values for a few records computed through the
// real SQL path, with the administrator's access. Nothing is saved.

import type pg from "pg";
import { FIELD_TYPES_FOR_RESULT, TEXT_TYPES, formulaValue, type FieldType, type FormulaError, type ResultType } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { checkFormulaDefinition } from "../meta/formulas.ts";
import { compileFormula, formulaOutputSql } from "../filter/formula-sql.ts";
import { compileFilter, fieldValueExpr } from "../filter/compile.ts";
import { computedFor, QueryError } from "./query.ts";
import { todayIn } from "./computed.ts";

export const FORMULA_SAMPLE = 5;

export interface FormulaCheckInput {
  type: string;
  formula: string;
  /** The field being edited, so a reference back to it is reported as a cycle; absent for a new field. */
  field?: string;
  /** Records to compute the values for; default the first FORMULA_SAMPLE of the type the reader sees. */
  sample?: number[];
  /** The field type and decimals the values are shown as; default the first type the result allows. */
  fieldType?: FieldType;
  decimals?: number;
  timeZone?: string;
}

export interface FormulaCheckResult {
  ok: boolean;
  resultType: ResultType | null;
  allowedTypes: FieldType[];
  errors: FormulaError[];
  values: Array<{ id: number; display: string | null; value: unknown }>;
}

export async function checkFormulaValues(pool: pg.Pool | pg.ClientBase, schema: LoadedSchema, access: Access, input: FormulaCheckInput): Promise<FormulaCheckResult> {
  const type = schema.types.get(input.type);
  if (!type) throw new QueryError(`unknown entity type "${input.type}"`);
  if (input.field !== undefined && !schema.types.get(input.type)?.fields.has(input.field)) throw new QueryError(`unknown field "${input.field}" on "${input.type}"`);
  const r = checkFormulaDefinition(schema, input.type, input.field ?? null, input.formula);
  if (!r.ok) return { ok: false, resultType: null, allowedTypes: [], errors: r.errors, values: [] };
  const allowedTypes = [...FIELD_TYPES_FOR_RESULT[r.resultType]];
  const fieldType = input.fieldType !== undefined && allowedTypes.includes(input.fieldType) ? input.fieldType : allowedTypes[0]!;
  const def = { type: fieldType, ...(input.decimals !== undefined ? { decimals: input.decimals } : {}) };
  const params: unknown[] = [];
  const where = ["t.deleted_at IS NULL"];
  const own = access.rows(type.key, "view");
  if (own === "deny") throw new QueryError(`unknown entity type "${input.type}"`);
  if (own) {
    const c = compileFilter(own, schema.storage, { alias: "t", entityType: type.key });
    params.push(...c.params);
    where.push(c.sql);
  }
  if (input.sample?.length) {
    params.push(input.sample.slice(0, FORMULA_SAMPLE));
    where.push(`t.id = ANY($${params.length}::bigint[])`);
  }
  const rowFilter = (t: string) => {
    const rows = access.rows(t, "view");
    return rows === "deny" ? ({ kind: "or", children: [] } as const) : rows;
  };
  const compiled = compileFormula(r.formula, schema.storage, {
    alias: "t",
    paramOffset: params.length,
    rowFilter,
    computed: computedFor(schema, access, input.timeZone),
    canRead: (owner, f) => !!access.schema.types.get(owner)?.fields.has(f.key),
    today: todayIn(input.timeZone),
    field: def,
  });
  params.push(...compiled.params);
  const displayKey = type.displayField;
  const displayDef = displayKey ? type.fields.get(displayKey)?.def : undefined;
  const display = displayDef && TEXT_TYPES.has(displayDef.type) && !displayDef.computed ? `(${fieldValueExpr(schema.storage, "t", type.key, displayDef).expr})::text` : "NULL::text";
  const res = await pool.query(
    `SELECT t.id, ${display} AS display, ${formulaOutputSql(compiled)} AS v FROM "${type.table}" t WHERE ${where.join(" AND ")} ORDER BY t.id LIMIT ${FORMULA_SAMPLE}`,
    params,
  );
  return {
    ok: true,
    resultType: r.resultType,
    allowedTypes,
    errors: [],
    values: res.rows.map((row) => ({ id: Number(row.id), display: (row.display as string | null) ?? null, value: formulaValue(def, row.v) })),
  };
}
