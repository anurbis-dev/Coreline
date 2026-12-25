// The project overview as data (ADR-0062): widgets that each name an existing read and a display, studio-wide with
// per-project overrides; and the reads `POST /api/read-many` may run in one request.

import {
  ACTIVITY_SHOW,
  embedTemplateProblem,
  embedTokens,
  isFieldToken,
  MAX_ACTIVITY_LIMIT,
  MAX_ACTIVITY_TYPES,
  MAX_EMBED_URL,
  MAX_GRID_COLUMNS,
  MAX_GRID_PAGE,
  MAX_GRID_SORT,
  resolveContext,
  usesContext,
  validateFilter,
  type ResolvedCondition,
} from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { SORTABLE } from "../data/query.ts";

/** Reads a widget, or a read-many request, may name, and the route each one runs through. */
export const READS = ["query", "count", "aggregate", "group-counts", "columns", "activity", "members", "view", "workload"] as const;
export type ReadKind = (typeof READS)[number];
/** What a widget may read: a read of `read-many`, or nothing (`none`, a note: ADR-0074), which is never sent. */
export type WidgetRead = ReadKind | "none";

export const MAX_WIDGETS = 20;
/** Fields a record's fields widget shows at most (ADR-0103 slice 4). */
export const MAX_RECORD_FIELDS = 30;
/** Chart displays (ADR-0063, ADR-0074): an aggregate read drawn as a chart, checked by shape when saved. */
export const CHART_DISPLAYS = ["bar", "pie", "line", "kpi", "pivot", "burnup", "burndown"] as const;
const CHART_OPS = ["count", "sum", "avg", "min", "max"];
const LINE_BUCKETS = ["day", "week", "month", "year"];
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_BODY = 8192;

export interface Widget {
  key: string;
  display: string;
  read: WidgetRead;
  body: Record<string, unknown>;
  /** An administrator's title, shown as is. */
  title?: string;
  /** A title from the client's string table (i18n), for built-in widgets such as the starter's. */
  titleKey?: string;
  /** What a click opens in the grid. */
  type?: string;
  filter?: unknown;
  /** Place on a dashboard's 12-column grid (ADR-0074); without it the client places the widget. */
  grid?: GridPlace;
  /** How the answer is drawn (ADR-0074): display-only, never what is read. */
  options?: Record<string, unknown>;
  /** The widget this one follows and the link path to its type (ADR-0103); dashboards only. */
  follow?: Follow;
}

export interface Follow {
  source: string;
  path: string;
}

/** A follow's link path: dot-separated link fields, each optionally `field:type`, or "" for the same type. */
const FOLLOW_PATH = /^(?:[a-z][a-z0-9_]{0,39}(?::[a-z][a-z0-9_]{0,39})?(?:\.[a-z][a-z0-9_]{0,39}(?::[a-z][a-z0-9_]{0,39})?){0,3})?$/;

/** A follow's shape (ADR-0103): a widget key and a link path; what it names is checked against the dashboard. */
export function isFollow(v: unknown): v is Follow {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const f = v as Record<string, unknown>;
  return Object.keys(f).every((k) => k === "source" || k === "path") && typeof f.source === "string" && KEY.test(f.source) && typeof f.path === "string" && FOLLOW_PATH.test(f.path);
}

