// Columns from other records (ADR-0020): values up the links ("Shot > Sequence > Episode > Code") and summaries of
// records that link down to a record (task count, status breakdown, latest version, a pivot such as "Anim status").
// Computed for a page of records with the reader's permissions on every record they touch.
// Thumbnails (ADR-0028) are a column too: the first of the type's sources that gives a picture.

import type pg from "pg";
import { CHOICE_TYPES, FILE_TYPES, NUMBER_TYPES, TEXT_TYPES, isEntityRef, validateFilter, type FieldDef, type FieldType, type ResolvedCondition } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { EntityTypeMeta, LoadedSchema } from "../meta/meta.ts";
import { thumbnailSources } from "../meta/thumbnail.ts";
import { fieldValueExpr, linkExpressions } from "../filter/compile.ts";
import { prepare, queryRecords, QueryError, type SortKey } from "./query.ts";
import { rowToRecord, selectColumns, type StoredRecord } from "./records.ts";
import { linkedCounts, ruleOf, suggest } from "../tasks/rollups.ts";
import { computedFieldTypes } from "./computed.ts";

export const MAX_COLUMNS = 20;
export const MAX_COLUMN_IDS = 1000;
const LIST_LIMIT = 100;

export const SUMMARY_OPS = ["count", "count_distinct", "sum", "avg", "min", "max", "breakdown", "list", "latest"] as const;
export type SummaryOp = (typeof SUMMARY_OPS)[number];

/**
 * Small pictures for files, with signed URLs. A file still being processed with no picture yet is marked as such,
 * so clients show progress (ADR-0061); other files without one are left out.
 */
export interface PictureSource {
  pictures(fileIds: number[], baseUrl?: string, options?: { large?: boolean }): Promise<Map<number, Picture>>;
}

/**
 * A video's scrub sprite (ADR-0013): `frames` tiles of `tileWidth` x `tileHeight`, `columns` per row, evenly spread over
 * the clip. Clients show tile `floor(x / width * frames)` while the pointer moves across the thumbnail.
 */
export interface ScrubSprite {
  url: string;
  frames: number;
  columns: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
}

/**
 * A thumbnail: a picture (with `processing` while its renditions are made again, ADR-0072 amendment), or a file that
 * has none yet and is being processed.
 */
export type Picture =
  | {
      url: string;
      width: number | null;
      height: number | null;
      /** The picture's dominant colour, `#rrggbb`, when the media worker found one (ADR-0078). */
      color?: string;
      /** The best big picture, asked for with `large` (ADR-0078). */
      large?: { url: string; width: number | null; height: number | null };
      scrub?: ScrubSprite;
      processing?: true;
    }
  | { processing: true };

export const THUMBNAIL_KEY = "@thumbnail";

/** Step columns (ADR-0058): the records linking to the row, grouped by their step link, with some of their fields. */
export interface StepTasksSpec {
  /** The linked type (the task type of `tasks.model`) and its link to the row. */
  type: string;
  via: string;
  /** Its link to the step; the groups are keyed by the step's id, "" for none. */
  step: string;
  /** Fields of each linked record to return; hidden ones are left out. */
  fields: string[];
  /** Only these steps (ids). */
  steps?: number[];
  filter?: unknown;
  /** Most records per step and row; default 3, at most 20. */
  limit?: number;
}

export const MAX_STEP_TASKS = 20;

export type ColumnSpec =
  /** A query field of the row (ADR-0070), to refresh its value after `columns_stale`. */
  | { key?: string; field: string }
  /** Step columns (ADR-0058). */
  | { key?: string; stepTasks: StepTasksSpec }
  /** The suggestion of a field's status rollup (ADR-0058). */
  | { key?: string; rollup: string }
  /**
   * The record's thumbnail from its type's sources (ADR-0028); with `link`, the thumbnail of the record a single link
   * of the row points at, a query field's latest record included (ADR-0097).
   */
  | { key?: string; thumbnail: true; link?: string }
  /** The picture of one of the record's own image or file fields, with a big one on request (ADR-0078). */
  | { key?: string; picture: { field: string; large?: boolean } }
  /** A field reached through single links, written like a filter path: "entity:shot.sequence.code". */
  | { key?: string; path: string }
  | {
      key?: string;
      summary: {
        /** Records of this type that link to the row through `via`. */
        type: string;
        via: string;
        op: SummaryOp;
        /** The field summarized; not needed for count. */
        field?: string;
        /** Only these child records (any filter, including relative dates and search). */
        filter?: unknown;
        /** latest: which record is "latest"; default newest first by creation. */
        sort?: SortKey[];
      };
    };

