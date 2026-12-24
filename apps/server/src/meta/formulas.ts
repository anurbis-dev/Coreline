// Formula fields in the schema (ADR-0093): parsing and checking stored sources when the schema loads, the checks on
// save, and the guard that keeps what a formula reads from going away under it.

import {
  FIELD_TYPES_FOR_RESULT,
  analyzeFormula,
  checkFormula,
  formulaError,
  type CheckedFormula,
  type FieldType,
  type FormulaError,
  type FormulaInfo,
  type FormulaLookup,
  type ResultType,
  type Schema,
} from "@coreline/shared";
import type { EntityTypeMeta, FieldMeta, LoadedSchema } from "./meta.ts";

export interface FormulaDefinition {
  formula: CheckedFormula;
  info: FormulaInfo;
  resultType: ResultType;
  /** Field types the formula field may have, the default first. */
  allowedTypes: readonly FieldType[];
}

export type FormulaDefinitionCheck = ({ ok: true } & FormulaDefinition) | { ok: false; errors: FormulaError[] };

/** The checked formulas of the loaded schema's formula fields, as `analyzeFormula` looks them up. */
export function formulaLookup(types: ReadonlyMap<string, EntityTypeMeta>, override?: { type: string; key: string; formula: CheckedFormula | null }): FormulaLookup {
  return (owner, key) => {
    if (override && override.type === owner && override.key === key) return override.formula;
    const f = types.get(owner)?.fields.get(key);
    if (f?.storage.kind !== "formula") return undefined;
    return f.storage.checked;
  };
}

/**
 * Checks a formula for a field `self` of `owner` (null while it does not exist): the parser, the type checker, the
 * nesting rules. Nothing is saved.
 */
export function checkFormulaDefinition(schema: Pick<LoadedSchema, "types" | "schema">, owner: string, self: string | null, source: unknown): FormulaDefinitionCheck {
  if (typeof source !== "string") return { ok: false, errors: [formulaError(0, 0, "formula.error.unexpectedEnd")] };
  if (!schema.types.has(owner)) throw new Error(`unknown entity type "${owner}"`);
  const checked = checkFormula(source, schema.schema, owner);
  if (!checked.ok) return checked;
  const analyzed = analyzeFormula(checked.formula, owner, self === null ? null : { type: owner, key: self }, formulaLookup(schema.types));
  if (!analyzed.ok) return analyzed;
  const resultType = checked.formula.type;
  return { ok: true, formula: checked.formula, info: analyzed.info, resultType, allowedTypes: FIELD_TYPES_FOR_RESULT[resultType] };
}

/**
 * Parses and checks every formula field's stored source against the loaded schema, and classifies it (ADR-0093). A
 * source that no longer checks (it should not happen: what a formula reads cannot go away) reads as null.
 */
export function loadFormulas(types: ReadonlyMap<string, EntityTypeMeta>, schema: Schema): void {
  const formulas: Array<{ type: string; f: FieldMeta }> = [];
  for (const t of types.values()) for (const f of t.fields.values()) if (f.storage.kind === "formula") formulas.push({ type: t.key, f });
  for (const { type, f } of formulas) {
    if (f.storage.kind !== "formula") continue;
    const r = checkFormula(f.storage.source, schema, type);
    f.storage.checked = r.ok && FIELD_TYPES_FOR_RESULT[r.formula.type].includes(f.def.type) ? r.formula : null;
  }
  const lookup = formulaLookup(types);
  const infos = new Map<FieldMeta, FormulaInfo | null>();
  for (const { type, f } of formulas) {
    if (f.storage.kind !== "formula" || !f.storage.checked) continue;
    const a = analyzeFormula(f.storage.checked, type, { type, key: f.def.key }, lookup);
    infos.set(f, a.ok ? a.info : null);
  }
  for (const [f, info] of infos) {
    if (f.storage.kind !== "formula") continue;
    if (!info) {
      f.storage.checked = null;
      continue;
    }
    f.storage.reads = info.reads;
    f.storage.hops = info.hops;
    f.storage.local = info.local;
    f.storage.volatile = info.volatile;
  }
  for (const { f } of formulas) if (f.storage.kind === "formula") f.def.formula = f.storage.checked && f.storage.local ? "local" : "read";
}

/**
 * Formula fields other than `except` that read a field (`field` null: any field of the type, or a path through it).
 * Used to refuse retiring or changing what a formula reads (ADR-0093).
 */
export function formulasReading(schema: Pick<LoadedSchema, "types">, type: string, field: string | null, except?: { type: string; key: string }): string[] {
  const out: string[] = [];
  for (const t of schema.types.values())
    for (const f of t.fields.values()) {
      if (f.storage.kind !== "formula" || !f.storage.checked || (except && t.key === except.type && f.def.key === except.key)) continue;
      // A type's own formulas go with it when the type is retired.
      if (field === null && t.key === type) continue;
      const hit = field === null ? f.storage.hops.includes(type) || f.storage.reads.some((r) => r.type === type) : f.storage.reads.some((r) => r.type === type && r.field === field);
      if (hit) out.push(`${t.key}.${f.def.key}`);
    }
  return out;
}

/**
 * Formula fields that would stop checking if `type.key` got the formula `next` (its nesting or size limits, or a
 * cycle through it): each must still analyze with the new definition in place.
 */
export function formulasBrokenBy(schema: Pick<LoadedSchema, "types">, type: string, key: string, next: CheckedFormula): string[] {
  const lookup = formulaLookup(schema.types, { type, key, formula: next });
  const out: string[] = [];
  for (const t of schema.types.values())
    for (const f of t.fields.values()) {
      if (f.storage.kind !== "formula" || !f.storage.checked || (t.key === type && f.def.key === key)) continue;
      if (!f.storage.reads.some((r) => r.type === type && r.field === key)) continue;
      if (!analyzeFormula(f.storage.checked, t.key, { type: t.key, key: f.def.key }, lookup).ok) out.push(`${t.key}.${f.def.key}`);
    }
  return out;
}