export interface GridPlace {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The dashboard grid (ADR-0074): 12 columns, rows numbered from 0. */
export const GRID = { columns: 12, maxY: 999, maxH: 12 } as const;

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** A widget's grid place: integers inside the 12 columns. */
export function isGridPlace(v: unknown): v is GridPlace {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const g = v as Record<string, unknown>;
  if (Object.keys(g).some((k) => !["x", "y", "w", "h"].includes(k))) return false;
  return isInt(g.x, 0, GRID.columns - 1) && isInt(g.w, 1, GRID.columns) && (g.x as number) + (g.w as number) <= GRID.columns && isInt(g.y, 0, GRID.maxY) && isInt(g.h, 1, GRID.maxH);
}

const COLOR = /^#[0-9a-fA-F]{6}$/;
const SORTS = ["value_desc", "value_asc", "label", "order"];
const COMPARES = ["previous"];
/** Option keys and their checks (ADR-0074). Options only change how an answer is drawn. */
const OPTION_CHECKS: Record<string, (v: unknown) => boolean> = {
  stacked: (v) => typeof v === "boolean",
  percent: (v) => typeof v === "boolean",
  labels: (v) => typeof v === "boolean",
  legend: (v) => typeof v === "boolean",
  donut: (v) => typeof v === "boolean",
  cumulative: (v) => typeof v === "boolean",
  area: (v) => typeof v === "boolean",
  others: (v) => typeof v === "boolean",
  top: (v) => isInt(v, 1, 50),
  sort: (v) => typeof v === "string" && SORTS.includes(v),
  compare: (v) => typeof v === "string" && COMPARES.includes(v),
  text: (v) => typeof v === "string" && v.length <= 4000,
  // A web page widget's address template (ADR-0103 slice 4), checked whole with the widget (`isWidget`).
  url: (v) => typeof v === "string" && v.length <= MAX_EMBED_URL,
  // A record's fields widget's fields, in order (ADR-0103 slice 4): own field keys.
  fields: (v) => Array.isArray(v) && v.length >= 1 && v.length <= MAX_RECORD_FIELDS && v.every((k) => typeof k === "string" && KEY.test(k)) && new Set(v).size === v.length,
  colors: (v) =>
    v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length <= 50 && Object.entries(v).every(([k, c]) => k.length <= 200 && typeof c === "string" && COLOR.test(c)),
};

/** A widget's display options: known keys with values of their kind. */
export function isWidgetOptions(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  return Object.entries(v).every(([k, x]) => OPTION_CHECKS[k]?.(x) === true);
}

export interface OverviewSetting {
  widgets: Widget[];
  projects: Record<string, { widgets: Widget[] }>;
}

export const EMPTY_OVERVIEW: OverviewSetting = { widgets: [], projects: {} };

export function isWidget(v: unknown): v is Widget {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const allowed = new Set(["key", "display", "read", "body", "title", "titleKey", "type", "filter", "grid", "options", "follow"]);
  if (Object.keys(o).some((k) => !allowed.has(k))) return false;
  if (typeof o.key !== "string" || !KEY.test(o.key)) return false;
  if (typeof o.display !== "string" || !KEY.test(o.display)) return false;
  if (!(READS as readonly unknown[]).includes(o.read) && o.read !== "none") return false;
  if (o.body === null || typeof o.body !== "object" || Array.isArray(o.body) || JSON.stringify(o.body).length > MAX_BODY) return false;
  if (o.title !== undefined && (typeof o.title !== "string" || o.title.length > 80)) return false;
  if (o.titleKey !== undefined && (typeof o.titleKey !== "string" || !/^[a-z][a-zA-Z0-9_.]{0,79}$/.test(o.titleKey))) return false;
  if (o.type !== undefined && (typeof o.type !== "string" || !KEY.test(o.type))) return false;
  if (o.filter !== undefined && o.filter !== null && (typeof o.filter !== "object" || JSON.stringify(o.filter).length > MAX_BODY)) return false;
  if (o.grid !== undefined && !isGridPlace(o.grid)) return false;
  if (o.options !== undefined && !isWidgetOptions(o.options)) return false;
  if (o.follow !== undefined && (!isFollow(o.follow) || o.follow.source === o.key)) return false;
  // Displays tied to one read (ADR-0074): a saved view's grid, the workload heatmap, and a note that reads nothing.
  const body = o.body as Record<string, unknown>;
  // A grid names its type (what the page watches for new rows): a saved view's (the view itself is checked when read),
  // or its own, set up in place (ADR-0103 slice 2: `read: "query"`, the type also in the body).
  if (o.display === "grid" || o.read === "view") {
    if (o.display !== "grid" || typeof o.type !== "string") return false;
    if (o.read === "view") return isViewBody(body);
    return o.read === "query" && isGridBody(body) && body.type === o.type;
  }
  // Slice 4 of ADR-0103: a web page (reads nothing; its address in the options), an activity feed with a filter, and a
  // record's fields (one record by a query).
  if (o.display === "web") return o.read === "none" && Object.keys(body).length === 0 && o.type === undefined && o.filter === undefined && embedTemplateProblem((o.options as Obj | undefined)?.url) === null;
  if (o.display === "activity") return o.read === "activity" && isActivityBody(body);
  if (o.display === "fields") return o.read === "query" && typeof o.type === "string" && isFieldsBody(body) && body.type === o.type && Array.isArray((o.options as Obj | undefined)?.fields);
  if (o.display === "workload" || o.read === "workload") return o.display === "workload" && o.read === "workload" && isWorkloadBody(body);
  if (o.read === "none" || o.display === "note") return o.display === "note" && o.read === "none" && Object.keys(body).length === 0;
  return !(CHART_DISPLAYS as readonly string[]).includes(o.display) || isChart(o.display, o.read, o.body as Record<string, unknown>);
}

type Obj = Record<string, unknown>;

/**
 * An activity widget's stored body (ADR-0062, ADR-0103 slice 4): the overview's `{ project?, type?, id?, related?,
 * before?, limit? }`, and for a dashboard `types` (up to 20 type keys), `show` (kinds of events) and `of: "record"`
 * (the page's record). Types are checked per reader (`bodyOk`).
 */
export function isActivityBody(b: Obj): boolean {
  if (!only(b, ["project", "type", "id", "related", "before", "limit", "types", "show", "of"])) return false;
  if (b.types !== undefined && (!Array.isArray(b.types) || b.types.length > MAX_ACTIVITY_TYPES || !b.types.every((t) => typeof t === "string" && KEY.test(t)) || new Set(b.types).size !== b.types.length)) return false;
  if (b.show !== undefined && (typeof b.show !== "string" || !b.show.split(",").every((k) => (ACTIVITY_SHOW as readonly string[]).includes(k)))) return false;
  if (b.of !== undefined && b.of !== "record") return false;
  if (b.related !== undefined && typeof b.related !== "boolean") return false;
  return b.limit === undefined || isInt(b.limit, 1, MAX_ACTIVITY_LIMIT);
}

/** A record's fields widget's body (ADR-0103 slice 4): its type, the condition that finds the record, one row. */
function isFieldsBody(b: Obj): boolean {
  return only(b, ["type", "filter", "limit"]) && typeof b.type === "string" && KEY.test(b.type) && (b.filter === undefined || b.filter === null || isObj(b.filter)) && b.limit === 1;
}

/** A grid widget's body (ADR-0074): a saved view's id and how many rows (1–50). */
function isViewBody(b: Obj): boolean {
  return Object.keys(b).every((k) => k === "view" || k === "limit") && isInt(b.view, 1, Number.MAX_SAFE_INTEGER) && (b.limit === undefined || isInt(b.limit, 1, 50));
}

/** A field path as filters write it: link fields joined by dots, each optionally `field:type`. */
const FIELD_PATH = /^[a-z][a-z0-9_]{0,39}(?::[a-z][a-z0-9_]{0,39})?(?:\.[a-z][a-z0-9_]{0,39}(?::[a-z][a-z0-9_]{0,39})?){0,3}$/;

/** A grid widget's sort or group keys: `{ field, dir? }`, at most `max`. */
function isGridKeys(v: unknown, max: number): boolean {
  return Array.isArray(v) && v.length <= max && v.every((k) => isObj(k) && only(k, ["field", "dir"]) && typeof k.field === "string" && FIELD_PATH.test(k.field) && (k.dir === undefined || k.dir === "asc" || k.dir === "desc"));
}

/**
 * An in-place grid's stored body (ADR-0103 slice 2): its type, 1–12 distinct column paths, and optionally a filter, up
 * to three sort keys, one group level and a page size (1–50). What the paths name is checked per reader.
 */
export function isGridBody(b: Obj): boolean {
  if (!only(b, ["type", "columns", "filter", "sort", "groupBy", "limit"])) return false;
  if (typeof b.type !== "string" || !KEY.test(b.type)) return false;
  const cols = b.columns;
  if (!Array.isArray(cols) || cols.length < 1 || cols.length > MAX_GRID_COLUMNS || new Set(cols).size !== cols.length) return false;
  if (!cols.every((c) => typeof c === "string" && FIELD_PATH.test(c))) return false;
  if (b.filter !== undefined && b.filter !== null && !isObj(b.filter)) return false;
  if (b.sort !== undefined && !isGridKeys(b.sort, MAX_GRID_SORT)) return false;
  if (b.groupBy !== undefined && !isGridKeys(b.groupBy, 1)) return false;
  return b.limit === undefined || isInt(b.limit, 1, MAX_GRID_PAGE);
}

/**
 * Why an in-place grid's body does not fit this reader's schema, or null when it does (ADR-0103 slice 2): its type,
 * filter, columns (own fields or paths through single links), sort and group keys (sortable fields, ADR-0048) must all
 * be what they may see. The saver gets the reason (400); a reader's page leaves the widget out.
 */
export function gridProblem(schema: Schema, b: Obj): string | null {
  const type = b.type;
  if (typeof type !== "string" || !schema.types.has(type)) return `unknown entity type "${String(type)}"`;
  if (b.filter !== undefined && b.filter !== null) {
    const r = validateFilter(b.filter, schema.schema, type);
    if (!r.ok) return `filter: ${r.errors[0]?.message ?? "invalid"}`;
  }
  const resolve = (path: string, what: string): ResolvedCondition | string => {
    const r = validateFilter({ field: path, op: "is_null" }, schema.schema, type);
    if (!r.ok) return `${what} "${path}": ${r.errors[0]?.message ?? "unknown field"}`;
    const c = r.filter as ResolvedCondition;
    if (c.steps.some((s) => s.field.type === "multi_entity")) return `${what} "${path}" goes through a link to several records`;
    return c;
  };
  for (const col of b.columns as string[]) {
    const c = resolve(col, "column");
    if (typeof c === "string") return c;
  }
  for (const [what, keys] of [["sort", b.sort], ["group", b.groupBy]] as const) {
    for (const k of (keys ?? []) as Array<{ field: string }>) {
      const c = resolve(k.field, what);
      if (typeof c === "string") return c;
      if (!SORTABLE.has(c.field.type)) return `${what} "${k.field}": cannot sort by a ${c.field.type} field`;
    }
  }
  return null;
}

/**
 * A workload heatmap's stored body (ADR-0074): how many weeks (1–26), from which week relative to the reader's
 * current one (`start`, -26–26, default 0), and optionally one group of people. The client turns it into the grid's
 * read (`from`, `weeks`, `group`) when it reads; the workload route checks that read and its permissions.
 */
export function isWorkloadBody(b: Obj): boolean {
  return (
    Object.keys(b).every((k) => ["weeks", "start", "group"].includes(k)) &&
    isInt(b.weeks, 1, 26) &&
    (b.start === undefined || isInt(b.start, -26, 26)) &&
    (b.group === undefined || isInt(b.group, 1, Number.MAX_SAFE_INTEGER))
  );
}

/** A grouping's field and bucket, or null when it is neither a field path nor `{ field, bucket? }`. */
function groupOf(g: unknown): { field: string; bucket?: unknown } | null {
  if (typeof g === "string") return { field: g };
  if (g === null || typeof g !== "object" || Array.isArray(g) || typeof (g as Obj).field !== "string") return null;
  return g as { field: string; bucket?: unknown };
}

const isDateBucket = (b: unknown) => typeof b === "string" && LINE_BUCKETS.includes(b);

/** The measure of a chart: a count, or a sum, average, minimum or maximum of one field. */
function isMeasure(a: unknown, ops: readonly string[] = CHART_OPS): boolean {
  if (a === null || typeof a !== "object" || Array.isArray(a)) return false;
  const m = a as Obj;
  if (!ops.includes(m.op as string)) return false;
  return m.op === "count" ? m.field === undefined : typeof m.field === "string";
}

/**
 * A chart's read (ADR-0063, ADR-0074): always `aggregate`; the groupings and measures each display draws.
 * - bar: one or two groupings (the second stacks or groups the bars), any bucket; one measure.
 * - pie: one grouping without a bucket, a count or sum (shares of an average, minimum or maximum mean nothing).
 * - line: a date bucket first, an optional second grouping without a bucket as series; one measure.
 * - kpi: no grouping, or one date bucket (this period against the previous one); one measure.
 * - pivot: two groupings (rows and columns), any bucket; one measure.
 * - burnup / burndown: one date bucket of a "done on" field; a count (the scope), and optionally a percent of done
 *   values (statuses, choices or a checkbox) that says which dated records are done.
 * Fields are checked per reader when the widget is read (`widgetVisible`), and by the aggregate itself.
 */
function isChart(display: string, read: unknown, b: Obj): boolean {
  if (read !== "aggregate" || !Array.isArray(b.aggregates)) return false;
  const groups = b.groupBy === undefined ? [] : Array.isArray(b.groupBy) ? b.groupBy.map(groupOf) : null;
  if (groups === null || groups.some((g) => g === null)) return false;
  const gs = groups as Array<{ field: string; bucket?: unknown }>;
  const bucketOk = (g: { bucket?: unknown }) => g.bucket === undefined || isDateBucket(g.bucket);
  const aggs = b.aggregates as unknown[];
  const one = aggs.length === 1 && isMeasure(aggs[0]);
  // The aggregate orders by count on one level only: a saved chart must be one that loads.
  if (b.order === "count" && gs.length > 1) return false;
  switch (display) {
    case "bar":
      return (gs.length === 1 || gs.length === 2) && gs.every(bucketOk) && one;
    case "pie":
      return gs.length === 1 && gs[0]!.bucket === undefined && aggs.length === 1 && isMeasure(aggs[0], ["count", "sum"]);
    case "line":
      return (gs.length === 1 || gs.length === 2) && isDateBucket(gs[0]!.bucket) && (gs.length === 1 || gs[1]!.bucket === undefined) && one;
    case "kpi":
      return (gs.length === 0 || (gs.length === 1 && isDateBucket(gs[0]!.bucket))) && one;
    case "pivot":
      return gs.length === 2 && gs.every(bucketOk) && one;
    case "burnup":
    case "burndown": {
      if (gs.length !== 1 || !isDateBucket(gs[0]!.bucket) || aggs.length < 1 || aggs.length > 2 || !isMeasure(aggs[0], ["count"])) return false;
      const done = aggs[1] as Obj | undefined;
      return done === undefined || (done !== null && typeof done === "object" && done.op === "percent" && typeof done.field === "string" && Array.isArray(done.values) && done.values.length > 0 && done.values.length <= 100);
    }
  }
  return false;
}

export function isWidgetList(v: unknown, max: number = MAX_WIDGETS): v is Widget[] {
  return Array.isArray(v) && v.length <= max && v.every(isWidget) && new Set(v.map((w) => (w as Widget).key)).size === v.length;
}

/** Shape only (setting check, ADR-0015); type keys and fields are checked per reader when the setting is read. */
export function isOverview(v: unknown): v is OverviewSetting {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "widgets" && k !== "projects")) return false;
  if (!isWidgetList(o.widgets)) return false;
  const p = o.projects;
  if (p === null || typeof p !== "object" || Array.isArray(p)) return false;
  // Linked widgets are a dashboard's (ADR-0103): the overview, written by many paths, takes no follow.
  const unlinked = (list: Widget[]) => list.every((w) => w.follow === undefined);
  return (
    unlinked(o.widgets) &&
    Object.entries(p).every(
      ([id, x]) =>
        /^[1-9]\d{0,15}$/.test(id) && x !== null && typeof x === "object" && Object.keys(x).length === 1 && isWidgetList((x as { widgets?: unknown }).widgets) && unlinked((x as { widgets: Widget[] }).widgets),
    )
  );
}

