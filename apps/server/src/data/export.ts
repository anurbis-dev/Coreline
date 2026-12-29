// CSV export of a view (ADR-0084): the rows a reader sees, in the view's order, with the columns they chose, as text
// a spreadsheet reads. Streamed from one server-side cursor in a read-only snapshot, so memory stays flat whatever
// the row count and every row comes from the same moment.

import type pg from "pg";
import { CSV_BOM, csvLine, exportText, isEntityRef, validateFilter, type EntityRef, type ExportTextContext, type FieldDef, type ResolvedCondition } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { EntityTypeMeta, FieldMeta, LoadedSchema } from "../meta/meta.ts";
import { computeColumns, type PictureSource } from "./columns.ts";
import { QueryError, queryRecords, recordsSql, type SortKey } from "./query.ts";
import { rowToRecord, type StoredRecord } from "./records.ts";

/** Rows fetched from the cursor at a time: one page of path columns and link names each. */
export const EXPORT_BATCH = 1000;
/** Columns in one export; a grid shows fewer. */
export const MAX_EXPORT_COLUMNS = 200;
/** Names of linked records kept during one export; past it the cache starts again (memory stays bounded). */
export const NAME_CACHE = 50_000;

export interface ExportInput {
  type: string;
  filter?: unknown;
  sort?: readonly SortKey[];
  /** Field keys of the type, or paths through single links ("entity:shot.sequence.code"), in column order. */
  columns: readonly string[];
  /** Only these records (a selection), still in the view's order. */
  ids?: readonly number[];
  timeZone?: string;
  /** A byte order mark first, so Excel reads UTF-8 (default true). */
  bom?: boolean;
  separator?: "," | ";" | "\t";
}

interface Column {
  key: string;
  header: string;
  def: FieldDef;
  meta: FieldMeta | undefined;
  /** Set for a column through links. */
  path?: string;
}

/**
 * Resolves the columns against the reader's view of the schema: a field they may not see is unknown, exactly as a
 * field that does not exist, so nothing about it can appear in the file.
 */
export function exportColumns(access: Access, type: EntityTypeMeta, keys: readonly string[]): Column[] {
  if (!keys.length) throw new QueryError("choose at least one column");
  if (keys.length > MAX_EXPORT_COLUMNS) throw new QueryError(`at most ${MAX_EXPORT_COLUMNS} columns`);
  const view = access.schema;
  const seen = new Set<string>();
  const out: Column[] = [];
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (!key.includes(".")) {
      const f = type.fields.get(key);
      if (!f) throw new QueryError(`unknown field "${key}"`);
      out.push({ key, header: f.label, def: f.def, meta: f });
      continue;
    }
    const v = validateFilter({ field: key, op: "is_null" }, view.schema, type.key);
    if (!v.ok) throw new QueryError(`column "${key}": ${v.errors.map((e) => e.message).join("; ")}`);
    const c = v.filter as ResolvedCondition;
    // "Sequence > Episode > Code": each hop's label, as the grid's column header reads.
    const labels = c.steps.map((s) => view.types.get(s.from)?.fields.get(s.field.key)?.label ?? s.field.key);
    const end = view.types.get(c.owner)?.fields.get(c.field.key);
    out.push({ key, header: [...labels, end?.label ?? c.field.key].join(" > "), def: c.field, meta: end, path: key });
  }
  return out;
}

/** Choice labels of a field by key. */
function choiceLabels(schema: LoadedSchema, f: FieldMeta | undefined): Map<string, string> | undefined {
  if (!f) return undefined;
  if (f.def.type === "status") return new Map((schema.statusLists.get(String(f.settings.statusList))?.statuses ?? []).map((s) => [s.key, s.label]));
  if (f.def.type !== "enum" && f.def.type !== "multi_enum") return undefined;
  const raw = Array.isArray(f.settings.values) ? (f.settings.values as Array<{ key?: unknown; label?: unknown }>) : [];
  return new Map(raw.filter((c) => typeof c?.key === "string").map((c) => [String(c.key), String(c.label ?? c.key)]));
}

/**
 * Names of linked records as the reader sees them: the display field of records their row condition lets them see,
 * nothing for the others (so a hidden record leaves no name in the file).
 */
export class LinkNames {
  private readonly names = new Map<string, string | null>();
  private readonly pool: pg.Pool;
  private readonly access: Access;
  private readonly limit: number;
  constructor(pool: pg.Pool, access: Access, limit = NAME_CACHE) {
    this.pool = pool;
    this.access = access;
    this.limit = limit;
  }

  get(ref: EntityRef): string | undefined {
    return this.names.get(`${ref.type}:${ref.id}`) ?? undefined;
  }