const SUM_TYPES: ReadonlySet<FieldType> = NUMBER_TYPES;
const ORDER_TYPES: ReadonlySet<FieldType> = new Set([...NUMBER_TYPES, "date", "datetime", "text", "url", "email"]);
const BREAKDOWN_TYPES: ReadonlySet<FieldType> = new Set([...CHOICE_TYPES, "checkbox", "text"]);
const LIST_TYPES_OK: ReadonlySet<FieldType> = new Set([...TEXT_TYPES, ...NUMBER_TYPES, ...CHOICE_TYPES, "date", "checkbox"]);

/** The key a column's values are returned under. */
export function columnKey(spec: ColumnSpec): string {
  if (spec.key) return spec.key;
  if ("thumbnail" in spec) return typeof spec.link === "string" ? `${THUMBNAIL_KEY}:${spec.link}` : THUMBNAIL_KEY;
  if ("picture" in spec) return `@picture:${spec.picture && typeof spec.picture === "object" ? String(spec.picture.field) : ""}`;
  if ("field" in spec) return String(spec.field);
  if ("path" in spec) return spec.path;
  if ("rollup" in spec) return `rollup:${String(spec.rollup)}`;
  if ("stepTasks" in spec) return spec.stepTasks && typeof spec.stepTasks === "object" ? `${String(spec.stepTasks.type)}.${String(spec.stepTasks.via)}:steps` : "stepTasks";
  const s = spec.summary;
  return `${s.type}.${s.via}:${s.op}${s.field ? `:${s.field}` : ""}`;
}

interface PreparedColumn {
  key: string;
  /** Entity types whose changes can change this column (realtime marks it stale). */
  dependsOn: string[];
  compute(ids: number[], records: Map<number, StoredRecord>): Promise<Map<number, unknown>>;
}

/** Validates column specs against what the reader may see and prepares their computation. */
export function prepareColumns(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  type: string,
  specs: ColumnSpec[],
  timeZone?: string,
  pictures?: PictureSource,
): PreparedColumn[] {
  if (!Array.isArray(specs)) throw new QueryError("columns must be a list");
  if (specs.length > MAX_COLUMNS) throw new QueryError(`at most ${MAX_COLUMNS} columns`);
  const keys = new Set<string>();
  return specs.map((spec, i) => {
    const key = columnKey(spec);
    if (keys.has(key)) throw new QueryError(`column ${i}: key "${key}" is used twice`);
    keys.add(key);
    if (spec && typeof spec === "object" && "field" in spec && typeof spec.field === "string") return queryFieldColumn(schema, access, type, key, spec.field, i);
    if (spec && typeof spec === "object" && "thumbnail" in spec && spec.thumbnail === true)
      return spec.link === undefined ? thumbnailColumn(pool, schema, access, type, key, timeZone, pictures) : linkThumbnailColumn(pool, schema, access, type, key, spec.link, i, timeZone, pictures);
    if (spec && typeof spec === "object" && "picture" in spec) return pictureColumn(access, type, key, spec.picture, i, pictures);
    if (spec && typeof spec === "object" && "path" in spec && typeof spec.path === "string") return pathColumn(pool, schema, access, type, key, spec.path, i, timeZone);
    if (spec && typeof spec === "object" && "summary" in spec && spec.summary) return summaryColumn(pool, schema, access, type, key, spec.summary, i, timeZone);
    if (spec && typeof spec === "object" && "stepTasks" in spec && spec.stepTasks) return stepTasksColumn(pool, schema, access, type, key, spec.stepTasks, i, timeZone);
    if (spec && typeof spec === "object" && "rollup" in spec && typeof spec.rollup === "string") return rollupColumn(pool, schema, access, type, key, spec.rollup, i);
    throw new QueryError(`column ${i}: expected { path }, { summary }, { field }, { stepTasks }, { rollup }, { picture }, or { thumbnail: true }`);
  });
}

/**
 * A computed field's value (query field, ADR-0070; formula field, ADR-0093): the records were read with it, so the
 * column only names it and its dependencies.
 */
function queryFieldColumn(schema: LoadedSchema, access: Access, type: string, key: string, field: string, i: number): PreparedColumn {
  const f = access.schema.types.get(type)?.fields.get(field);
  if (!f || !f.def.computed) throw new QueryError(`column ${i}: "${field}" is not a computed field of "${type}"`);
  return {
    key,
    dependsOn: computedFieldTypes(schema, access, type, field),
    async compute(ids, records) {
      return new Map(ids.map((id) => [id, records.get(id)?.fields[field] ?? null]));
    },
  };
}

