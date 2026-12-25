// A grid widget set up in place (ADR-0103 slice 2), the pure part: its columns as fields, its rows with group headers,
// paging (the next page appended, a refresh that keeps the rows held), the live subscription that keeps the held rows
// current by key, and the editor's choices (columns, sort, group, turning a saved view into an in-place grid).

import { resolvePath, pathChoices, PATH_SEPARATOR } from "./field-paths.js";
import { GRID_PAGE, MAX_GRID_COLUMNS, MAX_GRID_HELD, MAX_GRID_PAGE, MAX_GRID_SORT, gridSort, isPathColumn } from "/shared/widgets.ts";

export { GRID_PAGE, MAX_GRID_COLUMNS, MAX_GRID_HELD, MAX_GRID_PAGE, MAX_GRID_SORT };

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ type: string, id: number, version: number, projectId?: number | null, fields: Record<string, any>, columns?: Record<string, any> }} GridRow
 * @typedef {{ records: GridRow[], nextCursor: string | null }} GridAnswer
 * @typedef {{ key: string, path?: string }} GridColumnSpec a column as the drawing code takes it: an own field, or a path
 * @typedef {{ column: GridColumnSpec, field: Field, label: string, editable: boolean }} GridColumn
 * @typedef {{ kind: "group", value: unknown, count: number, more: boolean } | { kind: "record", record: GridRow }} GridLine
 * @typedef {{ field: string, dir: "asc" | "desc" }} GridKey
 * @typedef {{ columns: string[], sort: GridKey[], group: GridKey | null, rows: number }} GridChoices the editor's in-place settings
 */

/** Field types the query sorts by (ADR-0048), so a grid widget may sort or group by them. */
export const SORTABLE_TYPES = new Set(["text", "url", "email", "color", "number", "percent", "duration", "currency", "timecode", "checkbox", "date", "datetime", "enum", "status"]);
/** Field types a grid widget does not offer as a column: drawn by the main grid only (thumbnails, files, day ranges). */
const NOT_COLUMNS = new Set(["date_ranges", "link_terms", "step_tasks", "rollup", "thumbnail", "image", "file"]);
/** Link steps the editor offers through, at most. */
export const COLUMN_HOPS = 2;

/**
 * The columns of an in-place grid as the reader may see them: each path read against the schema, in the widget's
 * order. A path the reader cannot read is left out (the server leaves out the whole widget, so this is only a guard).
 * `editable`: an own field the reader may edit (paths through links are read-only in the card).
 * @param {Schema} schema
 * @param {string} type
 * @param {unknown} columns the body's paths
 * @param {(field: Field) => boolean} canEdit the main grid's rule (`isEditable` of ui/fields.js)
 * @returns {GridColumn[]}
 */
export function gridColumns(schema, type, columns, canEdit) {
  if (!Array.isArray(columns)) return [];
  /** @type {GridColumn[]} */
  const out = [];
  for (const c of columns) {
    if (typeof c !== "string") continue;
    const r = resolvePath(schema, type, c);
    if (!r) continue;
    const path = isPathColumn(c);
    out.push({ column: path ? { key: c, path: c } : { key: c }, field: r.field, label: r.label, editable: !path && canEdit(r.field) });
  }
  return out;
}

/**
 * The value a row shows in a column: an own field from the record, a path from the row's computed columns.
 * @param {GridRow} row
 * @param {GridColumnSpec} column
 */
export function gridCell(row, column) {
  if (column.path !== undefined) return row.columns?.[column.key] ?? null;
  return row.fields?.[column.key] ?? null;
}

/**
 * The rows with a header before each run of equal group values (the server sorts by the group key first). A header
 * counts the rows of its run held now; the last run is `more` when another page may continue it.
 * @param {GridRow[]} records
 * @param {GridColumnSpec | null} group the group key as a column, or null when the grid does not group
 * @param {boolean} hasMore whether a next page exists
 * @returns {GridLine[]}
 */
export function groupLines(records, group, hasMore) {
  if (!group) return records.map((record) => ({ kind: "record", record }));
  /** @type {GridLine[]} */
  const out = [];
  /** @type {{ kind: "group", value: unknown, count: number, more: boolean } | null} */
  let head = null;
  let last = "";
  for (const record of records) {
    const value = gridCell(record, group);
    const key = JSON.stringify(value ?? null);
    if (!head || key !== last) {
      head = { kind: "group", value: value ?? null, count: 0, more: false };
      out.push(head);
      last = key;
    }
    head.count++;
    out.push({ kind: "record", record });
  }
  if (head && hasMore) head.more = true;
  return out;
}