type Schema = Access["schema"];

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const only = (o: Obj, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k));

/** Whether a field path (through links, as in filters) is visible on a type to this reader. */
function pathOk(schema: Schema, type: string, path: unknown): boolean {
  return typeof path === "string" && validateFilter({ field: path, op: "is_null" }, schema.schema, type).ok;
}
function filterOk(schema: Schema, type: string, filter: unknown): boolean {
  return filter === undefined || filter === null || validateFilter(filter, schema.schema, type).ok;
}
function sortOk(schema: Schema, type: string, sort: unknown): boolean {
  return sort === undefined || (Array.isArray(sort) && sort.every((k) => isObj(k) && only(k, ["field", "dir"]) && pathOk(schema, type, k.field)));
}

/** A column spec (ADR-0020, ADR-0028, ADR-0058) names only what the reader may see; an unknown shape is not shown. */
function columnOk(schema: Schema, type: string, c: unknown): boolean {
  if (!isObj(c)) return false;
  const { key: _key, ...spec } = c;
  const [kind, ...more] = Object.keys(spec);
  if (!kind || more.length) return false;
  const v = spec[kind];
  if (kind === "thumbnail") return v === true;
  if (kind === "path" || kind === "rollup") return pathOk(schema, type, v);
  if (!isObj(v) || typeof v.type !== "string" || !schema.types.has(v.type)) return false;
  const child = v.type;
  if (kind === "summary")
    return (
      only(v, ["type", "via", "op", "field", "filter", "sort"]) &&
      pathOk(schema, child, v.via) &&
      (v.field === undefined || pathOk(schema, child, v.field)) &&
      filterOk(schema, child, v.filter) &&
      sortOk(schema, child, v.sort)
    );
  if (kind === "stepTasks")
    return (
      only(v, ["type", "via", "step", "fields", "steps", "filter", "limit"]) &&
      pathOk(schema, child, v.via) &&
      pathOk(schema, child, v.step) &&
      Array.isArray(v.fields) &&
      v.fields.every((f) => pathOk(schema, child, f)) &&
      filterOk(schema, child, v.filter)
    );
  return false;
}

