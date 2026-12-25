// Dashboards (ADR-0074), the pure part: where a dashboard opens, and a page's widgets copied into a new dashboard.

import { layoutOf, withPlaces } from "./dashboard-layout.js";

/**
 * @typedef {{ id: number, scope: "project" | "studio", project: number | null, name: string, owner: { id: number, name: string },
 *   visibility: "private" | "shared" | "roles", roles: string[], version: number, updatedAt: string, editable: boolean,
 *   context?: string | null }} DashboardSummary
 * @typedef {{ widgets: import("./overview.js").Widget[], context?: { type: string }, tabs?: import("/shared/dashboard-tabs.ts").DashboardTab[] }} DashboardDefinition
 * @typedef {DashboardSummary & { definition: DashboardDefinition }} Dashboard
 */

/** Widgets one dashboard holds: one `read-many` loads them all. */
export const MAX_DASHBOARD_WIDGETS = 20;

/**
 * A dashboard's page: under its project (a dashboard of every project opens in the project being viewed), or on the
 * studio's dashboards page.
 * @param {number | null} project the project the page is in
 * @param {number} id
 */
export function dashboardHref(project, id) {
  return project === null ? `/dashboards/${id}` : `/projects/${project}/dashboards/${id}`;
}

/**
 * A page's widgets as a new dashboard holds them: every place written in (as the page showed them), titles from the
 * client's string table kept as keys.
 * @param {import("./overview.js").Widget[]} widgets
 */
export function copyWidgets(widgets) {
  return withPlaces(widgets.slice(0, MAX_DASHBOARD_WIDGETS), layoutOf(widgets.slice(0, MAX_DASHBOARD_WIDGETS)));
}

/**
 * A dashboard's definition with a new widget list: everything else it holds (its record context, ADR-0103) is kept.
 * @param {Dashboard} d
 * @param {import("./overview.js").Widget[]} widgets
 * @returns {DashboardDefinition}
 */
export function withWidgets(d, widgets) {
  return { ...d.definition, widgets };
}

// ---------------------------------------------------------------------------------------------------------------
// Page structure (ADR-0103 slice 3): tabs inside a dashboard in the address, pins and default dashboards.

/** The address parameter of the open tab. */
export const TAB_PARAM = "tab";

/**
 * The tab an address asks for, or null.
 * @param {string} search `location.search`
 */
export function tabParam(search) {
  return new URLSearchParams(search).get(TAB_PARAM);
}

/**
 * The address's query with another tab open: the selections, which were the old tab's, are dropped.
 * @param {string} search `location.search`
 * @param {string | null} key null: no tab named (the first opens)
 * @returns {string} `?…`, or "" when nothing is left
 */
export function tabSearch(search, key) {
  const q = new URLSearchParams(search);
  q.delete("sel");
  if (key === null) q.delete(TAB_PARAM);
  else q.set(TAB_PARAM, key);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/**
 * The dashboards a place's pins or defaults may hold, in the list order: shared (not private), not about a record,
 * and of the right kind: on a project's bar its own and every project's dashboards; for every project (`place` null on
 * a project page) only those of every project; on the studio's page the studio dashboards.
 * @param {DashboardSummary[]} list the dashboards the page lists
 * @param {"project" | "studio"} scope
 * @param {number | null} place the slots' project, or null
 */
export function slotCandidates(list, scope, place) {
  return list.filter((d) => d.scope === scope && d.visibility !== "private" && !d.context && (scope === "studio" || place !== null || d.project === null));
}

/**
 * @typedef {{ pins: number[], defaults: Record<string, number | null> }} SlotState
 *   `defaults`: dashboard by role key ("" for everyone; null: none).
 */

/**
 * The requests that turn one state of a place's slots into another, in an order the server accepts: unpins first
 * (room in the bar), then pins and moves in the new order, then defaults.
 * @param {SlotState} from
 * @param {SlotState} to
 * @param {number | null} project the place
 * @returns {Array<{ method: "PUT" | "DELETE", path: string, body?: Record<string, unknown> }>}
 */
export function slotRequests(from, to, project) {
  const q = project === null ? "" : `?project=${project}`;
  /** @type {Array<{ method: "PUT" | "DELETE", path: string, body?: Record<string, unknown> }>} */
  const out = from.pins.filter((id) => !to.pins.includes(id)).map((id) => ({ method: "DELETE", path: `/dashboards/${id}/pin${q}` }));
  const kept = from.pins.filter((id) => to.pins.includes(id));
  // Each pin is put at its place in turn; one already there in the right order needs no request.
  let current = [...kept];
  to.pins.forEach((id, i) => {
    if (current[i] === id) return;
    out.push({ method: "PUT", path: `/dashboards/${id}/pin`, body: { project, position: i } });
    current = current.filter((x) => x !== id);
    current.splice(i, 0, id);
  });
  for (const role of new Set([...Object.keys(from.defaults), ...Object.keys(to.defaults)])) {
    const a = from.defaults[role] ?? null;
    const b = to.defaults[role] ?? null;
    if (a !== b) out.push({ method: "PUT", path: "/dashboard-defaults", body: { project, role: role || null, dashboard: b } });
  }
  return out;
}
