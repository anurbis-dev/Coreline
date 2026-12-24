// Saved views (ADR-0021): a grid's filter, sort, fields, linked columns, and grouping, kept per entity type,
// personal or shared, for one project or all. Changes are journaled as "_view" events.

import type pg from "pg";
import { isTreeKey, parseTree, validateFilter, type ResolvedCondition } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { prepareColumns, type ColumnSpec } from "./columns.ts";
import { SORTABLE, type SortKey } from "./query.ts";

export interface ViewDefinition {
  filter?: unknown;
  sort?: SortKey[];
  /** The record's own fields shown, in order. */
  fields?: string[];
  /** Columns from linked records (ADR-0020). */
  columns?: ColumnSpec[];
  /** What rows are grouped by: one field, or up to 3 levels with their direction (paths allowed, ADR-0048). */
  groupBy?: string | GroupLevel[] | null;
  /**
   * What only the web page reads (ADR-0021 amendment): panel sections, ticks, summaries, column widths and pins,
   * view mode, density. Stored as given, at most 32 KB; the fields it names are checked against the author's access.
   */
  layout?: Record<string, unknown>;
}

export interface GroupLevel {
  field: string;
  dir: "asc" | "desc";
}

const MAX_GROUP_LEVELS = 3;
const MAX_LAYOUT_BYTES = 32 * 1024;
/** Most conditional formatting rules a layout keeps (ADR-0089), as the web client keeps. */
const MAX_HIGHLIGHTS = 20;
const HIGHLIGHT_COLORS = new Set(["red", "orange", "yellow", "green", "teal", "blue", "purple", "gray"]);
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface SavedView {
  id: number;
  entityType: string;
  project: number | null;
  owner: { id: number; name: string };
  shared: boolean;
  name: string;
  definition: ViewDefinition;
  version: number;
  updatedAt: string;
  /** Whether the reader may change it (its owner, or an administrator). */
  editable: boolean;
  /**
   * False when the view's filter names a field the reader cannot see: the filter is not sent to them (rule 3), and
   * the view cannot be used by them.
   */
  fits: boolean;
}

export class ViewError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const MAX_VIEWS_PER_USER = 500;

/**
 * Whether a field key, or a path through single links (ADR-0048), names a field the reader can see.
 * @returns a check for one key or path
 */
function usableFor(access: Access, type: string): (path: unknown) => boolean {
  const t = access.schema.types.get(type);
  return (path) => typeof path === "string" && t !== undefined && (t.fields.has(path) || (path.includes(".") && validateFilter({ field: path, op: "is_null" }, access.schema.schema, type).ok));
}

