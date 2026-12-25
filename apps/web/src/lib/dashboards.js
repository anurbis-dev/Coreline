// Dashboards (ADR-0074), the pure part: where a dashboard opens, and a page's widgets copied into a new dashboard.

import { layoutOf, withPlaces } from "./dashboard-layout.js";

/**
 * @typedef {{ id: number, scope: "project" | "studio", project: number | null, name: string, owner: { id: number, name: string },
 *   visibility: "private" | "shared" | "roles", roles: string[], version: number, updatedAt: string, editable: boolean,
 *   context?: string | null }} DashboardSummary
 * @typedef {{ widgets: import("./overview.js").Widget[], context?: { type: string } }} DashboardDefinition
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
