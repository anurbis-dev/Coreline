// The studio's dashboards (ADR-0074): pages of widgets whose reads run across every project the reader may see. The
// page opens the first dashboard; with none it offers to make one.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { copyWidgets, dashboardHref, withWidgets } from "../lib/dashboards.js";
import { drawable } from "../lib/overview.js";
import { navigate } from "../lib/router.js";
import { loadSchema } from "../lib/schema.js";
import { DashboardPage } from "./dashboard-page.js";
import { dashboardTabs, deleteDashboard, openDashboardSettings } from "./dashboard-tabs.js";

/**
 * @typedef {import("../lib/overview.js").Widget} Widget
 * @typedef {import("../lib/dashboards.js").Dashboard} Dashboard
 * @typedef {import("../lib/dashboards.js").DashboardSummary} DashboardSummary
 */

export class CtDashboards extends DashboardPage {
  /** @type {DashboardSummary[]} */
  dashboards = [];
  /** @type {{ key: string, name: string }[]} */
  roles = [];
  /** @type {Dashboard | null} */
  dashboard = null;

  get dashboardId() {
    return this.params.dashboard ? Number(this.params.dashboard) : null;
  }

  /** A dashboard about a record opened by its address (ADR-0103): its widgets that need the record say so. @override */
  get contextType() {
    return this.dashboard?.definition?.context?.type ?? null;
  }

  /** @override */
  get canEdit() {
    return Boolean(this.dashboard?.editable);
  }

  /** @override */
  pageTitle() {
    return this.dashboard?.name ?? t("dashboard.studioTitle");
  }

  /** @override */
  connectedCallback() {
    const dashboardId = this.dashboardId;
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    Promise.all([loadSchema(), api("GET", "/dashboards?scope=studio"), dashboardId === null ? Promise.resolve(null) : api("GET", `/dashboards/${dashboardId}`)]).then(
      ([schema, list, dashboard]) => {
        if (!this.isConnected || this.dashboardId !== dashboardId) return;
        this.dashboards = Array.isArray(list?.dashboards) ? list.dashboards : [];
        this.roles = Array.isArray(list?.roles) ? list.roles : [];
        // A project dashboard opens under its project; one of every project needs a project to read in.
        if (dashboard && dashboard.scope !== "studio") {
          if (dashboard.project !== null) return navigate(dashboardHref(dashboard.project, dashboard.id), { replace: true });
          return this.drawEveryProject();
        }
        this.dashboard = dashboard;
        if (!dashboard && this.dashboards[0]) return navigate(dashboardHref(null, this.dashboards[0].id), { replace: true });
        if (!dashboard) return this.drawNone();
        this.start(schema, drawable(dashboard.definition?.widgets));
      },
      (e) => this.pageFailure(e),
    );
  }

  /** A dashboard of every project, opened here: it is read in a project, so the way to the projects. */
  drawEveryProject() {
    document.title = `${t("dashboard.studioTitle")} · ${t("app.name")}`;
    render(
      this,
      h("div", { class: "ct-toolbar" }, h("div", { class: "ct-toolbar__left" }, h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, t("dashboard.studioTitle")))),
      h("div", { class: "ct-overview" }, h("p", { class: "ct-muted" }, t("dashboard.everyProject")), h("p", {}, h("a", { class: "ct-button", href: "/projects" }, t("nav.projects")))),
    );
  }

  /** No studio dashboard yet: what they are, and the button that makes one. */
  drawNone() {
    document.title = `${t("dashboard.studioTitle")} · ${t("app.name")}`;
    render(
      this,
      h("div", { class: "ct-toolbar" }, h("div", { class: "ct-toolbar__left" }, h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, t("dashboard.studioTitle")))),
      h(
        "div",
        { class: "ct-overview" },
        h("p", { class: "ct-muted" }, t("dashboard.studioEmpty")),
        h("p", {}, h("button", { type: "button", class: "ct-button ct-button--primary", onclick: () => this.newDashboard() }, t("dashboard.new"))),
      ),
    );
  }

  /** @override */
  tabs() {
    return dashboardTabs({ project: null, overview: false, dashboards: this.dashboards, current: this.dashboardId, onNew: () => this.newDashboard() });
  }

  newDashboard() {
    void openDashboardSettings({ types: this.contextTypes(), scope: "studio", project: null, roles: this.roles });
  }

  /** @override */
  actions() {
    const d = this.dashboard;
    return [
      this.widgets.length
        ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", onclick: () => void openDashboardSettings({ types: this.contextTypes(), scope: "studio", project: null, roles: this.roles, widgets: copyWidgets(this.widgets), title: t("dashboard.copy") }) }, t("dashboard.copy"))
        : null,
      d?.editable ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", onclick: () => void openDashboardSettings({ types: this.contextTypes(), scope: "studio", project: null, roles: this.roles, dashboard: d }) }, t("dashboard.settings")) : null,
      d?.editable ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", onclick: () => deleteDashboard(d, null) }, t("dashboard.delete")) : null,
    ];
  }

  /** @override */
  async freshWidgets() {
    if (!this.dashboard) return [];
    const d = /** @type {Dashboard} */ (await api("GET", `/dashboards/${this.dashboard.id}`));
    this.dashboard = d;
    return d.definition.widgets;
  }

  /** @param {Widget[]} widgets @override */
  async saveWidgets(widgets) {
    if (!this.dashboard) return;
    await api("PATCH", `/dashboards/${this.dashboard.id}`, { definition: withWidgets(this.dashboard, widgets), version: this.dashboard.version });
    if (this.isConnected) this.reload();
  }
}