/** Checks a definition against what its author may see; a reader with less access gets errors when using it. */
export function checkDefinition(pool: pg.Pool, schema: LoadedSchema, access: Access, type: string, d: ViewDefinition): ViewDefinition {
  const t = access.schema.types.get(type);
  if (!t) throw new ViewError(400, `unknown entity type "${type}"`);
  if (typeof d !== "object" || d === null || Array.isArray(d)) throw new ViewError(400, "definition must be an object");
  const extra = Object.keys(d).filter((k) => !["filter", "sort", "fields", "columns", "groupBy", "layout"].includes(k));
  if (extra.length) throw new ViewError(400, `unknown definition keys: ${extra.join(", ")}`);
  if (d.filter !== undefined) {
    const v = validateFilter(d.filter, access.schema.schema, type, { me: access.user.person, myProjects: access.myProjects });
    if (!v.ok) throw new ViewError(400, `invalid filter: ${v.errors.map((e) => `${e.at || "/"} ${e.message}`).join("; ")}`);
  }
  if (d.sort !== undefined && (!Array.isArray(d.sort) || d.sort.length > 5)) throw new ViewError(400, "sort is a list of at most 5 keys");
  const usable = usableFor(access, type);
  for (const s of d.sort ?? []) {
    if (!usable(s?.field)) throw new ViewError(400, `unknown sort field "${String(s?.field)}"`);
    const v = validateFilter({ field: s.field, op: "is_null" }, access.schema.schema, type);
    if (v.ok && !SORTABLE.has((v.filter as ResolvedCondition).field.type)) throw new ViewError(400, `cannot sort by ${(v.filter as ResolvedCondition).field.type} field "${s.field}"`);
  }
  if (d.fields !== undefined) {
    if (!Array.isArray(d.fields) || d.fields.length > 200) throw new ViewError(400, "fields is a list of at most 200 field keys");
    for (const f of d.fields) if (!t.fields.has(f)) throw new ViewError(400, `unknown field "${f}"`);
  }
  if (d.columns !== undefined) {
    try {
      prepareColumns(pool, schema, access, type, d.columns);
    } catch (e) {
      throw new ViewError(400, (e as Error).message);
    }
  }
  if (Array.isArray(d.groupBy)) {
    if (d.groupBy.length > MAX_GROUP_LEVELS) throw new ViewError(400, `groupBy is at most ${MAX_GROUP_LEVELS} levels`);
    for (const g of d.groupBy) {
      if (!g || typeof g !== "object" || !usable(g.field)) throw new ViewError(400, `unknown group field "${String(g?.field)}"`);
      if (g.dir !== "asc" && g.dir !== "desc") throw new ViewError(400, `group direction must be "asc" or "desc"`);
    }
  } else if (d.groupBy !== undefined && d.groupBy !== null && !usable(d.groupBy)) throw new ViewError(400, `unknown group field "${String(d.groupBy)}"`);
  // A rollup column (`@rollup:<field>`) is only for an own status or choice field with a rollup rule (ADR-0058).
  const hasRollup = (name: unknown) => {
    const f = typeof name === "string" ? (t.fields.get(name) as { type?: string; settings?: Record<string, unknown> } | undefined) : undefined;
    return f !== undefined && (f.type === "status" || f.type === "enum") && f.settings?.rollup !== undefined && f.settings?.rollup !== null;
  };
  if (d.layout !== undefined) checkLayout(d.layout, usable, hasRollup, (filter) => validateFilter(filter, access.schema.schema, type, { me: access.user.person, myProjects: access.myProjects }).ok);
  return d;
}

/** The field a column key names: a rollup suggestion's column (`@rollup:<field>`, ADR-0058) names its field. */
function rollupTarget(key: unknown): unknown {
  return typeof key === "string" && key.startsWith("@rollup:") ? key.slice("@rollup:".length) : key;
}

/**
 * The page's own columns, which are not fields: the thumbnail, and a pipeline step's tasks (`@step:<id>`, ADR-0058),
 * whose tasks are read through the reader's permissions when the view is drawn.
 */
function pageColumn(key: unknown): boolean {
  return key === "@thumbnail" || (typeof key === "string" && /^@step:[1-9]\d{0,17}$/.test(key));
}

/**
 * The page layout of a view: an object of at most 32 KB. The fields it names (summaries, panel sections, group levels,
 * column keys) must be ones the author can see (rule 3), and its own filter must be valid; the rest is the client's.
 */
