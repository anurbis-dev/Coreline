// Dashboard widgets (ADR-0074), the part every client shares: the body a widget's read sends.

import { embedUsesRecord } from "./embed.ts";

/** The few widget keys the read depends on. */
export interface WidgetRead {
  display: string;
  body: Record<string, unknown>;
}

/**
 * The body a widget's read sends. A KPI over a date bucket reads only this period and the previous one (relative
 * dates, resolved on the server in the read's zone), so its two groups are never cut off by the group limit. The web
 * client and the CLI both send this, so they show the same numbers.
 */
export function widgetReadBody(w: WidgetRead, today: string = localDate()): Record<string, unknown> {
  if (w.display === "workload") return workloadReadBody(w.body, today);
  if (isGridBody(w.display, w.body)) return gridReadBody(w.body);
  if (w.display !== "kpi" || !Array.isArray(w.body.groupBy) || w.body.groupBy.length !== 1) return w.body;
  const g = w.body.groupBy[0] as unknown;
  if (g === null || typeof g !== "object") return w.body;
  const { field, bucket } = g as { field?: unknown; bucket?: unknown };
  if (typeof field !== "string" || typeof bucket !== "string") return w.body;
  const periods = { or: [0, -1].map((offset) => ({ field, op: "in_calendar", value: { unit: bucket, ...(offset ? { offset } : {}) } })) };
  return { ...w.body, filter: w.body.filter ? { and: [w.body.filter, periods] } : periods };
}

/** Today on this machine, as YYYY-MM-DD (the viewer's zone in a browser). */
function localDate(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(now.getFullYear()).padStart(4, "0")}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * A workload heatmap's read (ADR-0074): the stored `{ weeks, start?, group? }` as the grid's body. `from` is the day
 * `start` weeks from today; the server takes that day's Monday as the first week.
 */