function pathColumn(pool: pg.Pool, schema: LoadedSchema, access: Access, type: string, key: string, path: string, i: number, timeZone?: string): PreparedColumn {
  // A path column is the field a filter path names; the validator resolves hops and checks visibility.
  const v = validateFilter({ field: path, op: "is_null" }, access.schema.schema, type);
  if (!v.ok) throw new QueryError(`column ${i}: ${v.errors.map((e) => e.message).join("; ")}`);
  const c = v.filter as ResolvedCondition;
  if (!c.steps.length) throw new QueryError(`column ${i}: "${path}" is a field of the record itself; read it from the record`);
  return {
    key,
    // A computed field at the end (ADR-0070, ADR-0093) also changes with what it reads, and a formula with its record.
    dependsOn: [...new Set([...c.steps.map((s) => s.to), ...(c.field.computed ? [c.owner, ...computedFieldTypes(schema, access, c.owner, c.field.key)] : [])])],
    async compute(ids, records) {
      // Walk hop by hop: one query per hop for the whole page, through the reader's permissions.
      let current = new Map<number, StoredRecord | undefined>(ids.map((id) => [id, records.get(id)]));
      for (const step of c.steps) {
        const want = new Set<number>();
        for (const rec of current.values()) {
          const ref = rec?.fields[step.field.key];
          if (isEntityRef(ref) && ref.type === step.to) want.add(ref.id);
        }
        const loaded = new Map<number, StoredRecord>();
        const list = [...want];
        for (let k = 0; k < list.length; k += 1000) {
          const chunk = list.slice(k, k + 1000);
          const r = await queryRecords(pool, access.schema, { type: step.to, filter: { field: "id", op: "in", value: chunk }, limit: chunk.length, ...(timeZone ? { timeZone } : {}) }, access);
          for (const rec of r.records) loaded.set(rec.id, rec);
        }
        const next = new Map<number, StoredRecord | undefined>();
        for (const [id, rec] of current) {
          const ref = rec?.fields[step.field.key];
          next.set(id, isEntityRef(ref) && ref.type === step.to ? loaded.get(ref.id) : undefined);
        }
        current = next;
      }
      const out = new Map<number, unknown>();
      for (const [id, rec] of current) out.set(id, rec?.fields[c.field.key] ?? null);
      return out;
    },
  };
}