function checkLayout(layout: unknown, usable: (path: unknown) => boolean, hasRollup: (field: unknown) => boolean, validFilter: (filter: unknown) => boolean): void {
  if (typeof layout !== "object" || layout === null || Array.isArray(layout)) throw new ViewError(400, "layout must be an object");
  if (Buffer.byteLength(JSON.stringify(layout)) > MAX_LAYOUT_BYTES) throw new ViewError(400, `layout is at most ${MAX_LAYOUT_BYTES} bytes`);
  const l = layout as Record<string, unknown>;
  const named: unknown[] = [];
  if (l.summaries !== undefined) {
    if (typeof l.summaries !== "object" || l.summaries === null || Array.isArray(l.summaries)) throw new ViewError(400, "layout.summaries must be an object");
    named.push(...Object.keys(l.summaries));
  }
  for (const key of ["filterSections", "group", "columns"] as const) {
    const list = l[key];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) throw new ViewError(400, `layout.${key} must be a list`);
    // Sections stored before paths are plain field keys.
    for (const item of list) {
      const name = typeof item === "string" ? item : (item as { field?: unknown; key?: unknown } | null)?.[key === "columns" ? "key" : "field"];
      // Step columns are columns of the page only; a rollup column names a field with a rollup rule.
      if (key === "columns" && pageColumn(name)) continue;
      if (key === "columns" && typeof name === "string" && name.startsWith("@rollup:")) {
        if (!hasRollup(rollupTarget(name))) throw new ViewError(400, `no rollup for layout column "${name}"`);
        continue;
      }
      named.push(name);
    }
  }
  if (l.sort !== undefined) {
    if (!Array.isArray(l.sort)) throw new ViewError(400, "layout.sort must be a list");
    named.push(...l.sort.map((x) => (x as { field?: unknown } | null)?.field));
  }
  if (l.formats !== undefined) {
    if (typeof l.formats !== "object" || l.formats === null || Array.isArray(l.formats)) throw new ViewError(400, "layout.formats must be an object");
    named.push(...Object.keys(l.formats));
  }
  if (l.cardFields !== undefined) {
    if (!Array.isArray(l.cardFields)) throw new ViewError(400, "layout.cardFields must be a list");
    named.push(...l.cardFields);
  }
  if (l.facets !== undefined) {
    if (typeof l.facets !== "object" || l.facets === null || Array.isArray(l.facets)) throw new ViewError(400, "layout.facets must be an object");
    named.push(...Object.keys(l.facets));
  }
  // The board (ADR-0073): its column and lane fields; collapsed columns are value keys, not fields.
  if (l.board !== undefined && l.board !== null) {
    if (typeof l.board !== "object" || Array.isArray(l.board)) throw new ViewError(400, "layout.board must be an object");
    const b = l.board as Record<string, unknown>;
    for (const key of ["field", "lanes"] as const) {
      if (b[key] === undefined || b[key] === null) continue;
      if (typeof b[key] !== "string") throw new ViewError(400, `layout.board.${key} must be a field key`);
      named.push(b[key]);
    }
    for (const key of ["collapsed", "collapsedLanes"] as const)
      if (b[key] !== undefined && (!Array.isArray(b[key]) || (b[key] as unknown[]).some((k) => typeof k !== "string"))) throw new ViewError(400, `layout.board.${key} must be a list of strings`);
    if (b.showEmptyLanes !== undefined && typeof b.showEmptyLanes !== "boolean") throw new ViewError(400, "layout.board.showEmptyLanes must be true or false");
  }
  // Conditional formatting (ADR-0089): each rule's filter must be valid for the author, its cell column one they see.
  if (l.highlights !== undefined && l.highlights !== null) {
    if (!Array.isArray(l.highlights) || l.highlights.length > MAX_HIGHLIGHTS) throw new ViewError(400, `layout.highlights must be a list of at most ${MAX_HIGHLIGHTS} rules`);
    for (const r of l.highlights) {
      if (!isPlainObject(r) || !isPlainObject(r.filter) || !HIGHLIGHT_COLORS.has(r.color as string)) throw new ViewError(400, "a layout.highlights rule is { filter, color, target, bold? }");
      if (r.bold !== undefined && typeof r.bold !== "boolean") throw new ViewError(400, "layout.highlights bold must be true or false");
      if (!validFilter(r.filter)) throw new ViewError(400, "invalid filter in layout.highlights");
      if (r.target === "row" || r.target === undefined || pageColumn(r.target)) continue;
      if (typeof r.target === "string" && r.target.startsWith("@rollup:")) {
        if (!hasRollup(rollupTarget(r.target))) throw new ViewError(400, `no rollup for layout.highlights target "${r.target}"`);
        continue;
      }
      named.push(r.target);
    }
  }
  // The thumbnail column is the page's own, not a field.
  for (const path of named) if (path !== "@thumbnail" && !treeAware(usable)(path)) throw new ViewError(400, `unknown field in layout "${String(path)}"`);
  if (l.filter !== undefined && l.filter !== null && !validFilter(l.filter)) throw new ViewError(400, "invalid filter in layout");
}

/** A field check that also reads a tree section's key (ADR-0094): usable when every level of the tree is. */
function treeAware(usable: (path: unknown) => boolean): (path: unknown) => boolean {
  return (path) => {
    if (!isTreeKey(path)) return usable(path);
    const tree = parseTree(path);
    return tree !== null && tree.fields.every(usable);
  };
}

/** The keys of an object whose names pass a check. */
function keepKeys(o: unknown, keep: (key: string) => boolean): unknown {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return o;
  return Object.fromEntries(Object.entries(o).filter(([k]) => keep(k)));
}

