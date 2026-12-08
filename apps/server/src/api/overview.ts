// The project overview as data (ADR-0062): widgets that each name an existing read and a display, studio-wide with
// per-project overrides; and the reads `POST /api/read-many` may run in one request.

import { validateFilter } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";

/** Reads a widget, or a read-many request, may name, and the route each one runs through. */
export const READS = ["query", "count", "aggregate", "group-counts", "columns", "activity", "members"] as const;
export type ReadKind = (typeof READS)[number];

export const MAX_WIDGETS = 20;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_BODY = 8192;

export interface Widget {
  key: string;
  display: string;
  read: ReadKind;
  body: Record<string, unknown>;
  title?: string;
  /** What a click opens in the grid. */
  type?: string;
  filter?: unknown;
}

export interface OverviewSetting {
  widgets: Widget[];
  projects: Record<string, { widgets: Widget[] }>;
}

export const EMPTY_OVERVIEW: OverviewSetting = { widgets: [], projects: {} };

function isWidget(v: unknown): v is Widget {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const allowed = new Set(["key", "display", "read", "body", "title", "type", "filter"]);
  if (Object.keys(o).some((k) => !allowed.has(k))) return false;
  if (typeof o.key !== "string" || !KEY.test(o.key)) return false;
  if (typeof o.display !== "string" || !KEY.test(o.display)) return false;
  if (!(READS as readonly unknown[]).includes(o.read)) return false;
  if (o.body === null || typeof o.body !== "object" || Array.isArray(o.body) || JSON.stringify(o.body).length > MAX_BODY) return false;
  if (o.title !== undefined && (typeof o.title !== "string" || o.title.length > 80)) return false;
  if (o.type !== undefined && (typeof o.type !== "string" || !KEY.test(o.type))) return false;
  if (o.filter !== undefined && o.filter !== null && (typeof o.filter !== "object" || JSON.stringify(o.filter).length > MAX_BODY)) return false;
  return true;
}

function isWidgetList(v: unknown): v is Widget[] {
  return Array.isArray(v) && v.length <= MAX_WIDGETS && v.every(isWidget) && new Set(v.map((w) => (w as Widget).key)).size === v.length;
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

/** Every `field` value and `fields` entry in a read body: the field paths it names. */
function namedFields(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) namedFields(x, out);
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      // Filters are checked whole, by the filter validator.
      if (k === "filter") continue;
      if ((k === "field" || k === "path") && typeof x === "string") {
        out.push(x);
      } else if (k === "fields" && Array.isArray(x)) {
        for (const f of x) if (typeof f === "string") out.push(f);
      } else {
        namedFields(x, out);
      }
    }
  return out;
}

/** Whether this reader may see everything a widget names: its types, its filters and the field paths of its read. */
function widgetVisible(access: Access, w: Widget): boolean {
  const schema = access.schema;
  const bodyType = typeof w.body.type === "string" ? w.body.type : undefined;
  for (const t of [w.type, bodyType]) if (t !== undefined && !schema.types.has(t)) return false;
  const valid = (type: string | undefined, filter: unknown) => filter === undefined || filter === null || (type !== undefined && validateFilter(filter, schema.schema, type).ok);
  if (!valid(w.type, w.filter) || !valid(bodyType, w.body.filter)) return false;
  const fields = namedFields(w.body);
  if (fields.length && !bodyType) return false;
  return fields.every((path) => validateFilter({ field: path, op: "is_null" }, schema.schema, bodyType!).ok);
}

/** The overview as this reader sees it: widgets naming a type or field they may not see are left out (rule 3). */
export function overviewFor(setting: OverviewSetting, access: Access): OverviewSetting {
  const keep = (list: Widget[]) => list.filter((w) => widgetVisible(access, w));
  return { widgets: keep(setting.widgets), projects: Object.fromEntries(Object.entries(setting.projects).map(([id, p]) => [id, { widgets: keep(p.widgets) }])) };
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