/**
 * The next page appended to the rows held: a row already held (moved up by an edit meanwhile) is not shown twice, and
 * a card holds at most MAX_GRID_HELD rows.
 * @param {GridAnswer} held
 * @param {GridAnswer} page
 * @returns {GridAnswer & { full: boolean }} `full`: the card holds as many rows as it may
 */
export function appendPage(held, page) {
  const ids = new Set(held.records.map((r) => r.id));
  const records = [...held.records, ...page.records.filter((r) => !ids.has(r.id))];
  const full = records.length >= MAX_GRID_HELD;
  return { ...held, records: records.slice(0, MAX_GRID_HELD), nextCursor: full ? null : page.nextCursor, full: full && (page.nextCursor !== null || records.length > MAX_GRID_HELD) };
}

/**
 * How many rows a refresh reads so the card keeps its place: the rows held, at least one page, at most a card's worth.
 * @param {number} held
 * @param {number} page
 */
export function refreshLimit(held, page) {
  return Math.min(MAX_GRID_HELD, Math.max(page, held));
}

/**
 * The read's filter as the server applies it: the body's filter (follow condition and record already in), and on a
 * project's page `project is <id>` for a project-scoped type, as `read-many` adds it (ADR-0062).
 * @param {Record<string, unknown>} body the composed query body
 * @param {number | null} projectId
 * @param {boolean} projectScoped
 * @returns {unknown}
 */
export function readFilter(body, projectId, projectScoped) {
  const own = projectId !== null && projectScoped ? { field: "project", op: "is", value: { type: "project", id: projectId } } : null;
  const f = body.filter ?? null;
  return f && own ? { and: [f, own] } : (own ?? f);
}

/**
 * The realtime subscription that keeps the held rows current by key (rule 5): the read's filter narrowed to their ids.
 * A row edited out of the filter arrives as a removal; rows entering it come with the page read again.
 * @param {string} type
 * @param {unknown} filter the read's filter (`readFilter`)
 * @param {GridRow[]} records
 * @param {string} [timeZone] relative dates in the filter count in the zone the rows were read in
 * @returns {{ type: string, filter: unknown, timeZone?: string } | null} null with no rows held
 */
export function liveSpec(type, filter, records, timeZone) {
  const ids = records.map((r) => r.id);
  if (!ids.length) return null;
  const own = { field: "id", op: "in", value: ids };
  return { type, filter: filter ? { and: [filter, own] } : own, ...(timeZone ? { timeZone } : {}) };
}

// --- The editor's choices ----------------------------------------------------------------------------------------

/**
 * The columns the editor offers for a type: its own fields, then fields one or two single links away ("Shot ▸ Code"),
 * each with whether it may sort or group the grid. Fields that cannot be a column are left out.
 * @param {Schema} schema
 * @param {string} type
 * @returns {{ path: string, label: string, sortable: boolean }[]}
 */
export function columnChoices(schema, type) {
  const start = schema.entityTypes.find((t) => t.key === type);
  if (!start) return [];
  /** @type {{ path: string, label: string, sortable: boolean }[]} */
  const out = [];
  const visit = (/** @type {EntityType} */ at, /** @type {string} */ prefix, /** @type {string} */ labelPrefix, /** @type {number} */ hops) => {
    for (const c of pathChoices(schema, at, prefix, hops)) {
      if (!NOT_COLUMNS.has(c.field.type)) {
        out.push({ path: c.path, label: `${labelPrefix}${c.label}`, sortable: SORTABLE_TYPES.has(c.field.type) && !c.field.computed });
      }
      if (hops + 1 > COLUMN_HOPS || !c.next) continue;
      for (const n of c.next) visit(n.type, n.path, `${labelPrefix}${c.label}${c.next.length > 1 ? `${PATH_SEPARATOR}${n.type.label}` : ""}${PATH_SEPARATOR}`, hops + 1);
    }
  };
  visit(start, "", "", 0);
  return out;
}

/**
 * The editor's in-place settings for a new grid of a type: the record's name (or its first field) and up to three
 * more of its own fields, sorted by nothing, not grouped, a page of 25.
 * @param {Schema} schema
 * @param {string} type
 * @returns {GridChoices}
 */
export function newGridChoices(schema, type) {
  const t = schema.entityTypes.find((x) => x.key === type);
  const own = columnChoices(schema, type).filter((c) => !isPathColumn(c.path));
  const first = t?.displayField && own.some((c) => c.path === t.displayField) ? t.displayField : own[0]?.path;
  const columns = [...new Set([first, ...own.map((c) => c.path)].filter((x) => typeof x === "string"))].slice(0, 4);
  return { columns: /** @type {string[]} */ (columns), sort: [], group: null, rows: GRID_PAGE };
}

/**
 * An in-place grid widget's settings as the editor's choices.
 * @param {Record<string, unknown>} body
 * @returns {GridChoices}
 */