/**
 * Whether a read's body names only types and fields this reader may see. Each read's body is walked by its known
 * shape; a key this code does not know makes the widget not shown, so nothing new can slip through (rule 3).
 */
function bodyOk(schema: Schema, read: WidgetRead, b: Obj, display?: string): boolean {
  if (read === "none") return Object.keys(b).length === 0;
  if (display === "grid" && read === "query") return isGridBody(b) && gridProblem(schema, b) === null;
  if (read === "members") return only(b, ["project"]);
  // The saved view itself is checked when its rows are read (404 when not visible, 403 when it does not fit).
  if (read === "workload") return isWorkloadBody(b);
  if (read === "view") return isViewBody(b);
  if (read === "activity")
    return (
      isActivityBody(b) &&
      (b.type === undefined || (typeof b.type === "string" && schema.types.has(b.type))) &&
      (b.types === undefined || (b.types as string[]).every((t) => schema.types.has(t))) &&
      (b.related === undefined || b.related === false || (b.related === true && b.type !== undefined && typeof b.id === "number"))
    );
  const type = b.type;
  if (typeof type !== "string" || !schema.types.has(type) || !filterOk(schema, type, b.filter)) return false;
  const cols = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((c) => columnOk(schema, type, c)));
  switch (read) {
    case "count":
      return only(b, ["type", "filter", "timeZone"]);
    case "query":
      return only(b, ["type", "filter", "sort", "limit", "cursor", "includeDeleted", "timeZone", "columns"]) && sortOk(schema, type, b.sort) && cols(b.columns);
    case "columns":
      return only(b, ["type", "ids", "columns", "timeZone"]) && cols(b.columns);
    case "group-counts":
      return (
        only(b, ["type", "field", "bucket", "filter", "timeZone", "sections"]) &&
        (b.field === undefined || pathOk(schema, type, b.field)) &&
        (b.sections === undefined ||
          (Array.isArray(b.sections) &&
            b.sections.every((x) => isObj(x) && only(x, ["key", "field", "bucket", "selection", "order", "limit"]) && pathOk(schema, type, x.field) && filterOk(schema, type, x.selection))))
      );
    case "aggregate":
      return (
        only(b, ["type", "filter", "timeZone", "groupBy", "aggregates", "limit", "order"]) &&
        (b.groupBy === undefined || (Array.isArray(b.groupBy) && b.groupBy.every((g) => (typeof g === "string" ? pathOk(schema, type, g) : isObj(g) && pathOk(schema, type, g.field))))) &&
        Array.isArray(b.aggregates) &&
        b.aggregates.every((a) => isObj(a) && (a.field === undefined || pathOk(schema, type, a.field)))
      );
  }
  return false;
}