function summaryColumn(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  parentType: string,
  key: string,
  s: Extract<ColumnSpec, { summary: unknown }>["summary"],
  i: number,
  timeZone?: string,
): PreparedColumn {
  const at = `column ${i}`;
  if (!SUMMARY_OPS.includes(s.op)) throw new QueryError(`${at}: op must be one of ${SUMMARY_OPS.join(", ")}`);
  const child = access.schema.types.get(s.type);
  if (!child) throw new QueryError(`${at}: unknown entity type "${s.type}"`);
  const via = child.fields.get(s.via);
  // A computed link (a query field's latest record, ADR-0097) has no stored value to group by.
  if (!via || via.def.computed || (via.def.type !== "entity" && via.def.type !== "multi_entity") || !via.def.targets?.includes(parentType))
    throw new QueryError(`${at}: "${s.type}.${s.via}" is not a stored link to "${parentType}"`);
  let field: FieldDef | null = null;
  if (s.op !== "count") {
    const f = s.field ? child.fields.get(s.field) : undefined;
    if (!f) throw new QueryError(`${at}: ${s.op} needs a visible "field" of "${s.type}"`);
    // Computed fields are not summarized here (ADR-0070): a summary of one would be a subquery per child record.
    if (f.def.computed) throw new QueryError(`${at}: "${f.def.key}" is a computed field; summaries read stored fields`);
    field = f.def;
    const allowed =
      s.op === "sum" || s.op === "avg" ? SUM_TYPES : s.op === "min" || s.op === "max" ? ORDER_TYPES : s.op === "breakdown" ? BREAKDOWN_TYPES : s.op === "list" ? LIST_TYPES_OK : null;
    if (allowed && !allowed.has(f.def.type)) throw new QueryError(`${at}: ${s.op} does not apply to ${f.def.type} field "${f.def.key}"`);
    if (s.op === "count_distinct" && f.def.type === "multi_entity") throw new QueryError(`${at}: count_distinct does not apply to multi_entity fields`);
  }
  // The child records the reader may see, matching the optional filter: the same WHERE as a query.
  const base = prepare(schema, { type: s.type, ...(s.filter !== undefined ? { filter: s.filter } : {}), ...(timeZone ? { timeZone } : {}) }, access);
  const sortKeys = (s.sort ?? [{ field: "created_at", dir: "desc" }]).map((k) => {
    const f = child.fields.get(k.field);
    if (!f) throw new QueryError(`${at}: unknown sort field "${k.field}"`);
    if (f.def.computed) throw new QueryError(`${at}: "${k.field}" is a computed field; sorts here read stored fields`);
    return `${fieldValueExpr(schema.storage, "t", s.type, f.def).expr} ${k.dir === "asc" ? "ASC NULLS LAST" : "DESC NULLS LAST"}`;
  });

  return {
    key,
    dependsOn: [s.type],
    async compute(ids) {
      const params = [...base.params, ids, parentType];
      const idsParam = `$${base.params.length + 1}::bigint[]`;
      const typeParam = `$${base.params.length + 2}::text`;
      // The parent id each child record links to: one per child for a single link, one per element for a list.
      let from = `"${child.table}" t`;
      let parent: string;
      let linkWhere: string;
      if (via.def.type === "entity") {
        const link = linkExpressions(schema.storage, "t", s.type, via.def);
        parent = link.id;
        // A link stored for one target type has no type column; that target is the parent type (checked above).
        linkWhere = `${link.id} = ANY(${idsParam})${link.type ? ` AND ${link.type} = ${typeParam}` : ` AND ${typeParam} IS NOT NULL`}`;
      } else {
        const list = fieldValueExpr(schema.storage, "t", s.type, via.def).expr;
        from += ` CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) AS e(link)`;
        parent = `(e.link->>'id')::bigint`;
        linkWhere = `${parent} = ANY(${idsParam}) AND (e.link->>'type') = ${typeParam}`;
      }
      const where = [...base.where, linkWhere].join(" AND ");
      const value = field ? fieldValueExpr(schema.storage, "t", s.type, field).expr : "";
      const out = new Map<number, unknown>();
      // A fresh empty value per row: rows must not share one object.
      for (const id of ids) out.set(id, s.op === "count" || s.op === "count_distinct" ? 0 : s.op === "breakdown" ? {} : s.op === "list" ? [] : null);

      if (s.op === "breakdown") {
        const r = await pool.query(`SELECT ${parent} AS p, ${value} AS k, count(*)::int AS n FROM ${from} WHERE ${where} GROUP BY 1, 2`, params);
        for (const row of r.rows) {
          const o = out.get(Number(row.p)) as Record<string, number>;
          o[row.k === null ? "" : String(row.k)] = row.n;
        }
        return out;
      }
      if (s.op === "latest") {
        const linkValue = field!.type === "entity" ? linkExpressions(schema.storage, "t", s.type, field!) : null;
        const select = linkValue
          ? `${linkValue.id} AS v_id, ${linkValue.type ?? `'${(field!.targets?.[0] ?? "").replace(/'/g, "")}'`} AS v_type`
          : `${value} AS v`;
        const r = await pool.query(
          `SELECT DISTINCT ON (${parent}) ${parent} AS p, t.id AS child, ${select} FROM ${from} WHERE ${where} ORDER BY ${parent}, ${[...sortKeys, "t.id DESC"].join(", ")}`,
          params,
        );
        for (const row of r.rows) {
          const v = linkValue ? (row.v_id === null ? null : { type: row.v_type, id: Number(row.v_id) }) : normalize(field!, row.v);
          out.set(Number(row.p), { id: Number(row.child), value: v });
        }
        return out;
      }
      const agg =
        s.op === "count"
          ? "count(*)::int"
          : s.op === "count_distinct"
            ? `count(DISTINCT ${field!.type === "entity" ? linkExpressions(schema.storage, "t", s.type, field!).id : value})::int`
            : s.op === "list"
              ? `(array_agg(DISTINCT ${value}) FILTER (WHERE ${value} IS NOT NULL))[1:${LIST_LIMIT}]`
              : `${s.op}(${value})`;
      const r = await pool.query(`SELECT ${parent} AS p, ${agg} AS v FROM ${from} WHERE ${where} GROUP BY 1`, params);
      for (const row of r.rows) {
        let v: unknown = row.v;
        if (s.op === "sum" || s.op === "avg") v = v === null ? null : Number(v);
        else if (s.op === "min" || s.op === "max") v = normalize(field!, v);
        else if (s.op === "list") v = (v as unknown[] | null)?.map((x) => normalize(field!, x)).sort() ?? [];
        out.set(Number(row.p), v);
      }
      return out;
    },
  };
}