  async load(refs: Iterable<EntityRef>): Promise<void> {
    // Cleared before the batch looks at it, so a name this batch finds cached is still there when its cells are written.
    if (this.names.size > this.limit) this.names.clear();
    const want = new Map<string, Set<number>>();
    for (const r of refs) {
      if (this.names.has(`${r.type}:${r.id}`)) continue;
      let ids = want.get(r.type);
      if (!ids) want.set(r.type, (ids = new Set()));
      ids.add(r.id);
    }
    if (!want.size) return;
    for (const [type, idSet] of want) {
      const t = this.access.schema.types.get(type);
      const display = t?.displayField && t.fields.has(t.displayField) ? t.displayField : null;
      const ids = [...idSet];
      for (const id of ids) this.names.set(`${type}:${id}`, null);
      if (!t || !display) continue;
      for (let k = 0; k < ids.length; k += EXPORT_BATCH) {
        const chunk = ids.slice(k, k + EXPORT_BATCH);
        const r = await queryRecords(this.pool, this.access.schema, { type, filter: { field: "id", op: "in", value: chunk }, limit: chunk.length }, this.access);
        for (const rec of r.records) {
          const v = rec.fields[display];
          this.names.set(`${type}:${rec.id}`, v === null || v === undefined ? `#${rec.id}` : String(v));
        }
      }
    }
  }
}

function collectRefs(value: unknown, def: FieldDef, into: EntityRef[]): void {
  if (def.type === "entity" && isEntityRef(value)) into.push(value);
  else if (def.type === "multi_entity" && Array.isArray(value)) for (const v of value) if (isEntityRef(v)) into.push(v);
}

export interface ExportStream {
  /** The suggested file name, without a path. */
  fileName: string;
  /** The file's text, piece by piece; ending it early (the client went away) closes the cursor. */
  chunks: AsyncGenerator<string, void, undefined>;
  /** Releases the cursor of an export whose chunks were never read (the reply failed before streaming). */
  abort(): Promise<void>;
  /** Rows written so far, and whether the file was written to its end. */
  progress(): { rows: number; complete: boolean };
  /** The columns' count, for the log line. */
  columns: number;
}

/**
 * Prepares an export and reads its first batch, so a bad filter, column or permission fails before any byte is sent
 * (the route can still answer with an error). The rest streams as the client reads.
 */
export async function exportCsv(pool: pg.Pool, schema: LoadedSchema, access: Access, input: ExportInput, files?: PictureSource): Promise<ExportStream> {
  const { type, sql, params } = await recordsSql(
    pool,
    schema,
    { type: input.type, filter: input.filter, ...(input.sort ? { sort: input.sort } : {}), ...(input.ids ? { onlyIds: input.ids } : {}), ...(input.timeZone ? { timeZone: input.timeZone } : {}) },
    access,
  );
  const columns = exportColumns(access, type, input.columns);
  const separator = input.separator ?? ",";
  const paths = columns.filter((c) => c.path).map((c) => ({ key: c.key, path: c.path! }));
  const contexts = columns.map((c): ExportTextContext => {
    // Names in the reader's language (ADR-0119): the access schema carries them.
    const choices = choiceLabels(access.schema, c.meta);
    return { ...(choices ? { choices } : {}), fps: Number(c.meta?.settings.fps ?? 24) };
  });
  const names = new LinkNames(pool, access);

  const client = await pool.connect();
  let open = false;
  const close = async (ok: boolean) => {
    if (!open) return;
    open = false;
    try {
      await client.query(ok ? "COMMIT" : "ROLLBACK");
      client.release();
    } catch (e) {
      client.release(e as Error);
    }
  };
  const fetchBatch = async (): Promise<StoredRecord[]> => (await client.query(`FETCH ${EXPORT_BATCH} FROM coreline_export`)).rows.map((r) => rowToRecord(type, r));
  let first: StoredRecord[];
  try {
    // One snapshot for the whole file: rows changed while it streams are read as they were when it started.
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    open = true;
    await client.query(`DECLARE coreline_export NO SCROLL CURSOR FOR ${sql}`, params);
    first = await fetchBatch();
  } catch (e) {
    if (open) await close(false);
    else client.release();
    throw e;
  }

  let started = false;
  let rows = 0;
  let complete = false;
  async function* lines(): AsyncGenerator<string, void, undefined> {
    started = true;
    let ok = false;
    try {
      yield (input.bom === false ? "" : CSV_BOM) +
        csvLine(
          columns.map((c) => c.header),
          separator,
        );
      let batch = first;
      while (batch.length) {
        const pathValues = paths.length ? await computeColumns(pool, schema, access, type.key, batch, paths, input.timeZone, files) : null;
        const refs: EntityRef[] = [];
        const cells = batch.map((rec) => {
          const row = columns.map((c) => (c.path ? pathValues?.get(rec.id)?.[c.key] : rec.fields[c.key]) ?? null);
          row.forEach((v, i) => collectRefs(v, columns[i]!.def, refs));
          return row;
        });
        await names.load(refs);
        const linkName = (ref: EntityRef) => names.get(ref);
        yield cells
          .map((row) =>
            csvLine(
              row.map((v, i) => exportText(columns[i]!.def.type, v, { ...contexts[i], linkName })),
              separator,
            ),
          )
          .join("");
        rows += batch.length;
        if (batch.length < EXPORT_BATCH) break;
        batch = await fetchBatch();
      }
      ok = true;
      complete = true;
    } finally {
      await close(ok);
    }
  }

  const stamp = new Date().toISOString().slice(0, 10);
  return {
    fileName: `${(access.schema.types.get(type.key) ?? type).labelPlural.replace(/[^\p{L}\p{N}_-]+/gu, "_") || type.key}-${stamp}.csv`,
    chunks: lines(),
    abort: async () => {
      if (!started) await close(false);
    },
    progress: () => ({ rows, complete }),
    columns: columns.length,
  };
}