/**
 * The widget as its reads are checked: the record placeholder (ADR-0103) replaced by a stand-in record of the
 * dashboard's context type (id 0, so the value is still checked against the link's targets). Null when the widget uses
 * the placeholder on a dashboard without a context.
 */
export function withStandIn(w: Widget, contextType: string | null): Widget | null {
  if (!usesContext(w)) return w;
  if (!contextType) return null;
  const record = { type: contextType, id: 0 };
  return {
    ...w,
    ...(w.filter !== undefined && w.filter !== null ? { filter: resolveContext(w.filter, record) } : {}),
    ...(w.body.filter !== undefined ? { body: { ...w.body, filter: resolveContext(w.body.filter, record) } } : {}),
  };
}

/**
 * Whether this reader may see everything a widget names: its types, filters and field paths. `contextType`: the
 * dashboard's record type (ADR-0103), which the record placeholder stands for.
 */
export function widgetVisible(access: Access, widget: Widget, contextType: string | null = null): boolean {
  const schema = access.schema;
  // A web page's `{record.<field>}` tokens name fields of the page's record type (selection tokens: `readerDefinition`).
  if (widget.display === "web") {
    const url = widget.options?.url;
    if (typeof url !== "string") return false;
    for (const t of embedTokens(url)) if (t.scope === "record" && isFieldToken(t) && (!contextType || !schema.types.get(contextType)?.fields.has(t.key))) return false;
  }
  if (contextType !== null && !schema.types.has(contextType)) return false;
  const w = withStandIn(widget, contextType);
  if (!w) return false;
  if (w.type !== undefined && (!schema.types.has(w.type) || !filterOk(schema, w.type, w.filter))) return false;
  if (w.type === undefined && w.filter !== undefined && w.filter !== null) return false;
  return bodyOk(schema, w.read, w.body, w.display);
}