/**
 * A field's rollup suggestion (ADR-0058): `{ value, breakdown: [{ value, count }], total }` per row, from the linked
 * records the reader may see. The field, the linked type and its fields must be visible to the reader.
 */
function rollupColumn(pool: pg.Pool, schema: LoadedSchema, access: Access, type: string, key: string, field: string, i: number): PreparedColumn {
  const at = `column ${i}`;
  if (!access.schema.types.get(type)?.fields.has(field)) throw new QueryError(`${at}: unknown field "${field}" on "${type}"`);
  const stored = schema.types.get(type)?.fields.get(field)?.settings.rollup;
  if (stored === undefined || stored === null) throw new QueryError(`${at}: "${type}.${field}" has no rollup`);
  // A rule a later schema change broke (a field retired, a value removed), or one over records the reader may not
  // see, gives empty cells: the page still loads, and the admin sees the rule's problem when editing it.
  const rule = ruleOf(schema, type, field);
  const child = rule ? access.schema.types.get(rule.type) : undefined;
  const usable = rule && child && child.fields.has(rule.via) && child.fields.has(rule.field) ? rule : null;
  return {
    key,
    dependsOn: rule ? [rule.type] : [],
    async compute(ids) {
      if (!usable) return new Map(ids.map((id) => [id, null]));
      const rule = usable;
      const counts = await linkedCounts(pool, schema, type, rule, ids, access);
      const out = new Map<number, unknown>();
      for (const id of ids) {
        const c = counts.get(id) ?? new Map<string, number>();
        const breakdown = [...c].map(([value, count]) => ({ value: value === "" ? null : value, count })).sort((a, b) => b.count - a.count || String(a.value).localeCompare(String(b.value)));
        out.set(id, { value: suggest(rule, c), breakdown, total: breakdown.reduce((n, x) => n + x.count, 0) });
      }
      return out;
    },
  };
}

/**
 * The records linking to each row, grouped by their step link (ADR-0058): one query for the page, through the reader's
 * permissions on the linked type, first created first and at most `limit` per step, with their id, version and the
 * requested fields the reader may see.
 */
function stepTasksColumn(pool: pg.Pool, schema: LoadedSchema, access: Access, parentType: string, key: string, s: StepTasksSpec, i: number, timeZone?: string): PreparedColumn {
  const at = `column ${i}`;
  if (typeof s !== "object" || s === null) throw new QueryError(`${at}: stepTasks must be an object`);
  const child = typeof s.type === "string" ? access.schema.types.get(s.type) : undefined;
  if (!child) throw new QueryError(`${at}: unknown entity type "${String(s.type)}"`);
  const via = typeof s.via === "string" ? child.fields.get(s.via) : undefined;
  if (!via || via.def.computed || via.def.type !== "entity" || !via.def.targets?.includes(parentType)) throw new QueryError(`${at}: "${s.type}.${String(s.via)}" is not a single link to "${parentType}"`);
  const step = typeof s.step === "string" ? child.fields.get(s.step) : undefined;
  // One target type, so a step id names one record (a link to steps or departments could repeat an id).
  if (!step || step.def.computed || step.def.type !== "entity" || step.def.targets?.length !== 1) throw new QueryError(`${at}: "${s.type}.${String(s.step)}" is not a single link to one type`);
  if (!Array.isArray(s.fields) || s.fields.length > 50 || s.fields.some((f) => typeof f !== "string")) throw new QueryError(`${at}: fields must be a list of at most 50 field keys`);
  // Fields the reader may not see, and unknown ones, are left out alike: the answer does not tell them apart.
  const fields = s.fields.filter((f) => child.fields.has(f));
  const limit = s.limit ?? 3;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STEP_TASKS) throw new QueryError(`${at}: limit must be 1..${MAX_STEP_TASKS}`);
  if (s.steps !== undefined && (!Array.isArray(s.steps) || s.steps.length > 200 || s.steps.some((x) => !Number.isSafeInteger(x) || x < 1))) throw new QueryError(`${at}: steps must be a list of step ids`);
  const childMeta = schema.types.get(s.type)!;
  // The linked records the reader may see, matching the optional filter: the same WHERE as a query.
  const base = prepare(schema, { type: s.type, ...(s.filter !== undefined ? { filter: s.filter } : {}), ...(timeZone ? { timeZone } : {}) }, access);
  const link = linkExpressions(schema.storage, "t", s.type, via.def);
  const stepLink = linkExpressions(schema.storage, "t", s.type, step.def);
  return {
    key,
    dependsOn: [s.type],
    async compute(ids) {
      const params = [...base.params, ids, parentType];
      const idsParam = `$${base.params.length + 1}::bigint[]`;
      const typeParam = `$${base.params.length + 2}::text`;
      const where = [...base.where, `${link.id} = ANY(${idsParam})`, link.type ? `${link.type} = ${typeParam}` : `${typeParam} IS NOT NULL`];
      if (s.steps) {
        params.push(s.steps);
        where.push(`${stepLink.id} = ANY($${params.length}::bigint[])`);
      }
      const r = await pool.query(
        `SELECT * FROM (SELECT ${selectColumns(childMeta, "t")}, ${link.id} AS _parent, ${stepLink.id} AS _step,
           row_number() OVER (PARTITION BY ${link.id}, ${stepLink.id} ORDER BY t.created_at, t.id) AS _n
         FROM "${childMeta.table}" t WHERE ${where.join(" AND ")}) x WHERE _n <= ${limit} ORDER BY _parent, _step NULLS LAST, _n`,
        params,
      );
      const out = new Map<number, unknown>(ids.map((id) => [id, {}]));
      for (const row of r.rows) {
        const rec = rowToRecord(childMeta, row);
        const groups = out.get(Number(row._parent)) as Record<string, unknown[]> | undefined;
        if (!groups) continue;
        const g = row._step === null ? "" : String(row._step);
        (groups[g] ??= []).push({ id: rec.id, version: rec.version, fields: Object.fromEntries(fields.map((f) => [f, rec.fields[f] ?? null])) });
      }
      return out;
    },
  };
}

