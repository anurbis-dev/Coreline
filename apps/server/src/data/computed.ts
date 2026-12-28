// Computed fields on read: query fields (ADR-0070) and formula fields (ADR-0093). One expression per field and reader,
// used in the select list, filters, sorts, group counts and summaries, so all of them agree for each reader and none
// of them reveals a field the reader may not see (rule 3).

import { NUMBER_TYPES, formatLocalDate, localDateOf, type FieldDef, type ResolvedCondition, type ResolvedFilter } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { FieldMeta, LoadedSchema } from "../meta/meta.ts";
import { compileFormula, formulaOutputSql } from "../filter/formula-sql.ts";
import { queryFieldTypes, queryReferences, querySql, type QuerySqlContext, type QuerySqlOptions } from "./query-fields.ts";

/** The reader's date (YYYY-MM-DD) in their time zone, what today() is on read; UTC without one. */
export function todayIn(timeZone?: string, now: number = Date.now()): string {
  if (!timeZone) return new Date(now).toISOString().slice(0, 10);
  try {
    return formatLocalDate(localDateOf(now, timeZone));
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

/** The SQL type of a formula field's value, for a typed NULL: from the field's own type, which filters cast to. */
function formulaSqlType(f: FieldMeta): string {
  if (NUMBER_TYPES.has(f.def.type)) return "float8";
  switch (f.def.type) {
    case "checkbox":
      return "boolean";
    case "date":
      return "date";
    case "datetime":
      return "timestamptz";
    default:
      return "text";
  }
}

/**
 * The value of a computed field of the record at `alias` as one SQL expression for this reader. A query field gives
 * its summary (`querySql`); a formula field its compiled formula, or a typed NULL when the reader may not see a field
 * it reads (decided once for the field, never per row: a partial value could tell a hidden value apart).
 */
export function computedSql(ctx: QuerySqlContext, alias: string, owner: string, def: FieldDef, opts: QuerySqlOptions = {}): string {
  const meta = ctx.schema.types.get(owner)?.fields.get(def.key);
  if (!meta) throw new Error(`unknown field "${owner}.${def.key}"`);
  if (meta.storage.kind !== "formula") return querySql(ctx, alias, owner, def, opts);
  const { schema, access, params } = ctx;
  const checked = meta.storage.checked;
  if (!checked || !formulaReadable(schema, access, owner, def.key)) return `NULL::${formulaSqlType(meta)}`;
  const offset = (ctx.offset ?? 0) + params.length;
  const rowFilter = access
    ? (t: string) => {
        const r = access.rows(t, "view");
        return r === "deny" ? ({ kind: "or", children: [] } as const) : r;
      }
    : undefined;
  const compiled = compileFormula(checked, schema.storage, {
    alias,
    paramOffset: offset,
    ...(rowFilter ? { rowFilter } : {}),
    // Nested formulas and query fields as this reader reads them; a nested query field is never grouped.
    computed: (a, o, d, p, off) => computedSql({ schema, access, params: p, offset: off, timeZone: ctx.timeZone }, a, o, d),
    today: todayIn(ctx.timeZone),
    field: meta.def,
  });
  params.push(...compiled.params);
  return compiled.sql;
}

/**
 * The select-list expression for a computed field's value: formula dates and date-times as text, so `formulaValue`
 * reads what the JavaScript evaluator gives.
 */
export function computedSelectSql(ctx: QuerySqlContext, alias: string, owner: string, f: FieldMeta): string {
  const sql = computedSql(ctx, alias, owner, f.def);
  if (f.storage.kind !== "formula" || !f.storage.checked) return sql;
  return formulaOutputSql({ sql, params: [], type: f.storage.checked.type });
}

/**
 * Whether this reader may read every field a formula reads, nested formulas and query fields included (ADR-0093).
 * Without an Access (automation conditions, ADR-0087) every field is readable.
 */
export function formulaReadable(schema: LoadedSchema, access: Access | undefined, owner: string, key: string): boolean {
  if (!access) return true;
  const f = schema.types.get(owner)?.fields.get(key);
  // A formula whose source no longer checks reads as null, and what it names is unknown: nothing of it is shown.
  if (!f || f.storage.kind !== "formula" || !f.storage.checked) return false;
  let cache = readableCache.get(access);
  if (!cache) readableCache.set(access, (cache = new Map()));
  const id = `${owner}.${key}`;
  const hit = cache.get(id);
  if (hit !== undefined) return hit;
  const ok = f.storage.reads.every((r) => {
    if (!access.schema.types.get(r.type)?.fields.has(r.field)) return false;
    const m = schema.types.get(r.type)?.fields.get(r.field);
    return m?.storage.kind !== "query" || queryReadable(schema, access, m);
  });
  cache.set(id, ok);
  return ok;
}
const readableCache = new WeakMap<Access, Map<string, boolean>>();

/** A query field whose child type and every field it reads the reader may see. */
export function queryReadable(schema: LoadedSchema, access: Access, f: FieldMeta): boolean {
  if (f.storage.kind !== "query") return true;
  const spec = f.storage.spec;
  if (access.rows(spec.type, "view") === "deny") return false;
  return queryReferences(schema, spec).every((r) => (r.field === null ? access.schema.types.has(r.type) : !!access.schema.types.get(r.type)?.fields.has(r.field)));
}

/**
 * Types whose changes can change a computed field's value for this reader, besides the record's own type: for a query
 * field, its child type and the types its filter and the reader's row condition reach (`queryFieldTypes`); for a
 * formula, the types its paths reach and those behind the query fields it reads, nested formulas included.
 */
export function computedFieldTypes(schema: LoadedSchema, access: Access | undefined, owner: string, key: string): string[] {
  const f = schema.types.get(owner)?.fields.get(key);
  if (!f) return [];
  if (f.storage.kind === "query") return queryFieldTypes(schema, access, owner, key);
  if (f.storage.kind !== "formula" || !formulaReadable(schema, access, owner, key)) return [];
  const out = new Set<string>(f.storage.hops);
  for (const r of f.storage.reads) {
    const m = schema.types.get(r.type)?.fields.get(r.field);
    if (m?.storage.kind === "query") for (const t of queryFieldTypes(schema, access, r.type, r.field)) out.add(t);
  }
  // The reader's row conditions on the hop types reach further types: a change there can hide a hop's record.
  if (access)
    for (const t of f.storage.hops) {
      const rows = access.rows(t, "view");
      if (rows && rows !== "deny") for (const x of conditionTypes(rows)) out.add(x);
    }
  return [...out];
}

/**
 * A condition on a row-local formula of the record itself, not at the end of a path (ADR-0093, step 3b): realtime
 * stamps its value into the record, so it is judged in memory like a stored field.
 */
export function rowLocalCondition(c: ResolvedCondition): boolean {
  return c.steps.length === 0 && c.field.formula === "local";
}

/**
 * Types behind the computed fields a filter names, on the record or at the end of a path: for a formula field the type
 * that holds it too, since its value changes with an edit of the record itself. With `rowLocal: false`, conditions on
 * the record's own row-local formulas are left out (realtime judges those in memory).
 */
export function filterComputedTypes(schema: LoadedSchema, access: Access | undefined, filter: ResolvedFilter, opts: { rowLocal?: boolean } = {}): Set<string> {
  const out = new Set<string>();
  for (const c of conditions(filter)) {
    if (!c.field.computed || (opts.rowLocal === false && rowLocalCondition(c))) continue;
    for (const t of computedFieldTypes(schema, access, c.owner, c.field.key)) out.add(t);
    if (c.field.formula) out.add(c.owner);
  }
  return out;
}

/** Whether a filter names a formula field that uses today(), on the record or at the end of a path. */
export function filterVolatile(schema: LoadedSchema, filter: ResolvedFilter): boolean {
  return conditions(filter).some((c) => {
    const s = c.field.formula ? schema.types.get(c.owner)?.fields.get(c.field.key)?.storage : undefined;
    return s?.kind === "formula" && s.volatile;
  });
}

function conditions(f: ResolvedFilter): ResolvedCondition[] {
  if (f.kind === "condition") return [f];
  if (f.kind === "not") return conditions(f.child);
  if (f.kind === "related") return conditions(f.where);
  if (f.kind === "reviewSource") return f.visible.flatMap((e) => (e.where ? conditions(e.where) : []));
  return f.children.flatMap(conditions);
}

function conditionTypes(f: ResolvedFilter): string[] {
  if (f.kind === "condition") return f.steps.map((s) => s.to);
  if (f.kind === "not") return conditionTypes(f.child);
  if (f.kind === "related") return [f.type, ...conditionTypes(f.where)];
  if (f.kind === "reviewSource") return f.visible.flatMap((e) => [e.type, ...(e.where ? conditionTypes(e.where) : [])]);
  return f.children.flatMap(conditionTypes);
}
