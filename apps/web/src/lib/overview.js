// The project overview (ADR-0062, plan B1), the pure part: which widgets a project shows, the one request that loads
// them, where a click leads, and the shapes the displays read from the answers.

import { readBodyOf } from "./charts.js";
import { activityTypes } from "./page-widgets.js";

/**
 * @typedef {{ key: string, display: string, read: string, body: Record<string, unknown>, title?: string, titleKey?: string,
 *   type?: string, filter?: unknown, grid?: { x: number, y: number, w: number, h: number }, options?: Record<string, unknown>,
 *   follow?: { source: string, path: string } }} Widget
 * @typedef {{ widgets: Widget[], projects: Record<string, { widgets: Widget[] }> }} OverviewSetting
 * @typedef {{ status: number, body: any }} ReadResult
 */

/** The key of the overview setting on the server. */
export const OVERVIEW = 'ui.overview';

/** Widgets in one list, as the server allows. */
export const MAX_WIDGETS = 20;

/** Displays this client draws; a widget with another one is skipped (a newer server may know more). */
export const DISPLAYS = ["progress", "breakdown", "list", "strip", "activity", "team", "bar", "pie", "line", "kpi", "pivot", "burnup", "burndown", "grid", "note", "workload", "web", "fields"];

/**
 * The entity type a widget's read counts or lists: its body's, or for a saved view's grid (ADR-0074) the view's type,
 * which the widget keeps as its `type`. A note reads nothing.
 * @param {Widget} w
 * @returns {string | undefined}
 */
export function readTypeOf(w) {
  if (w.read === "none") return undefined;
  if (w.read === "view") return typeof w.type === "string" ? w.type : undefined;
  return typeof w.body.type === "string" ? w.body.type : undefined;
}

/**
 * The widgets of a project: its own list when the setting has one, else the studio's; only displays this client knows.
 * @param {Record<string, unknown>} settings the reader's UI settings
 * @param {number} projectId
 * @returns {Widget[]}
 */
export function widgetsOf(settings, projectId) {
  const v = /** @type {Partial<OverviewSetting> | null | undefined} */ (settings[OVERVIEW]);
  if (!v || typeof v !== "object" || !Array.isArray(v.widgets)) return [];
  const own = v.projects && typeof v.projects === "object" ? v.projects[String(projectId)]?.widgets : undefined;
  const list = Array.isArray(own) ? own : v.widgets;
  return drawable(list);
}

/**
 * The list an administrator edits on a project's overview (ADR-0063): the project's own list, or a copy of the
 * studio's when it has none yet. Every widget is kept, including displays this client does not draw.
 * @param {Record<string, unknown>} settings
 * @param {number} projectId
 * @returns {{ widgets: Widget[], own: boolean }}
 */
export function editableWidgets(settings, projectId) {
  const v = /** @type {Partial<OverviewSetting> | null | undefined} */ (settings[OVERVIEW]);
  const own = v?.projects && typeof v.projects === "object" ? v.projects[String(projectId)]?.widgets : undefined;
  if (Array.isArray(own)) return { widgets: own, own: true };
  return { widgets: Array.isArray(v?.widgets) ? v.widgets : [], own: false };
}

/**
 * The widgets of a list this client draws (ADR-0074 dashboards hold the same widgets as the overview).
 * @param {unknown} list
 * @returns {Widget[]}
 */
export function drawable(list) {
  return Array.isArray(list) ? list.filter((w) => w && typeof w.key === "string" && DISPLAYS.includes(w.display) && w.body && typeof w.body === "object") : [];
}

/**
 * The single `read-many` body that loads a page's widgets; on a project's page the server limits each read to the
 * project (ADR-0062), on the studio's page (no project) reads run across the reader's projects. Relative dates count
 * in the viewer's zone (a KPI over a date bucket reads only its two periods, `readBodyOf`). Widgets that read nothing (`read: "none"`, a note) are not sent.
 * @param {Widget[]} widgets
 * @param {number | null} projectId
 * @param {string} [timeZone]
 * @param {Map<string, Record<string, unknown>> | null} [bodies] read bodies composed for the page (linked widgets, ADR-0103), by key
 */
export function readManyBody(widgets, projectId, timeZone, bodies = null) {
  return {
    ...(projectId !== null ? { project: projectId } : {}),
    ...(timeZone ? { timeZone } : {}),
    requests: widgets.filter((w) => w.read !== "none").map((w) => ({ key: w.key, read: w.read, body: bodies?.get(w.key) ?? readBodyOf(w) })),
  };
}

/**
 * Where a click on a widget leads: the grid of its type in this project, filtered as the widget says (the grid keeps
 * its filter in the address, ADR-0026), or null when the widget names no type. Notes have a page of their own, which
 * keeps its own status filter (ADR-0027).
 * Outside a project (a studio dashboard, ADR-0074) the grid is the type's studio-wide grid under /data.
 * @param {Widget} w
 * @param {number | null} projectId
 * @param {{ extra?: unknown, notesType?: string | null }} [opts] a condition and-ed in, such as one bar's value
 * @returns {string | null}
 */