/**
 * The picture of the record's own image or file field (ADR-0078): a project's banner. The field must be one the reader
 * may see; the records were read with the reader's permissions.
 */
function pictureColumn(access: Access, type: string, key: string, spec: unknown, i: number, pictures: PictureSource | undefined): PreparedColumn {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new QueryError(`column ${i}: picture must be { field, large? }`);
  const { field, large, ...rest } = spec as { field?: unknown; large?: unknown };
  if (Object.keys(rest).length) throw new QueryError(`column ${i}: picture takes only field and large`);
  if (large !== undefined && typeof large !== "boolean") throw new QueryError(`column ${i}: picture.large must be true or false`);
  const view = access.schema.types.get(type);
  if (!view) throw new QueryError(`unknown entity type "${type}"`);
  const f = typeof field === "string" ? view.fields.get(field) : undefined;
  if (!f) throw new QueryError(`column ${i}: unknown field "${String(field)}" on "${type}"`);
  if (!FILE_TYPES.has(f.def.type)) throw new QueryError(`column ${i}: "${type}.${String(field)}" is not an image or file field`);
  const name = field as string;
  return {
    key,
    dependsOn: [],
    async compute(ids, records) {
      const out = new Map<number, unknown>(ids.map((id) => [id, null]));
      if (!pictures) return out;
      const fileOf = new Map<number, number>();
      for (const id of ids) {
        const file = (records.get(id)?.fields[name] as { id?: unknown } | null | undefined)?.id;
        if (typeof file === "number") fileOf.set(id, file);
      }
      if (!fileOf.size) return out;
      const found = await pictures.pictures([...new Set(fileOf.values())], "", large ? { large: true } : {});
      for (const [id, file] of fileOf) {
        const pic = found.get(file);
        if (pic) out.set(id, { file, ...pic });
      }
      return out;
    },
  };
}

/** How many links a thumbnail may follow to the linked record's own thumbnail (task → shot → sequence). */
const MAX_THUMBNAIL_LINKS = 2;

type Thumb = Picture & { file: number };
type ThumbnailPart = { dependsOn: string[]; resolve(ids: number[], records: Map<number, StoredRecord>): Promise<Map<number, Thumb>> };

/**
 * The first picture each record gets from its type's sources: its own field, a field up the links, the latest
 * linking record's field, or the thumbnail of a linked record. A source the reader may not see is skipped for that
 * reader.
 */