/**
 * A visible widget as this reader gets it: a record's fields widget lists only the fields they may see (ADR-0103
 * slice 4), so a field's key never reaches a reader it is hidden from.
 */
export function readerWidget(access: Access, w: Widget): Widget {
  if (w.display !== "fields" || !Array.isArray(w.options?.fields) || typeof w.type !== "string") return w;
  const fields = access.schema.types.get(w.type)?.fields;
  const shown = (w.options.fields as string[]).filter((k) => fields?.has(k));
  return { ...w, options: { ...w.options, fields: shown } };
}

/**
 * The overview as this reader sees it (rule 3): widgets naming a type or field they may not see are left out, and
 * so are the overrides of projects they may not see (`visibleProjects`: their ids).
 */
export function overviewFor(setting: OverviewSetting, access: Access, visibleProjects: ReadonlySet<number>): OverviewSetting {
  const keep = (list: Widget[]) => list.filter((w) => widgetVisible(access, w)).map((w) => readerWidget(access, w));
  return {
    widgets: keep(setting.widgets),
    projects: Object.fromEntries(Object.entries(setting.projects).filter(([id]) => visibleProjects.has(Number(id))).map(([id, p]) => [id, { widgets: keep(p.widgets) }])),
  };
}

/**
 * A read in a project's context (ADR-0062), as `read-many` applies `project` and `timeZone`: activity and members get
 * the project; a read on a project-scoped type gets `project is <id>` and-ed into its filter; reads that count dates
 * get the time zone unless they name one.
 */
