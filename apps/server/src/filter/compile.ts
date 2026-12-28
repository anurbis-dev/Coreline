// Compiles a validated filter (ADR-0006) to a parameterized SQL condition.
// Field storage (real column or JSONB key, ADR-0001) comes from a resolver, so the language stays storage-agnostic.
//
// Null safety: `not` is pushed down to the leaves. A positive leaf is TRUE exactly when the JavaScript
// evaluator says true and FALSE or NULL otherwise; since no NOT remains above it, NULL behaves as FALSE.
// A negated leaf is written `(leaf) IS NOT TRUE`, which is never NULL.

import type { QuerySpec } from "../data/query-fields.ts";
import { LIST_TYPES, NEGATIVE_OF, NUMBER_TYPES, isEntityRef, type CheckedFormula, type EntityRef, type FieldDef, type Operator, type ResolvedCondition, type ResolvedFilter, type ResolvedRelated, type ResolvedReviewSource } from "@coreline/shared";

export type FieldStorage =
  | { kind: "json"; key: string }
  /** For a link field `column` holds the id; `typeColumn` holds the type when the link has several targets. */
  | { kind: "column"; column: string; typeColumn?: string }
  /** A query field (ADR-0070): no storage, a per-reader expression over the records linking to the row. */
  | { kind: "query"; spec: QuerySpec }
  /**
   * A formula field (ADR-0093): no storage, a per-reader expression over the record's fields. `checked` is null when
   * the stored source no longer checks against the schema (the value reads as null). `local`: reads only the record's
   * own stored fields and is not volatile; `volatile`: uses today(), directly or through a nested formula. `reads`:
   * every field it reads, nested formulas expanded (each nested formula and query field is listed itself, not what a
   * query field reads); `hops`: the types its paths reach, nested formulas included.
   */
  | {
      kind: "formula";
      source: string;
      checked: CheckedFormula | null;
      local: boolean;
      volatile: boolean;
      reads: ReadonlyArray<{ type: string; field: string }>;
      hops: readonly string[];
    };

/** A field without stored values: a query field or a formula field. */
export const isComputedStorage = (s: FieldStorage): s is Extract<FieldStorage, { kind: "query" | "formula" }> => s.kind === "query" || s.kind === "formula";

export interface StorageResolver {
  /** Quoted, schema-qualified table name for an entity type. */
  table(entityType: string): string;
  field(entityType: string, field: FieldDef): FieldStorage;
}

export interface CompiledFilter {
  sql: string;
  params: unknown[];
}

export interface CompileOptions {
  /** Alias of the root table in the surrounding query. */
  alias: string;
  entityType: string;
  /** Number of parameters already used by the surrounding query. */
  paramOffset?: number;
  /**
   * Row permissions (ADR-0009): the view condition for records of a type reached through a link path,
   * so a path cannot probe records the user may not see. Null means unrestricted.
   * Conditions themselves are compiled without further row filters (they come from admins, not users).
   */
  rowFilter?: (entityType: string) => ResolvedFilter | null;
  /**
   * The value of a query field (ADR-0070) of the record at `alias`, for the reader; `params` are this filter's own,
   * numbered after `offset`. Without it a filter naming a query field is refused.
   */
  computed?: (alias: string, owner: string, def: FieldDef, params: unknown[], offset: number) => string;
}

const SAFE_NAME = /^[a-z_][a-z0-9_]*$/;
const ident = (name: string): string => {
  if (!SAFE_NAME.test(name)) throw new Error(`unsafe identifier: ${name}`);
  return `"${name}"`;
};
/** Field keys are inlined as literals (not parameters) so expression indexes and statistics can match them. */
const jsonKey = (key: string): string => {
  if (!SAFE_NAME.test(key)) throw new Error(`unsafe field key: ${key}`);
  return `'${key}'`;
};