export function workloadReadBody(body: Record<string, unknown>, today: string): Record<string, unknown> {
  const start = typeof body.start === "number" && Number.isInteger(body.start) ? body.start : 0;
  const day = new Date(`${today}T00:00:00Z`);
  const from = new Date(day.getTime() + start * 7 * 86_400_000).toISOString().slice(0, 10);
  return { from, weeks: body.weeks, ...(body.group !== undefined ? { group: body.group } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// The grid widget set up in place (ADR-0103, slice 2): `display: "grid"`, `read: "query"`, with its own type, columns,
// filter, sort and one grouping level in the body. The stored body is turned into `POST /api/query`'s body here.

/** Columns a grid widget shows at most, its page size unless set and at most, and the rows a card holds at most. */
export const MAX_GRID_COLUMNS = 12;
export const GRID_PAGE = 25;
export const MAX_GRID_PAGE = 50;
export const MAX_GRID_HELD = 500;
/** Sort keys of a grid widget at most, besides its group key. */
export const MAX_GRID_SORT = 3;

/** A sort or group key of a grid widget. */
export interface GridKey {
  field: string;
  dir?: "asc" | "desc";
}

/** Whether a widget is a grid set up in place (not a saved view's). */
export function isInPlaceGrid(w: { display: string; read: string }): boolean {
  return w.display === "grid" && w.read === "query";
}

/** Whether a widget's body is an in-place grid's stored body (its columns as paths), not yet a query's body. */
function isGridBody(display: string, body: Record<string, unknown>): boolean {
  return display === "grid" && Array.isArray(body.columns) && body.columns.every((c) => typeof c === "string") && body.view === undefined;
}

/** Whether a grid column is a path through links (an own field has no dot). */
export function isPathColumn(column: string): boolean {
  return column.includes(".");
}

/** The keys an in-place grid sorts by: its group key first, then its own keys (a field sorted twice keeps the first). */
export function gridSort(body: Record<string, unknown>): GridKey[] {
  const keys = (v: unknown): GridKey[] =>
    Array.isArray(v) ? v.filter((k): k is GridKey => isNode(k) && typeof k.field === "string").map((k) => ({ field: k.field, dir: k.dir === "desc" ? "desc" : "asc" })) : [];
  const out: GridKey[] = [];
  for (const k of [...keys(body.groupBy).slice(0, 1), ...keys(body.sort)]) if (!out.some((x) => x.field === k.field)) out.push(k);
  return out;
}

/**
 * An in-place grid's read: `POST /api/query`'s body from the stored one. Path columns become column specs (ADR-0020);
 * own fields come with the record. `more` overrides the page: a cursor for the next one, a limit for a refresh that
 * keeps the rows a card holds.
 */
export function gridReadBody(body: Record<string, unknown>, more: { cursor?: string | null; limit?: number } = {}): Record<string, unknown> {
  const columns = (Array.isArray(body.columns) ? body.columns : []).filter((c): c is string => typeof c === "string" && isPathColumn(c));
  const sort = gridSort(body);
  const page = typeof body.limit === "number" && Number.isInteger(body.limit) ? Math.min(MAX_GRID_PAGE, Math.max(1, body.limit)) : GRID_PAGE;
  const limit = more.limit !== undefined ? Math.min(MAX_GRID_HELD, Math.max(1, Math.round(more.limit))) : page;
  return {
    type: body.type,
    ...(body.filter !== undefined && body.filter !== null ? { filter: body.filter } : {}),
    ...(sort.length ? { sort } : {}),
    limit,
    ...(more.cursor ? { cursor: more.cursor } : {}),
    ...(typeof body.timeZone === "string" ? { timeZone: body.timeZone } : {}),
    ...(columns.length ? { columns: columns.map((path) => ({ key: path, path })) } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Linked widgets and the record context (ADR-0103): a follower's read narrowed to its source's selection, and the
// `{ "context": "record" }` placeholder resolved to the page's record. Pure; the web client and the CLI both call it,
// and every read still runs through its own route as the reader (rule 3).

/** A record, as a link value. */
export interface RecordRef {
  type: string;
  id: number;
}

/** What the composition needs of a field: its kind and, for links, the types it points at. */
export interface FieldInfo {
  key: string;
  type: string;
  targets?: readonly string[] | undefined;
  computed?: boolean | undefined;
}

/** A field of a type, or undefined when the reader has no such field. */
export type FieldLookup = (type: string, key: string) => FieldInfo | undefined;

/** A lookup over a list of types, as `/api/schema` describes them. */
export function typesLookup(types: ReadonlyArray<{ key: string; fields: ReadonlyArray<FieldInfo> }>): FieldLookup {
  const byType = new Map(types.map((t) => [t.key, new Map(t.fields.map((f) => [f.key, f]))]));
  return (type, key) => byType.get(type)?.get(key);
}

/** The keys of a widget the composition reads. */
export interface LinkWidget {
  key: string;
  display: string;
  read: string;
  body: Record<string, unknown>;
  type?: string;
  filter?: unknown;
  follow?: { source: string; path: string };
  options?: Record<string, unknown>;
}

/** The placeholder a filter value may hold: the page's record (ADR-0103). */
export const RECORD_CONTEXT = { context: "record" } as const;

/** Whether a value is the record placeholder. */
export function isContextValue(v: unknown): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v) && (v as { context?: unknown }).context === "record" && Object.keys(v).length === 1;
}

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => v !== null && typeof v === "object" && !Array.isArray(v);

/** Rebuilds a filter tree, calling `cond` on every condition (and / or / not and related `where` are walked). */
function mapConditions(f: unknown, cond: (c: Node) => unknown): unknown {
  if (!isNode(f)) return f;
  if (Array.isArray(f.and)) return { ...f, and: f.and.map((x) => mapConditions(x, cond)) };
  if (Array.isArray(f.or)) return { ...f, or: f.or.map((x) => mapConditions(x, cond)) };
  if ("not" in f) return { ...f, not: mapConditions(f.not, cond) };
  if ("related" in f) return "where" in f ? { ...f, where: mapConditions(f.where, cond) } : f;
  if (typeof f.field === "string") return cond(f);
  return f;
}

/** Whether a filter holds the record placeholder anywhere. */
export function hasContext(f: unknown): boolean {
  let found = false;
  mapConditions(f, (c) => {
    if (isContextValue(c.value) || (Array.isArray(c.value) && c.value.some(isContextValue))) found = true;
    return c;
  });
  return found;
}

/**
 * The filter with every record placeholder replaced by the record: its id on the built-in `id` field (the path's last
 * step), `{ type, id }` on a link field.
 */
export function resolveContext(f: unknown, record: RecordRef): unknown {
  return mapConditions(f, (c) => {
    const onId = String(c.field).split(".").pop() === "id";
    const put = (v: unknown) => (isContextValue(v) ? (onId ? record.id : { type: record.type, id: record.id }) : v);
    return { ...c, value: Array.isArray(c.value) ? c.value.map(put) : put(c.value) };
  });
}

/** A filter with every field path prefixed by a link path: the same condition, read from the records linking there. */
export function prefixFilter(f: unknown, path: string): unknown {
  if (!path) return f;
  return mapConditions(f, (c) => ({ ...c, field: `${path}.${String(c.field)}` }));
}

/** Where a link path from a type leads, or why it does not. */
export type PathEnd = { ok: true; to: string; multi: boolean } | { ok: false; error: string };

/**
 * Walks a link path (`entity:shot`, `entity.sequence`) from a type: every step a link field the lookup knows, a link to
 * several types named with `field:type`, only the last step a multi-link. `""` stays on the type.
 */
export function walkLinkPath(fieldOf: FieldLookup, from: string, path: string): PathEnd {
  if (path === "") return { ok: true, to: from, multi: false };
  const steps = path.split(".");
  let at = from;
  for (const [i, step] of steps.entries()) {
    const [key = "", hint] = step.split(":");
    const f = fieldOf(at, key);
    if (!f) return { ok: false, error: `unknown field "${key}" on "${at}"` };
    if (f.type !== "entity" && f.type !== "multi_entity") return { ok: false, error: `"${key}" on "${at}" is not a link` };
    if (f.computed) return { ok: false, error: `"${key}" on "${at}" is a computed link` };
    const last = i === steps.length - 1;
    if (f.type === "multi_entity" && !last) return { ok: false, error: `"${key}" links to several records, so the path cannot continue past it` };
    const targets = f.targets ?? [];
    const to = hint ?? (targets.length === 1 ? targets[0] : undefined);
    if (to === undefined) return { ok: false, error: `"${key}" links to several types; write "${key}:<type>"` };
    if (!targets.includes(to)) return { ok: false, error: `"${key}" cannot link to "${to}"` };
    at = to;
    if (last) return { ok: true, to, multi: f.type === "multi_entity" };
  }
  return { ok: false, error: "empty path step" };
}

/**
 * Displays a widget may be a source with (ADR-0103): a grid (rows, a saved view's or set up in place), a strip of media
 * (a tile is a record, slice 4) and one-grouping bars and pies.
 */
export const SOURCE_DISPLAYS = ["grid", "strip", "bar", "pie"] as const;
/** Sources whose selection is one record (its id): a grid's row, a strip's tile. */
export const ROW_SOURCE_DISPLAYS = ["grid", "strip"] as const;
/**
 * Widgets about one record (ADR-0103 slice 4): a web page, an activity feed and a record's fields. They follow a row
 * source's selected record itself (path `""`; a record's fields: of the source's type), never a chart's segment.
 */
export const RECORD_FOLLOWERS = ["web", "activity", "fields"] as const;
/** Reads a follower may narrow: those with a filter in their body, and a saved view's grid. */
export const FOLLOW_READS = ["aggregate", "query", "count", "group-counts", "view"] as const;

/** The grouping a chart source's segments are values of, or null when the widget cannot be a source. */
export function sourceGrouping(w: LinkWidget): { field: string; bucket?: string } | null {
  if (w.display !== "bar" && w.display !== "pie") return null;
  const g = w.body.groupBy;
  if (!Array.isArray(g) || g.length !== 1) return null;
  const one = g[0] as unknown;
  if (typeof one === "string") return { field: one };
  if (isNode(one) && typeof one.field === "string") return { field: one.field, ...(typeof one.bucket === "string" ? { bucket: one.bucket } : {}) };
  return null;
}

/** Whether a widget is a source of records: a grid of rows (a saved view's or in place), or a strip of media read by a query. */
export function isRowSource(w: LinkWidget): boolean {
  if (typeof w.type !== "string") return false;
  if (w.display === "grid") return w.read === "view" || w.read === "query";
  return w.display === "strip" && w.read === "query";
}

/** Whether a widget follows a selected record rather than narrowing by a condition (a web page, an activity feed, a record's fields). */
export function followsRecord(w: { display: string }): boolean {
  return (RECORD_FOLLOWERS as readonly string[]).includes(w.display);
}

/** Whether a widget can be a source: a row source, or a one-grouping bar or pie of a type. */
export function isSource(w: LinkWidget): boolean {
  if (typeof w.type !== "string") return false;
  return isRowSource(w) || sourceGrouping(w) !== null;
}

/**
 * The record a record follower (`followsRecord`) shows from its source's selection: undefined when it follows nothing,
 * null while the source has no selected record (or is gone, or is not a row source).
 */
export function selectedRecord(w: LinkWidget, widgets: readonly LinkWidget[], selection: Readonly<Record<string, unknown>>): RecordRef | null | undefined {
  if (!w.follow) return undefined;
  const source = widgets.find((x) => x.key === w.follow!.source && x.key !== w.key);
  if (!source || !isRowSource(source) || w.follow.path !== "") return null;
  const value = selection[source.key];
  return Number.isSafeInteger(value) && (value as number) > 0 ? { type: source.type as string, id: value as number } : null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LIST_TYPES = new Set(["multi_enum", "tags", "multi_entity"]);

/** The first day of the bucket after the one starting on `day`. */
export function nextBucketDay(day: string, bucket: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (bucket === "month") d.setUTCMonth(d.getUTCMonth() + 1);
  else if (bucket === "year") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCDate(d.getUTCDate() + (bucket === "week" ? 7 : 1));
  return d.toISOString().slice(0, 10);
}

/** The field a path through links ends on, or undefined. */
function leafField(fieldOf: FieldLookup, type: string, path: string): FieldInfo | undefined {
  const steps = path.split(".");
  const last = steps.pop() ?? "";
  const end = walkLinkPath(fieldOf, type, steps.join("."));
  return end.ok && !end.multi ? fieldOf(end.to, last.split(":")[0] ?? "") : undefined;
}

/**
 * A chart segment's condition on the source's own type, as a click into the grid builds it: `is_null` for "no value",
 * `gte`/`lt` for a date bucket (date fields only: a bucket of date-times has its edges in the viewer's zone), `contains`
 * for a list field, `is` otherwise. Null when the segment cannot be a condition.
 */
export function segmentCondition(field: string, info: FieldInfo | undefined, value: unknown, bucket?: string): unknown {
  if (value === undefined) return null;
  if (value === null) return { field, op: "is_null" };
  if (bucket) {
    if (info?.type !== "date" || typeof value !== "string" || !DAY.test(value)) return null;
    return { and: [{ field, op: "gte", value }, { field, op: "lt", value: nextBucketDay(value, bucket) }] };
  }
  if (info && LIST_TYPES.has(info.type)) return { field, op: "contains", value };
  return { field, op: "is", value };
}

/** A selection as the source's records: a row's id, or a segment's condition. Null when the value cannot be one. */
export function selectionCondition(source: LinkWidget, value: unknown, fieldOf: FieldLookup): unknown {
  if (isRowSource(source)) return Number.isSafeInteger(value) && (value as number) > 0 ? { field: "id", op: "in", value: [value] } : null;
  const g = sourceGrouping(source);
  if (!g || typeof source.type !== "string") return null;
  return segmentCondition(g.field, leafField(fieldOf, source.type, g.field), value, g.bucket);
}

const and = (a: unknown, b: unknown): unknown => (a === undefined || a === null ? b : b === undefined || b === null ? a : { and: [a, b] });

/**
 * A follower's condition from its source's selection (ADR-0103), on the follower's own type: undefined when the widget
 * follows nothing, null while the selection it needs is missing (the source has none, or is gone).
 * - a row of a grid: `path in [{ type, id }]` (`contains_any` through a multi-link), `id in [id]` with no path;
 * - a chart segment: the segment's condition, and-ed with the source's own follow condition when the source follows
 *   another widget, every field prefixed with the path.
 */
export function followCondition(w: LinkWidget, widgets: readonly LinkWidget[], selection: Readonly<Record<string, unknown>>, fieldOf: FieldLookup, depth = 0): unknown {
  if (!w.follow) return undefined;
  if (depth > widgets.length) return null;
  const source = widgets.find((x) => x.key === w.follow!.source && x.key !== w.key);
  if (!source || !isSource(source) || !(source.key in selection)) return null;
  const value = selection[source.key];
  const path = w.follow.path;
  if (isRowSource(source)) {
    if (!Number.isSafeInteger(value) || (value as number) <= 0) return null;
    if (!path) return { field: "id", op: "in", value: [value] };
    if (typeof w.type !== "string") return null;
    const end = walkLinkPath(fieldOf, w.type, path);
    if (!end.ok) return null;
    // The last step's type hint is the ref's type: a condition's last field takes no hint.
    const steps = path.split(".");
    const field = [...steps.slice(0, -1), (steps[steps.length - 1] ?? "").split(":")[0]].join(".");
    return { field, op: end.multi ? "contains_any" : "in", value: [{ type: source.type, id: value }] };
  }
  const own = selectionCondition(source, value, fieldOf);
  if (own === null) return null;
  const upstream = followCondition(source, widgets, selection, fieldOf, depth + 1);
  if (upstream === null) return null;
  return prefixFilter(and(own, upstream), path);
}

/** What a page knows when it reads its widgets: its widgets, the selection by source key, the record it is about. */
export interface PageContext {
  widgets: readonly LinkWidget[];
  selection?: Readonly<Record<string, unknown>>;
  record?: RecordRef | null;
  fieldOf?: FieldLookup;
}

/** A widget's read on a page: its body, or what it waits for (a selection in its source, or a record). */
export type LinkedRead = { ok: true; body: Record<string, unknown> } | { ok: false; wait: "selection"; source: string } | { ok: false; wait: "record" };

/**
 * Whether a widget reads relative to the page's record: a placeholder in its filters, an activity feed of the record
 * (`body.of: "record"`), or a web page whose address has a `{record.…}` token (ADR-0103 slice 4).
 */
export function usesContext(w: LinkWidget): boolean {
  if (w.display === "activity" && w.body.of === "record") return true;
  if (w.display === "web" && embedUsesRecord(w.options?.url)) return true;
  return hasContext(w.filter) || hasContext(w.body.filter);
}

/**
 * The body a widget reads on a page (ADR-0103): the record placeholder resolved, the follow condition and-ed in (into
 * the body's filter, or the `filter` of a saved view's read with the widget's own filter), then `widgetReadBody`.
 * An activity feed reads the selected record's events, or the page record's (slice 4).
 */
export function linkedReadBody(w: LinkWidget, page: PageContext, today?: string): LinkedRead {
  if (w.display === "activity" && w.read === "activity") {
    let record: RecordRef | null = null;
    if (w.follow) {
      record = selectedRecord(w, page.widgets, page.selection ?? {}) ?? null;
      if (!record) return { ok: false, wait: "selection", source: w.follow.source };
    } else if (w.body.of === "record") {
      if (!page.record) return { ok: false, wait: "record" };
      record = page.record;
    }
    return { ok: true, body: activityReadBody(w.body, record) };
  }
  let body = w.body;
  let own = w.filter;
  if (usesContext(w)) {
    if (!page.record) return { ok: false, wait: "record" };
    if (hasContext(body.filter)) body = { ...body, filter: resolveContext(body.filter, page.record) };
    own = resolveContext(own, page.record);
  }
  const cond = followCondition(w, page.widgets, page.selection ?? {}, page.fieldOf ?? (() => undefined));
  if (cond === null) return { ok: false, wait: "selection", source: w.follow!.source };
  if (w.read === "view") {
    const filter = and(own ?? undefined, cond);
    if (filter !== undefined && filter !== null) body = { ...body, filter };
  } else if (cond !== undefined) body = { ...body, filter: and(body.filter, cond) };
  return { ok: true, body: widgetReadBody({ display: w.display, body }, today) };
}

// ---------------------------------------------------------------------------------------------------------------
// The activity feed widget with a filter (ADR-0103 slice 4): `display: "activity"`, `read: "activity"`, a stored body
// `{ types?, show?, related?, of?: "record", limit? }` turned into `GET /api/activity`'s parameters (with the feed
// rules, ADR-0079).

/** The kinds of events a feed may be narrowed to (the feed's quick filter, ADR-0079). */
export const ACTIVITY_SHOW = ["notes", "statuses", "changes"] as const;
/** Types an activity widget may be narrowed to at most; events it shows at most. */
export const MAX_ACTIVITY_TYPES = 20;
export const MAX_ACTIVITY_LIMIT = 100;

/**
 * An activity widget's read from its stored body and the record it is about (null: the page's project, or every
 * project on a studio page): the record's own events and, unless `related` is false, those of the records linking to
 * it; narrowed to `types` and the kinds in `show`.
 */
export function activityReadBody(body: Record<string, unknown>, record: RecordRef | null): Record<string, unknown> {
  const { of: _of, related, types, ...rest } = body;
  return {
    ...rest,
    ...(Array.isArray(types) && types.length ? { types } : {}),
    ...(record ? { type: record.type, id: record.id, related: related !== false } : related === true && rest.type && rest.id ? { related } : {}),
  };
}

/** What a web page widget shows from: the page's record and the selected record, or what it waits for (slice 4). */
export type WebPageState = { ok: true; record: RecordRef | null; selection: RecordRef | null } | { ok: false; wait: "selection"; source: string } | { ok: false; wait: "record" };

/** The records a web page widget's address is filled from on a page. */
export function webPageState(w: LinkWidget, page: PageContext): WebPageState {
  if (usesContext(w) && !page.record) return { ok: false, wait: "record" };
  const selection = selectedRecord(w, page.widgets, page.selection ?? {});
  if (selection === null) return { ok: false, wait: "selection", source: w.follow!.source };
  return { ok: true, record: usesContext(w) ? (page.record ?? null) : null, selection: selection ?? null };
}