export function inContext(schema: Schema, read: ReadKind, body: Obj, ctx: { project?: number; timeZone?: string }): Obj {
  const out: Obj = { ...body };
  if (ctx.project !== undefined) {
    if (read === "activity" || read === "members" || read === "view" || read === "workload") out.project ??= ctx.project;
    else if (read !== "columns" && typeof out.type === "string" && schema.types.get(out.type)?.projectScoped) {
      const own = { field: "project", op: "is", value: { type: "project", id: ctx.project } };
      out.filter = out.filter ? { and: [out.filter, own] } : own;
    }
  }
  if (ctx.timeZone && read !== "activity" && read !== "members") out.timeZone ??= ctx.timeZone;
  return out;
}

/** The HTTP request that runs a read through its own route. */
export function readRequest(read: ReadKind, body: Record<string, unknown>): { method: "GET" | "POST"; url: string; payload?: Record<string, unknown> } {
  if (read === "activity") {
    const q = new URLSearchParams();
    for (const k of ["project", "type", "id", "related", "before", "limit", "types", "show"]) if (body[k] !== undefined && body[k] !== null) q.set(k, String(body[k]));
    // An overview feed shows what the feed rules show (ADR-0079).
    q.set("feed", "true");
    return { method: "GET", url: `/api/activity?${q}` };
  }
  if (read === "members") return { method: "GET", url: `/api/projects/${encodeURIComponent(String(body.project ?? ""))}/members` };
  return { method: "POST", url: `/api/${read}`, payload: body };
}