function thumbnailColumn(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  type: string,
  key: string,
  timeZone: string | undefined,
  pictures: PictureSource | undefined,
  depth = 0,
): PreparedColumn {
  const full = schema.types.get(type);
  const view = access.schema.types.get(type);
  if (!full || !view) throw new QueryError(`unknown entity type "${type}"`);
  /** A part that reads file references: the pictures of those files. */
  const fromFiles = (dependsOn: string[], files: (ids: number[], records: Map<number, StoredRecord>) => Promise<Map<number, unknown>>): ThumbnailPart => ({
    dependsOn,
    async resolve(ids, records) {
      const values = await files(ids, records);
      const fileOf = new Map<number, number>();
      for (const id of ids) {
        const file = (values.get(id) as { id?: unknown } | null | undefined)?.id;
        if (typeof file === "number") fileOf.set(id, file);
      }
      const found = fileOf.size && pictures ? await pictures.pictures([...new Set(fileOf.values())]) : new Map<number, Picture>();
      const out = new Map<number, Thumb>();
      for (const [id, file] of fileOf) {
        const pic = found.get(file);
        if (pic) out.set(id, { file, ...pic });
      }
      return out;
    },
  });
  const parts: ThumbnailPart[] = [];
  for (const [i, source] of thumbnailSources(full).entries()) {
    try {
      if ("field" in source) {
        const f = view.fields.get(source.field);
        if (!f || !FILE_TYPES.has(f.def.type)) continue;
        parts.push(fromFiles([], async (ids, records) => new Map(ids.map((id) => [id, records.get(id)?.fields[source.field]]))));
      } else if ("path" in source) {
        const col = pathColumn(pool, schema, access, type, key, source.path, i, timeZone);
        parts.push(fromFiles(col.dependsOn, (ids, records) => col.compute(ids, records)));
      } else if ("latest" in source) {
        const l = source.latest;
        // Only records that have a file, so an older version's picture shows when the newest has none.
        const hasFile = { field: l.field, op: "is_not_null" };
        const filter = l.filter === undefined ? hasFile : { and: [l.filter, hasFile] };
        const col = summaryColumn(pool, schema, access, type, key, { type: l.type, via: l.via, op: "latest", field: l.field, filter, ...(l.sort ? { sort: l.sort } : {}) }, i, timeZone);
        parts.push(fromFiles(col.dependsOn, async (ids, records) => new Map([...(await col.compute(ids, records))].map(([id, v]) => [id, (v as { value?: unknown } | null)?.value]))));
      } else {
        const part = linkedThumbnail(pool, schema, access, view, source.link, key, timeZone, pictures, depth);
        // A query field's latest record (ADR-0097) also changes with what the field reads.
        if (view.fields.get(source.link)?.def.computed) part.dependsOn = [...part.dependsOn, ...computedFieldTypes(schema, access, type, source.link)];
        parts.push(part);
      }
    } catch (err) {
      // The schema changed since the sources were set, or the reader may not see this source.
      if (err instanceof QueryError) continue;
      throw err;
    }
  }
  return {
    key,
    dependsOn: [...new Set(parts.flatMap((p) => p.dependsOn))],
    async compute(ids, records) {
      const out = new Map<number, unknown>(ids.map((id) => [id, null]));
      if (!pictures) return out;
      let left = ids;
      for (const part of parts) {
        if (!left.length) break;
        const found = await part.resolve(left, records);
        for (const [id, thumb] of found) out.set(id, thumb);
        left = left.filter((id) => !found.has(id));
      }
      return out;
    },
  };
}

/**
 * The thumbnail of the record a single link of the row points at (ADR-0097): a query field's latest record, or a
 * stored link. The linked records of the page are read in one query per target type, through the reader's access.
 */
function linkThumbnailColumn(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  type: string,
  key: string,
  link: unknown,
  i: number,
  timeZone: string | undefined,
  pictures: PictureSource | undefined,
): PreparedColumn {
  const view = access.schema.types.get(type);
  if (!view) throw new QueryError(`unknown entity type "${type}"`);
  if (typeof link !== "string" || view.fields.get(link)?.def.type !== "entity") throw new QueryError(`column ${i}: "${String(link)}" is not a single link of "${type}"`);
  const part = linkedThumbnail(pool, schema, access, view, link, key, timeZone, pictures, 0);
  const own = view.fields.get(link)!.def.computed ? computedFieldTypes(schema, access, type, link) : [];
  return {
    key,
    // A query field's link changes with its child type (ADR-0070); a stored link with the row, which names it.
    dependsOn: [...new Set([...part.dependsOn, ...own])],
    async compute(ids, records) {
      const out = new Map<number, unknown>(ids.map((id) => [id, null]));
      if (!pictures) return out;
      for (const [id, thumb] of await part.resolve(ids, records)) out.set(id, thumb);
      return out;
    },
  };
}