export function gridChoicesOf(body) {
  const columns = Array.isArray(body.columns) ? body.columns.filter((c) => typeof c === "string").slice(0, MAX_GRID_COLUMNS) : [];
  const keys = (/** @type {unknown} */ v) =>
    Array.isArray(v) ? v.filter((k) => k && typeof k.field === "string").map((k) => /** @type {GridKey} */ ({ field: k.field, dir: k.dir === "desc" ? "desc" : "asc" })) : [];
  const limit = Number(body.limit);
  return { columns, sort: keys(body.sort).slice(0, MAX_GRID_SORT), group: keys(body.groupBy)[0] ?? null, rows: Number.isInteger(limit) && limit >= 1 && limit <= MAX_GRID_PAGE ? limit : GRID_PAGE };
}

/**
 * The stored body of an in-place grid from the editor's choices: keys that name a column no longer shown are dropped
 * from the group (a group is a column) but kept in the sort (a grid may sort by a field it does not show).
 * @param {string} type
 * @param {GridChoices} c
 * @param {unknown} filter
 * @returns {Record<string, unknown>}
 */
export function gridBodyOf(type, c, filter) {
  const columns = [...new Set(c.columns)].slice(0, MAX_GRID_COLUMNS);
  const group = c.group && columns.includes(c.group.field) ? c.group : null;
  const sort = c.sort.filter((k, i, all) => all.findIndex((x) => x.field === k.field) === i && k.field !== group?.field).slice(0, MAX_GRID_SORT);
  const rows = Math.min(MAX_GRID_PAGE, Math.max(1, Math.round(c.rows) || GRID_PAGE));
  return {
    type,
    columns,
    ...(filter !== null && filter !== undefined ? { filter } : {}),
    ...(sort.length ? { sort: sort.map((k) => ({ field: k.field, dir: k.dir })) } : {}),
    ...(group ? { groupBy: [{ field: group.field, dir: group.dir }] } : {}),
    ...(rows !== GRID_PAGE ? { limit: rows } : {}),
  };
}

/**
 * A saved view's definition as in-place choices (turning a view's widget into one set up here): its columns in the
 * page's order (own fields and paths the reader can read, at most 12), its filter, sort and first group level when
 * they are sortable columns, and the widget's rows.
 * @param {Schema} schema
 * @param {string} type
 * @param {Record<string, any>} d the view's definition as the reader gets it
 * @param {number} rows
 * @returns {{ choices: GridChoices, filter: unknown }}
 */
export function choicesFromView(schema, type, d, rows) {
  const fields = Array.isArray(d.fields) ? d.fields.filter((/** @type {unknown} */ f) => typeof f === "string") : [];
  const paths = Array.isArray(d.columns) ? d.columns.map((/** @type {any} */ c) => c?.path).filter((/** @type {unknown} */ p) => typeof p === "string") : [];
  const layout = Array.isArray(d.layout?.columns)
    ? d.layout.columns
        .filter((/** @type {any} */ c) => typeof c === "string" || c?.visible !== false)
        .map((/** @type {any} */ c) => (typeof c === "string" ? c : c?.key))
        .filter((/** @type {unknown} */ k) => typeof k === "string")
    : [];
  const known = new Set([...fields, ...paths]);
  const ordered = [...new Set([...layout.filter((/** @type {string} */ k) => known.has(k)), ...fields, ...paths])];
  const readable = ordered.filter((p) => {
    const r = resolvePath(schema, type, p);
    return r !== null && !NOT_COLUMNS.has(r.field.type);
  });
  const fallback = newGridChoices(schema, type);
  const columns = readable.length ? readable.slice(0, MAX_GRID_COLUMNS) : fallback.columns;
  const sortable = (/** @type {string} */ p) => {
    const r = resolvePath(schema, type, p);
    return r !== null && SORTABLE_TYPES.has(r.field.type) && !r.field.computed;
  };
  const keyList = (/** @type {unknown} */ v) =>
    (Array.isArray(v) ? v : typeof v === "string" ? [{ field: v }] : [])
      .filter((/** @type {any} */ k) => k && typeof k.field === "string" && sortable(k.field))
      .map((/** @type {any} */ k) => /** @type {GridKey} */ ({ field: k.field, dir: k.dir === "desc" ? "desc" : "asc" }));
  const group = keyList(d.groupBy).find((k) => columns.includes(k.field)) ?? null;
  const sort = keyList(d.sort).filter((k) => k.field !== group?.field).slice(0, MAX_GRID_SORT);
  return { choices: { columns, sort, group, rows: Math.min(MAX_GRID_PAGE, Math.max(1, rows)) }, filter: d.filter ?? null };
}

/** The keys the server sorts an in-place grid by, group first (the shared rule), for tests and the card. */
export { gridSort };