/**
 * A view's definition as one reader gets it: fields, columns, sort keys, group levels and layout parts the reader
 * cannot see are left out (rule 3), so a shared view does not tell a reader the keys of fields hidden from them. A
 * filter that names such a field is not sent at all (`fits` false): a filter cut down would show other records.
 */
export function readerDefinition(d: ViewDefinition, access: Access, type: string): { definition: ViewDefinition; fits: boolean } {
  if (typeof d !== "object" || d === null) return { definition: d, fits: true };
  const usable = usableFor(access, type);
  const valid = (filter: unknown) => filter === undefined || filter === null || validateFilter(filter, access.schema.schema, type, { me: access.user.person, myProjects: access.myProjects }).ok;
  // Panel sections and their ticks may name a tree (ADR-0094): every level must be usable.
  const own = (k: unknown) => k === "@thumbnail" || treeAware(usable)(k);
  const out: ViewDefinition = { ...d };
  if (Array.isArray(d.fields)) out.fields = d.fields.filter(usable);
  // Path columns by their path; other kinds (summaries, steps, rollups) are checked when the view's rows are read.
  if (Array.isArray(d.columns)) out.columns = d.columns.filter((c) => (c as { path?: unknown }).path === undefined || usable((c as { path?: unknown }).path));
  if (Array.isArray(d.sort)) out.sort = d.sort.filter((s) => usable(s?.field));
  if (Array.isArray(d.groupBy)) out.groupBy = d.groupBy.filter((g) => usable(g?.field));
  else if (typeof d.groupBy === "string" && !usable(d.groupBy)) out.groupBy = null;
  if (d.layout && typeof d.layout === "object") {
    const l: Record<string, unknown> = { ...d.layout };
    for (const key of ["summaries", "formats", "facets"]) if (l[key] !== undefined) l[key] = keepKeys(l[key], own);
    const item = (key: string) => (x: unknown) => own(typeof x === "string" ? x : (x as Record<string, unknown> | null)?.[key]);
    if (Array.isArray(l.columns))
      l.columns = l.columns.filter((x) => {
        // Items are `{ key, ... }`, or plain keys.
        const key = typeof x === "string" ? x : (x as Record<string, unknown> | null)?.key;
        return pageColumn(key) || own(rollupTarget(key));
      });
    if (Array.isArray(l.filterSections)) l.filterSections = l.filterSections.filter(item("field"));
    if (Array.isArray(l.group)) l.group = l.group.filter(item("field"));
    if (Array.isArray(l.cardFields)) l.cardFields = l.cardFields.filter(own);
    if (Array.isArray(l.sort)) l.sort = l.sort.filter(item("field"));
    // A board field the reader cannot see goes; without its column field the board keeps nothing that names it.
    if (l.board && typeof l.board === "object" && !Array.isArray(l.board)) {
      const b: Record<string, unknown> = { ...(l.board as Record<string, unknown>) };
      if (typeof b.lanes === "string" && !usable(b.lanes)) {
        b.lanes = null;
        b.collapsedLanes = [];
      }
      if (typeof b.field === "string" && !usable(b.field)) {
        b.field = null;
        b.collapsed = [];
      }
      l.board = b;
    }
    // A formatting rule whose filter or cell names a field hidden from the reader is not sent (it would name the field).
    if (Array.isArray(l.highlights))
      l.highlights = l.highlights.filter(
        (r) => isPlainObject(r) && isPlainObject(r.filter) && valid(r.filter) && (r.target === "row" || r.target === undefined || pageColumn(r.target) || own(rollupTarget(r.target))),
      );
    out.layout = l;
  }
  const fits = valid(d.filter) && valid((d.layout as Record<string, unknown> | undefined)?.filter);
  if (!fits) {
    delete out.filter;
    if (out.layout) {
      const { filter: _filter, facets: _facets, ...rest } = out.layout;
      out.layout = rest;
    }
  }
  return { definition: out, fits };
}

export function rowToView(r: Record<string, any>, access: Access): SavedView {
  const read = access.schema.types.has(r.entity_type) ? readerDefinition(r.definition, access, r.entity_type) : { definition: r.definition, fits: true };
  return {
    id: Number(r.id),
    entityType: r.entity_type,
    project: r.project_id === null ? null : Number(r.project_id),
    owner: { id: Number(r.owner_id), name: r.owner_name },
    shared: r.shared,
    name: r.name,
    definition: read.definition,
    fits: read.fits,
    version: r.version,
    updatedAt: String(r.updated_at),
    editable: access.admin || Number(r.owner_id) === access.user.id,
  };
}

