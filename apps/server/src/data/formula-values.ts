// Row-local formula values on the paths that serve stored records without the SQL read path (ADR-0093, step 3b):
// realtime deltas, catch-up, agent sync and the write answer. The shared JavaScript evaluator computes them from the
// record's own stored fields; the shared cases keep them equal to what a fresh SQL read gives.

import { evaluateFormula, formulaValue } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { EntityTypeMeta, FieldMeta, LoadedSchema } from "../meta/meta.ts";
import { formulaReadable } from "./computed.ts";
import type { StoredRecord } from "./records.ts";

const noLookup = () => undefined;
const ordered = new WeakMap<EntityTypeMeta, FieldMeta[]>();

/**
 * The type's row-local formula fields, each after the formula fields it reads (a nested formula's value is read from
 * the record, so it must be there first). Cached per loaded type: a schema change loads new metadata.
 */
export function localFormulas(type: EntityTypeMeta): readonly FieldMeta[] {
  const hit = ordered.get(type);
  if (hit) return hit;
  const out: FieldMeta[] = [];
  const done = new Set<FieldMeta>();
  const isLocal = (f: FieldMeta | undefined): f is FieldMeta => f?.storage.kind === "formula" && f.storage.checked !== null && f.def.formula === "local";
  const visit = (f: FieldMeta) => {
    if (done.has(f) || f.storage.kind !== "formula") return;
    done.add(f);
    // `reads` lists nested formulas too; cycles are refused when a formula is saved.
    for (const r of f.storage.reads) {
      const nested = r.type === type.key ? type.fields.get(r.field) : undefined;
      if (isLocal(nested)) visit(nested);
    }
    out.push(f);
  };
  for (const f of type.fields.values()) if (isLocal(f)) visit(f);
  ordered.set(type, out);
  return out;
}

/**
 * The record with every row-local formula value stamped in, as a reader who may see everything gets it. Each such
 * key is always present, with an explicit null for an empty result: a client keeps the old value of a computed key a
 * record lacks, so a missing key would leave a stale value on screen.
 */
export function withFormulaValues(type: EntityTypeMeta, record: StoredRecord): StoredRecord {
  const list = localFormulas(type);
  if (!list.length) return record;
  const fields = { ...record.fields };
  const entity = { type: record.type, id: record.id, fields };
  for (const f of list) {
    if (f.storage.kind !== "formula" || !f.storage.checked) continue;
    fields[f.def.key] = formulaValue(f.def, evaluateFormula(f.storage.checked.expr, entity, noLookup));
  }
  return { ...record, fields };
}

/**
 * A stamped record as this reader gets it: only the fields they may see, and a row-local formula that reads a field
 * they may not see is null (the rule the SQL read path follows, decided per field, never per row).
 */
export function recordForReader(schema: LoadedSchema, access: Access, record: StoredRecord): StoredRecord {
  const view = access.schema.types.get(record.type);
  const fields: Record<string, unknown> = {};
  if (!view) return { ...record, fields };
  for (const key of Object.keys(record.fields)) if (view.fields.has(key)) fields[key] = record.fields[key];
  for (const key of hiddenFormulas(schema, access, record.type)) fields[key] = null;
  return { ...record, fields };
}

const hidden = new WeakMap<Access, Map<string, string[]>>();

/** The row-local formulas of a type this reader sees but may not read every operand of: null for them. Cached. */
function hiddenFormulas(schema: LoadedSchema, access: Access, typeKey: string): string[] {
  let byType = hidden.get(access);
  if (!byType) hidden.set(access, (byType = new Map()));
  const id = `${schema.version}:${typeKey}`;
  let keys = byType.get(id);
  if (!keys) {
    const type = schema.types.get(typeKey);
    const view = access.schema.types.get(typeKey);
    keys = type && view ? localFormulas(type).filter((f) => view.fields.has(f.def.key) && !formulaReadable(schema, access, typeKey, f.def.key)).map((f) => f.def.key) : [];
    byType.set(id, keys);
  }
  return keys;
}

/** Stamps a stored record and, with an access, cuts it to what that reader may see. */
export function servedRecord(schema: LoadedSchema, access: Access | undefined, record: StoredRecord): StoredRecord {
  const type = schema.types.get(record.type);
  const full = type ? withFormulaValues(type, record) : record;
  return access ? recordForReader(schema, access, full) : full;
}