export function gridHref(w, projectId, opts = {}) {
  if (!w.type) return null;
  if (opts.notesType && w.type === opts.notesType) return projectId === null ? null : `/projects/${projectId}/notes`;
  const parts = [w.filter, opts.extra].filter((x) => x !== undefined && x !== null);
  const filter = parts.length === 0 ? null : parts.length === 1 ? parts[0] : { and: parts };
  const base = projectId === null ? `/data/${encodeURIComponent(w.type)}` : `/projects/${projectId}/${encodeURIComponent(w.type)}`;
  return filter ? `${base}?f=${encodeURIComponent(JSON.stringify(filter))}` : base;
}

/**
 * A record's own page: notes on the notes page, the project on its overview, project types under the project, others
 * under /data.
 * Outside a project every record opens under /data.
 * @param {{ type: string, id: number }} ref
 * @param {number | null} projectId
 * @param {{ projectScoped: boolean } | null | undefined} type the record's type in the schema
 * @param {string | null} [notesType]
 */
export function recordHref(ref, projectId, type, notesType = null) {
  if (ref.type === "project") return `/projects/${ref.id}`;
  const path = `${encodeURIComponent(ref.type)}/${ref.id}`;
  if (projectId === null) return `/data/${path}`;
  if (notesType && ref.type === notesType) return `/projects/${projectId}/notes/${ref.id}`;
  return type?.projectScoped === false ? `/data/${path}` : `/projects/${projectId}/${path}`;
}

/**
 * The rows of a progress widget: one per group of an aggregate with a breakdown, each with its parts and total.
 * @param {any} body the aggregate's answer
 * @returns {{ by: unknown, parts: { value: unknown, count: number }[], total: number }[]}
 */
export function progressRows(body) {
  const groups = Array.isArray(body?.groups) ? body.groups : [];
  return groups.map((/** @type {any} */ g) => {
    const values = g?.values && typeof g.values === "object" ? g.values : {};
    const breakdown = Object.values(values).find((v) => Array.isArray(v));
    /** @type {{ value: unknown, count: number }[]} */
    const parts = Array.isArray(breakdown) ? breakdown.filter((p) => p && typeof p.count === "number") : [];
    return { by: Array.isArray(g.by) ? g.by[0] : null, parts, total: parts.reduce((n, p) => n + p.count, typeof g.count === "number" && !parts.length ? g.count : 0) };
  });
}

/**
 * The parts of a breakdown widget from a group-counts answer, largest first.
 * @param {any} body
 * @returns {{ value: unknown, count: number }[]}
 */
export function breakdownParts(body) {
  const groups = Array.isArray(body?.groups) ? body.groups : [];
  return groups.filter((/** @type {any} */ g) => g && typeof g.count === "number").map((/** @type {any} */ g) => ({ value: g.value, count: g.count }));
}

/**
 * The share of parts whose value is one of `done`, rounded to a whole percent; null with nothing counted.
 * @param {{ value: unknown, count: number }[]} parts
 * @param {readonly unknown[]} done
 */
export function donePercent(parts, done) {
  const total = parts.reduce((n, p) => n + p.count, 0);
  if (!total) return null;
  return Math.round((100 * parts.filter((p) => done.includes(p.value)).reduce((n, p) => n + p.count, 0)) / total);
}

/**
 * Which widgets a change to records of `type` makes stale: those that read the type, and the activity feed (one
 * narrowed to types, ADR-0103 slice 4: those types only) and the team (which have no change signal of their own; members change seldom).
 * A workload heatmap (ADR-0074) is stale when tasks or bookings change (`workloadTypes`, from the workload model).
 * @param {Widget[]} widgets
 * @param {string} type
 * @param {string[]} [workloadTypes]
 * @returns {string[]} widget keys
 */
export function staleWidgets(widgets, type, workloadTypes = []) {
  return widgets
    .filter((w) => (w.read === "activity" && (!Array.isArray(w.body.types) || !w.body.types.length || w.body.types.includes(type))) || w.read === "members" || readTypeOf(w) === type || (w.read === "workload" && workloadTypes.includes(type)))
    .map((w) => w.key);
}

/**
 * The entity types to watch for changes: those the widgets read, and with an activity widget every project type the
 * reader can see, since a change to any of them is news in the feed.
 * @param {Widget[]} widgets
 * @param {{ key: string, projectScoped: boolean, enabled?: boolean }[]} [types] the project's schema types
 * @param {string[]} [workloadTypes] the task and booking types a workload heatmap sums
 * @returns {string[]}
 */
export function watchedTypes(widgets, types = [], workloadTypes = []) {
  const read = [...widgets.map(readTypeOf).filter((x) => typeof x === "string"), ...(widgets.some((w) => w.read === "workload") ? workloadTypes : [])];
  // An activity widget narrowed to types (ADR-0103 slice 4) watches those only.
  const project = types.filter((x) => x.projectScoped && x.enabled !== false).map((x) => x.key);
  const feed = widgets.filter((w) => w.read === "activity").flatMap((w) => activityTypes(w, project));
  return [...new Set([...read, ...feed])].sort();
}