export const SELECT_VIEW = `SELECT v.*, u.name AS owner_name FROM saved_views v JOIN users u ON u.id = v.owner_id`;

/** The reader's own views and shared ones, for an entity type the reader may see, in a project (and all-project ones). */
export async function listViews(pool: pg.Pool, access: Access, type: string, project: number | null): Promise<SavedView[]> {
  if (!access.schema.types.has(type)) throw new ViewError(404, `unknown entity type "${type}"`);
  const r = await pool.query(
    `${SELECT_VIEW} WHERE v.entity_type = $1 AND (v.project_id IS NULL OR v.project_id = $2) AND (v.shared OR v.owner_id = $3)
     ORDER BY v.shared, lower(v.name), v.id`,
    [type, project, access.user.id],
  );
  return r.rows.map((row) => rowToView(row, access));
}

async function getVisible(db: pg.Pool | pg.ClientBase, access: Access, id: number, lock = false): Promise<Record<string, any>> {
  const r = await db.query(`${SELECT_VIEW} WHERE v.id = $1${lock ? " FOR UPDATE OF v" : ""}`, [id]);
  const row = r.rows[0];
  if (!row || (!row.shared && Number(row.owner_id) !== access.user.id && !access.admin) || !access.schema.types.has(row.entity_type))
    throw new ViewError(404, `view ${id} does not exist`);
  return row;
}

export async function getView(pool: pg.Pool, access: Access, id: number): Promise<SavedView> {
  return rowToView(await getVisible(pool, access, id), access);
}

async function journal(c: pg.ClientBase, actorId: number, id: number, projectId: number | null, changes: Record<string, unknown>): Promise<void> {
  const { last } = await appendEvents(c, actorId, [{ entityType: "_view", entityId: id, op: "update", projectId, changes }]);
  await notifyEvents(c, last);
}

export async function createView(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  input: { entityType: string; project?: number | null; name: string; shared?: boolean; definition: ViewDefinition },
): Promise<SavedView> {
  const definition = checkDefinition(pool, schema, access, input.entityType, input.definition);
  return inTransaction(pool, async (c) => {
    const n = await c.query("SELECT count(*)::int AS n FROM saved_views WHERE owner_id = $1", [access.user.id]);
    if (n.rows[0].n >= MAX_VIEWS_PER_USER) throw new ViewError(400, `at most ${MAX_VIEWS_PER_USER} views per person`);
    const r = await c.query(
      "INSERT INTO saved_views (entity_type, project_id, owner_id, shared, name, definition) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [input.entityType, input.project ?? null, access.user.id, input.shared ?? false, input.name.trim(), JSON.stringify(definition)],
    );
    const id = Number(r.rows[0].id);
    await journal(c, access.user.id, id, input.project ?? null, { view: [null, { name: input.name, shared: input.shared ?? false }] });
    return rowToView((await c.query(`${SELECT_VIEW} WHERE v.id = $1`, [id])).rows[0], access);
  });
}

/** Changes a view; only its owner or an administrator may. `version` guards against overwriting someone's newer edit. */
export async function updateView(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  id: number,
  patch: { name?: string; shared?: boolean; project?: number | null; definition?: ViewDefinition; version?: number },
): Promise<SavedView> {
  return inTransaction(pool, async (c) => {
    const row = await getVisible(c, access, id, true);
    if (!access.admin && Number(row.owner_id) !== access.user.id) throw new ViewError(403, "only the view's owner or an administrator may change it");
    if (patch.version !== undefined && patch.version !== row.version) throw new ViewError(409, `the view changed (now version ${row.version})`);
    const definition = patch.definition ? checkDefinition(pool, schema, access, row.entity_type, patch.definition) : row.definition;
    await c.query(
      `UPDATE saved_views SET name = $2, shared = $3, project_id = $4, definition = $5, version = version + 1, updated_at = now() WHERE id = $1`,
      [id, patch.name?.trim() ?? row.name, patch.shared ?? row.shared, patch.project === undefined ? row.project_id : patch.project, JSON.stringify(definition)],
    );
    await journal(c, access.user.id, id, row.project_id === null ? null : Number(row.project_id), {
      view: [
        { name: row.name, shared: row.shared, ...(patch.definition ? { definition: row.definition } : {}) },
        { name: patch.name ?? row.name, shared: patch.shared ?? row.shared, ...(patch.definition ? { definition } : {}) },
      ],
    });
    return rowToView((await c.query(`${SELECT_VIEW} WHERE v.id = $1`, [id])).rows[0], access);
  });
}