export function compileFilter(filter: ResolvedFilter, storage: StorageResolver, options: CompileOptions): CompiledFilter {
  const params: unknown[] = [];
  const offset = options.paramOffset ?? 0;
  let aliasCounter = 0;
  const param = (value: unknown, cast: string): string => {
    params.push(value);
    return `$${offset + params.length}::${cast}`;
  };

  const sql = node(filter, false, options.alias, options.entityType, true);
  return { sql, params };

  function node(f: ResolvedFilter, negate: boolean, alias: string, type: string, guarded: boolean): string {
    switch (f.kind) {
      case "and":
      case "or": {
        // De Morgan: a negated AND becomes an OR of negated children, and the other way round.
        const joinAnd = (f.kind === "and") !== negate;
        if (f.children.length === 0) return joinAnd ? "TRUE" : "FALSE";
        return `(${f.children.map((c) => node(c, negate, alias, type, guarded)).join(joinAnd ? " AND " : " OR ")})`;
      }
      case "not":
        return node(f.child, !negate, alias, type, guarded);
      case "related": {
        // EXISTS and a count comparison are never NULL, so a plain NOT is the exact complement.
        const sql = relatedSql(f, alias, guarded);
        return negate ? `(NOT ${sql})` : sql;
      }
      case "reviewSource": {
        // NOT EXISTS is never NULL, so a plain NOT is the exact complement.
        const sql = reviewSourceSql(f, alias, type);
        return negate ? `(NOT ${sql})` : sql;
      }
      case "condition": {
        const positiveOp = NEGATIVE_OF[f.op];
        const op = positiveOp ?? f.op;
        const leaf = conditionSql(f, op, alias, type, guarded);
        return negate !== (positiveOp !== undefined) ? `((${leaf}) IS NOT TRUE)` : leaf;
      }
    }
  }

  function conditionSql(c: ResolvedCondition, op: Operator, baseAlias: string, baseType: string, guarded: boolean): string {
    let alias = baseAlias;
    let owner = baseType;
    const joins: string[] = [];
    for (const step of c.steps) {
      const next = `f${++aliasCounter}`;
      const link = linkExprs(alias, owner, step.field);
      const typeCheck = link.type ? ` AND ${link.type} = ${param(step.to, "text")}` : "";
      const rows = guarded ? options.rowFilter?.(step.to) : null;
      const rowCheck = rows ? ` AND ${node(rows, false, next, step.to, false)}` : "";
      joins.push(`${storage.table(step.to)} ${next} WHERE ${next}.id = ${link.id}${typeCheck} AND ${next}.deleted_at IS NULL${rowCheck}`);
      alias = next;
      owner = step.to;
    }
    // Paths become nested EXISTS; an unlinked or deleted record makes the positive leaf FALSE.
    // is_null is the one positive operator an unlinked record satisfies, so it becomes "no linked non-empty value".
    const nullThroughPath = op === "is_null" && joins.length > 0;
    let sql = leafSql(alias, owner, c.field, op, c.value);
    if (nullThroughPath) sql = `(${sql}) IS NOT TRUE`;
    for (const j of joins.reverse()) sql = `EXISTS (SELECT 1 FROM ${j} AND ${sql})`;
    return nullThroughPath ? `(NOT ${sql})` : sql;
  }

  function linkExprs(alias: string, owner: string, def: FieldDef): { id: string; type?: string } {
    return linkExpressions(storage, alias, owner, def);
  }

  /**
   * The row at `alias` mirrors no review note, or one from a review the reader may see (ADR-0110). One probe of the
   * link table's unique (note_type, note_id) index per row; only mirrored rows read further. A NULL from a condition
   * on the reviewed record counts as not visible.
   */
  function reviewSourceSql(f: ResolvedReviewSource, alias: string, type: string): string {
    const l = `l${++aliasCounter}`;
    const v = `v${++aliasCounter}`;
    const visible = f.visible.map((e) => {
      const target = `${v}.record_type = ${param(e.type, "text")} AND ${v}.field = ${param(e.field, "text")}`;
      if (!e.where) return `(${target})`;
      const x = `x${++aliasCounter}`;
      return `(${target} AND EXISTS (SELECT 1 FROM ${storage.table(e.type)} ${x} WHERE ${x}.id = ${v}.record_id AND ${node(e.where, false, x, e.type, false)}))`;
    });
    const hidden = visible.length ? ` AND (${visible.join(" OR ")}) IS NOT TRUE` : "";
    return `(NOT EXISTS (SELECT 1 FROM review_note_links ${l} JOIN reviews ${v} ON ${v}.id = ${l}.review_id WHERE ${l}.note_type = ${param(type, "text")} AND ${l}.note_id = ${alias}.id${hidden}))`;
  }

  /**
   * Records of another type linking to the row at `alias` (ADR-0087), the same SQL shape as a query field (ADR-0070):
   * served by the link's index. With row permissions, only records the reader may see count.
   */
  function relatedSql(r: ResolvedRelated, alias: string, guarded: boolean): string {
    const c = `r${++aliasCounter}`;
    const conds: string[] = [];
    if (r.via.type === "entity") {
      const link = linkExprs(c, r.type, r.via);
      conds.push(`${link.id} = ${alias}.id`);
      if (link.type) conds.push(`${link.type} = ${param(r.parent, "text")}`);
    } else {
      const list = fieldValueExpr(storage, c, r.type, r.via).expr;
      conds.push(`${list} @> jsonb_build_array(jsonb_build_object('type', ${param(r.parent, "text")}::text, 'id', ${alias}.id))`);
    }
    conds.push(`${c}.deleted_at IS NULL`);
    const rows = guarded ? options.rowFilter?.(r.type) : null;
    if (rows) conds.push(node(rows, false, c, r.type, false));
    const from = `FROM ${storage.table(r.type)} ${c} WHERE ${conds.join(" AND ")}`;
    switch (r.match) {
      case "any":
        return `EXISTS (SELECT 1 ${from} AND ${node(r.where, false, c, r.type, guarded)})`;
      case "none":
        return `(NOT EXISTS (SELECT 1 ${from} AND ${node(r.where, false, c, r.type, guarded)}))`;
      case "all":
        // At least one, and none that does not match (the negated filter is null-safe).
        return `(EXISTS (SELECT 1 ${from}) AND NOT EXISTS (SELECT 1 ${from} AND ${node(r.where, true, c, r.type, guarded)}))`;
      case "count": {
        const ops = { is: "=", is_not: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
        return `((SELECT count(*) ${from} AND ${node(r.where, false, c, r.type, guarded)}) ${ops[r.count!.op]} ${param(r.count!.value, "bigint")})`;
      }
    }
  }

  function valueExpr(alias: string, owner: string, def: FieldDef): { expr: string; cast: string } {
    if (isComputedStorage(storage.field(owner, def))) {
      if (!options.computed) throw new Error(`computed field "${def.key}" needs the reader to be compiled`);
      return { expr: options.computed(alias, owner, def, params, offset), cast: castFor(def) };
    }
    return fieldValueExpr(storage, alias, owner, def);
  }

  function leafSql(alias: string, owner: string, def: FieldDef, op: Operator, value: unknown): string {
    if (def.type === "entity") return entityLeaf(alias, owner, def, op, value);
    const { expr, cast } = valueExpr(alias, owner, def);
    const isList = LIST_TYPES.has(def.type);
    if (op === "type_is") {
      // A list of links holds a link of one of the types: containment of a partial object.
      const types = (Array.isArray(value) ? value : [value]) as string[];
      return `(${expr} @> ANY (${param(types.map((t) => JSON.stringify([{ type: t }])), "jsonb[]")}))`;
    }
    if (op === "is_null") return isList ? `(${expr} IS NULL OR ${expr} IN ('null'::jsonb, '[]'::jsonb))` : `(${expr} IS NULL)`;
    if (isList) {
      const element = (v: unknown) => JSON.stringify([isEntityRef(v) ? { type: v.type, id: v.id } : v]);
      if (op === "contains") return `(${expr} @> ${param(element(value), "jsonb")})`;
      if (op === "contains_any") return `(${expr} @> ANY (${param((value as unknown[]).map(element), "jsonb[]")}))`;
      throw new Error(`operator ${op} is not supported for ${def.type}`);
    }
    switch (op) {
      case "is":
        return `(${expr} = ${param(value, cast)})`;
      case "in":
        return `(${expr} = ANY (${param(value, `${cast}[]`)}))`;
      case "contains":
        return `(${expr} ILIKE ${param(`%${escapeLike(value as string)}%`, "text")})`;
      case "starts_with":
        return `(${expr} LIKE ${param(`${escapeLike(value as string)}%`, "text")})`;
      case "ends_with":
        return `(${expr} LIKE ${param(`%${escapeLike(value as string)}`, "text")})`;
      case "gt":
        return `(${expr} > ${param(value, cast)})`;
      case "gte":
        return `(${expr} >= ${param(value, cast)})`;
      case "lt":
        return `(${expr} < ${param(value, cast)})`;
      case "lte":
        return `(${expr} <= ${param(value, cast)})`;
      case "between": {
        const [from, to] = value as [unknown, unknown];
        return `(${expr} BETWEEN ${param(from, cast)} AND ${param(to, cast)})`;
      }
      default:
        throw new Error(`operator ${op} is not a positive operator`);
    }
  }

  function entityLeaf(alias: string, owner: string, def: FieldDef, op: Operator, value: unknown): string {
    // A query field's latest record (ADR-0097): its expression is the linked id, of its one target type.
    const link = isComputedStorage(storage.field(owner, def)) ? { id: valueExpr(alias, owner, def).expr } : linkExprs(alias, owner, def);
    if (op === "is_null") return `(${link.id} IS NULL)`;
    const match = (ref: EntityRef) =>
      link.type ? `(${link.id} = ${param(ref.id, "bigint")} AND ${link.type} = ${param(ref.type, "text")})` : `(${link.id} = ${param(ref.id, "bigint")})`;
    if (op === "type_is") {
      const types = (Array.isArray(value) ? value : [value]) as string[];
      // A link stored for a single target type has no type column: its type is that target.
      const typeExpr = link.type ?? param(def.targets?.[0] ?? "", "text");
      return `(${link.id} IS NOT NULL AND ${typeExpr} = ANY (${param(types, "text[]")}))`;
    }
    if (op === "is") return match(value as EntityRef);
    if (op === "in") return `(${(value as EntityRef[]).map(match).join(" OR ")})`;
    throw new Error(`operator ${op} is not supported for entity`);
  }
}

/** SQL expressions for a single link's id and, when stored, its type (none when the link has one target and a column). */
export function linkExpressions(storage: StorageResolver, alias: string, owner: string, def: FieldDef): { id: string; type?: string } {
  const s = storage.field(owner, def);
  if (isComputedStorage(s)) throw new Error(`computed field "${def.key}" is not a link`);
  if (s.kind === "json") {
    const key = jsonKey(def.key);
    return { id: `((${alias}.data->${key})->>'id')::bigint`, type: `((${alias}.data->${key})->>'type')` };
  }
  return s.typeColumn ? { id: `${alias}.${ident(s.column)}`, type: `${alias}.${ident(s.typeColumn)}` } : { id: `${alias}.${ident(s.column)}` };
}

/** Typed SQL expression for a field (no parameters), and the cast to use for values compared with it. */
export function fieldValueExpr(storage: StorageResolver, alias: string, owner: string, def: FieldDef): { expr: string; cast: string } {
  const s = storage.field(owner, def);
  const cast = castFor(def);
  if (isComputedStorage(s)) throw new Error(`computed field "${def.key}" has no stored value; compile it with the reader (ADR-0070, ADR-0093)`);
  if (s.kind === "column") return { expr: `${alias}.${ident(s.column)}`, cast };
  const key = jsonKey(def.key);
  if (LIST_TYPES.has(def.type)) return { expr: `(${alias}.data->${key})`, cast };
  const text = `(${alias}.data->>${key})`;
  // Dates in JSONB compare as ISO text; other non-text types are cast from text.
  return { expr: cast === "text" || def.type === "date" ? text : `(${text})::${cast}`, cast: def.type === "date" ? "text" : cast };
}

function castFor(def: FieldDef): string {
  if (NUMBER_TYPES.has(def.type)) return "numeric";
  if (LIST_TYPES.has(def.type)) return "jsonb";
  switch (def.type) {
    case "checkbox":
      return "boolean";
    case "date":
      return "date";
    case "datetime":
      return "timestamptz";
    case "multi_entity":
    case "tags":
      return "jsonb";
    default:
      return "text";
  }
}

/** Escapes LIKE wildcards so user text matches literally (backslash is the default LIKE escape). */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}