/** The thumbnail a linked record shows itself (a task shows its shot's), through the reader's permissions. */
function linkedThumbnail(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  view: EntityTypeMeta,
  link: string,
  key: string,
  timeZone: string | undefined,
  pictures: PictureSource | undefined,
  depth: number,
): ThumbnailPart {
  const f = view.fields.get(link);
  if (!f || f.def.type !== "entity") throw new QueryError(`"${view.key}.${link}" is not a single link`);
  // Deeper links are not followed, which also stops cycles (a shot showing its task's thumbnail and back).
  if (depth >= MAX_THUMBNAIL_LINKS) throw new QueryError("thumbnail links nested too deep");
  const targets = new Map<string, PreparedColumn>();
  for (const target of f.def.targets ?? []) {
    try {
      targets.set(target, thumbnailColumn(pool, schema, access, target, key, timeZone, pictures, depth + 1));
    } catch (err) {
      if (!(err instanceof QueryError)) throw err;
    }
  }
  return {
    dependsOn: [...targets.keys(), ...[...targets.values()].flatMap((c) => c.dependsOn)],
    async resolve(ids, records) {
      const out = new Map<number, Thumb>();
      for (const [target, col] of targets) {
        const rows = new Map<number, number[]>();
        for (const id of ids) {
          const ref = records.get(id)?.fields[link];
          if (isEntityRef(ref) && ref.type === target) rows.set(ref.id, [...(rows.get(ref.id) ?? []), id]);
        }
        if (!rows.size) continue;
        const linked = await queryRecords(pool, access.schema, { type: target, filter: { field: "id", op: "in", value: [...rows.keys()] }, limit: rows.size }, access);
        const values = await col.compute(
          linked.records.map((r) => r.id),
          new Map(linked.records.map((r) => [r.id, r])),
        );
        for (const [linkedId, thumb] of values) if (thumb) for (const id of rows.get(linkedId) ?? []) out.set(id, thumb as Thumb);
      }
      return out;
    },
  };
}

/** Values read straight from SQL, in the same form records carry them. */
function normalize(def: FieldDef, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (NUMBER_TYPES.has(def.type)) return Number(v);
  // File references are JSON objects read as text from JSONB.
  if (FILE_TYPES.has(def.type) && typeof v === "string") return JSON.parse(v);
  if (def.type === "datetime") return new Date(v as string).toISOString();
  if (def.type === "date") return typeof v === "string" ? v.slice(0, 10) : new Date(v as string).toISOString().slice(0, 10);
  return v;
}

/** Computes columns for records already loaded (a query page) or for ids (a refresh). */
export async function computeColumns(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  type: string,
  rows: StoredRecord[] | number[],
  specs: ColumnSpec[],
  timeZone?: string,
  pictures?: PictureSource,
): Promise<Map<number, Record<string, unknown>>> {
  const prepared = prepareColumns(pool, schema, access, type, specs, timeZone, pictures);
  let records: StoredRecord[];
  if (rows.length && typeof rows[0] === "number") {
    const ids = rows as number[];
    if (ids.length > MAX_COLUMN_IDS) throw new QueryError(`at most ${MAX_COLUMN_IDS} ids`);
    // The reader's time zone: a query field's relative dates (ADR-0070) read as on the page they refresh.
    records = (await queryRecords(pool, access.schema, { type, filter: { field: "id", op: "in", value: ids }, limit: Math.max(1, ids.length), ...(timeZone ? { timeZone } : {}) }, access)).records;
  } else records = rows as StoredRecord[];
  const byId = new Map(records.map((r) => [r.id, r]));
  const ids = records.map((r) => r.id);
  const out = new Map<number, Record<string, unknown>>(ids.map((id) => [id, {}]));
  if (!ids.length) return out;
  for (const col of prepared) {
    const values = await col.compute(ids, byId);
    for (const [id, v] of values) out.get(id)![col.key] = v;
  }
  return out;
}

/** Entity types whose changes can change the given columns. */
export function columnDependencies(pool: pg.Pool, schema: LoadedSchema, access: Access, type: string, specs: ColumnSpec[]): Set<string> {
  return new Set(prepareColumns(pool, schema, access, type, specs).flatMap((c) => c.dependsOn));
}