export async function deleteView(pool: pg.Pool, access: Access, id: number): Promise<void> {
  await inTransaction(pool, async (c) => {
    const row = await getVisible(c, access, id, true);
    if (!access.admin && Number(row.owner_id) !== access.user.id) throw new ViewError(403, "only the view's owner or an administrator may delete it");
    await c.query("DELETE FROM saved_views WHERE id = $1", [id]);
    await journal(c, access.user.id, id, row.project_id === null ? null : Number(row.project_id), { view: [{ name: row.name, definition: row.definition, shared: row.shared }, null] });
  });
}


/** At most this many rows of a saved view per widget read (ADR-0074). */
export const MAX_VIEW_ROWS = 50;
/** At most this many columns a widget shows of a view. */
export const MAX_VIEW_COLUMNS = 12;

/** A column of a view's widget: an own field, or a path through links (computed as a path column). */
export interface ViewColumn {
  key: string;
  path?: string;
}

/**
 * What a dashboard's grid widget reads of a saved view (ADR-0074): the view as the reader may see and use it, its
 * columns in the page's order (own fields and linked paths the reader can see, at most 12), and the query that lists
 * its rows. A view the reader may not see answers 404, one whose filter names a field hidden from them 403.
 * `project` (the dashboard's, else the view's own) narrows a project-scoped type to that project, as the grid page does.
 */
export async function viewRead(
  pool: pg.Pool,
  access: Access,
  id: number,
  project: number | null,
  /** A CSV export (ADR-0084) takes every column; a dashboard widget the first MAX_VIEW_COLUMNS. */
  maxColumns = MAX_VIEW_COLUMNS,
): Promise<{ view: Pick<SavedView, "id" | "name" | "entityType" | "project">; columns: ViewColumn[]; filter: unknown; sort: SortKey[]; groupBy: GroupLevel[] }> {
  const v = await getView(pool, access, id);
  if (!v.fits) throw new ViewError(403, `view ${id} filters by a field you cannot see`);
  const d = v.definition;
  const t = access.schema.types.get(v.entityType)!;
  const usable = usableFor(access, v.entityType);
  const fields = (Array.isArray(d.fields) ? d.fields : []).filter((f) => t.fields.has(f));
  const paths = (Array.isArray(d.columns) ? d.columns : []).map((c) => (c as { path?: unknown }).path).filter((p): p is string => typeof p === "string" && usable(p));
  const known = new Set([...fields, ...paths]);
  // The page's own order when its layout lists the columns; then whatever the definition adds.
  const layoutKeys = Array.isArray(d.layout?.columns)
    ? (d.layout.columns as unknown[]).map((c) => (typeof c === "string" ? c : (c as { key?: unknown } | null)?.key)).filter((k): k is string => typeof k === "string" && known.has(k))
    : [];
  let order = [...new Set([...layoutKeys, ...fields, ...paths])].slice(0, maxColumns);
  // A view that names no columns (made through the API with a filter only) shows the record's name.
  if (!order.length && t.displayField && t.fields.has(t.displayField)) {
    order = [t.displayField];
    fields.push(t.displayField);
  }
  const columns = order.map((key) => (fields.includes(key) ? { key } : { key, path: key }));
  const scope = project ?? v.project;
  const own = scope !== null && t.projectScoped ? { field: "project", op: "is", value: { type: "project", id: scope } } : null;
  const filter = d.filter && own ? { and: [d.filter, own] } : (own ?? d.filter ?? null);
  const groupBy: GroupLevel[] = Array.isArray(d.groupBy) ? d.groupBy : typeof d.groupBy === "string" ? [{ field: d.groupBy, dir: "asc" }] : [];
  return { view: { id: v.id, name: v.name, entityType: v.entityType, project: v.project }, columns, filter, sort: Array.isArray(d.sort) ? d.sort : [], groupBy: groupBy.filter((g) => usable(g.field)) };
}
