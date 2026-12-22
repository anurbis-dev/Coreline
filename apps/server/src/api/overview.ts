// The project overview as data (ADR-0062): widgets that each name an existing read and a display, studio-wide with
// per-project overrides; and the reads `POST /api/read-many` may run in one request.

import { validateFilter } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";

/** Reads a widget, or a read-many request, may name, and the route each one runs through. */
export const READS = ["query", "count", "aggregate", "group-counts", "columns", "activity", "members"] as const;
export type ReadKind = (typeof READS)[number];

export const MAX_WIDGETS = 20;
/** Chart displays (ADR-0063): an aggregate with one grouping and one measure. */
export const CHART_DISPLAYS = ["bar", "pie", "line"] as const;
const CHART_OPS = ["count", "sum", "avg"];
const LINE_BUCKETS = ["day", "week", "month", "year"];
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_BODY = 8192;

export interface Widget {
  key: string;
  display: string;
  read: ReadKind;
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
}

export interface GridPlace {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The dashboard grid (ADR-0074): 12 columns, rows numbered from 0. */
export const GRID = { columns: 12, maxY: 199, maxH: 12 } as const;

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
  const allowed = new Set(["key", "display", "read", "body", "title", "titleKey", "type", "filter", "grid", "options"]);
  if (Object.keys(o).some((k) => !allowed.has(k))) return false;
  if (typeof o.key !== "string" || !KEY.test(o.key)) return false;
  if (typeof o.display !== "string" || !KEY.test(o.display)) return false;
  if (!(READS as readonly unknown[]).includes(o.read)) return false;
  if (o.body === null || typeof o.body !== "object" || Array.isArray(o.body) || JSON.stringify(o.body).length > MAX_BODY) return false;
  if (o.title !== undefined && (typeof o.title !== "string" || o.title.length > 80)) return false;
  if (o.titleKey !== undefined && (typeof o.titleKey !== "string" || !/^[a-z][a-zA-Z0-9_.]{0,79}$/.test(o.titleKey))) return false;
  if (o.type !== undefined && (typeof o.type !== "string" || !KEY.test(o.type))) return false;
  if (o.filter !== undefined && o.filter !== null && (typeof o.filter !== "object" || JSON.stringify(o.filter).length > MAX_BODY)) return false;
  if (o.grid !== undefined && !isGridPlace(o.grid)) return false;
  if (o.options !== undefined && !isWidgetOptions(o.options)) return false;
  return !(CHART_DISPLAYS as readonly string[]).includes(o.display) || isChart(o.display, o.read, o.body as Record<string, unknown>);
}

/**
 * A chart's read (ADR-0063): `aggregate` grouped by one field, measured by one count, sum or average (a pie by a
 * count or sum: shares of an average mean nothing). A line groups by a date bucket, bars and pies by a value. Fields
 * are checked per reader when the setting is read, and by the aggregate itself.
 */
function isChart(display: string, read: unknown, b: Record<string, unknown>): boolean {
  if (read !== "aggregate" || !Array.isArray(b.groupBy) || b.groupBy.length !== 1) return false;
  const g = b.groupBy[0] as unknown;
  const bucket = g !== null && typeof g === "object" ? (g as { bucket?: unknown }).bucket : undefined;
  if (typeof g !== "string" && (g === null || typeof g !== "object" || typeof (g as { field?: unknown }).field !== "string")) return false;
  if (display === "line" ? typeof bucket !== "string" || !LINE_BUCKETS.includes(bucket) : bucket !== undefined) return false;
  if (!Array.isArray(b.aggregates) || b.aggregates.length !== 1) return false;
  const a = b.aggregates[0] as { op?: unknown; field?: unknown } | null;
  if (a === null || typeof a !== "object" || !CHART_OPS.includes(a.op as string) || (display === "pie" && a.op === "avg")) return false;
  return a.op === "count" ? a.field === undefined : typeof a.field === "string";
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
  return Object.entries(p).every(
    ([id, x]) => /^[1-9]\d{0,15}$/.test(id) && x !== null && typeof x === "object" && Object.keys(x).length === 1 && isWidgetList((x as { widgets?: unknown }).widgets),
  );
}

type Schema = Access["schema"];
type Obj = Record<string, unknown>;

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
function bodyOk(schema: Schema, read: ReadKind, b: Obj): boolean {
  if (read === "members") return only(b, ["project"]);
  if (read === "activity")
    return (
      only(b, ["project", "type", "id", "related", "before", "limit"]) &&
      (b.type === undefined || (typeof b.type === "string" && schema.types.has(b.type))) &&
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

/** Whether this reader may see everything a widget names: its types, filters and field paths. */
export function widgetVisible(access: Access, w: Widget): boolean {
  const schema = access.schema;
  if (w.type !== undefined && (!schema.types.has(w.type) || !filterOk(schema, w.type, w.filter))) return false;
  if (w.type === undefined && w.filter !== undefined && w.filter !== null) return false;
  return bodyOk(schema, w.read, w.body);
}

/**
 * The overview as this reader sees it (rule 3): widgets naming a type or field they may not see are left out, and
 * so are the overrides of projects they may not see (`visibleProjects`: their ids).
 */
export function overviewFor(setting: OverviewSetting, access: Access, visibleProjects: ReadonlySet<number>): OverviewSetting {
  const keep = (list: Widget[]) => list.filter((w) => widgetVisible(access, w));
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
    if (read === "activity" || read === "members") out.project ??= ctx.project;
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
    for (const k of ["project", "type", "id", "related", "before", "limit"]) if (body[k] !== undefined && body[k] !== null) q.set(k, String(body[k]));
    return { method: "GET", url: `/api/activity?${q}` };
  }
  if (read === "members") return { method: "GET", url: `/api/projects/${encodeURIComponent(String(body.project ?? ""))}/members` };
  return { method: "POST", url: `/api/${read}`, payload: body };
}
