// The studio's dashboards (ADR-0074): pages of widgets whose reads run across every project the reader may see. The
// page opens the first dashboard; with none it offers to make one.

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { copyWidgets, dashboardHref } from "../lib/dashboards.js";
import { forgetNav, loadNav } from "../lib/dashboard-nav.js";
import { errorText } from "../lib/form.js";
import { showMessage } from "../ui/toast.js";
import { icon } from "../ui/icons.js";
import { openPagesDialog } from "./dashboard-pages.js";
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
  /** @type {Dashboard | null} @override */
  dashboard = null;
  /** The top bar's pins and whether the reader manages them (ADR-0103 slice 3); null when unread. @type {import("../lib/dashboard-nav.js").DashboardNav | null} */
  nav = null;
  pinning = false;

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
  emptyText() {
    return t(this.openTabKey ? "dashboard.tab.empty" : "dashboard.noWidgets");
  }

  /** @override */
  pageTitle() {
    return this.dashboard?.name ?? t("dashboard.studioTitle");
  }

  /** @override */
  connectedCallback() {
    const dashboardId = this.dashboardId;
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    Promise.all([
      loadSchema(),
      api("GET", "/dashboards?scope=studio"),
      dashboardId === null ? Promise.resolve(null) : api("GET", `/dashboards/${dashboardId}`),
      loadNav(null).catch(() => null),
    ]).then(
      ([schema, list, dashboard, nav]) => {
        if (!this.isConnected || this.dashboardId !== dashboardId) return;
        this.nav = nav;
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
        this.startDashboard(schema, dashboard);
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

  /** The dashboards' row, and under it the open dashboard's own tabs (ADR-0103 slice 3). @override */
  tabs() {
    const rows = [dashboardTabs({ project: null, overview: false, dashboards: this.dashboards, current: this.dashboardId, onNew: () => this.newDashboard() }), this.pageTabRow()].filter(Boolean);
    return rows.length ? h("div", { class: "ct-dash__rows" }, rows) : null;
  }

  /** @override */
  async fetchDashboard() {
    return /** @type {Dashboard} */ (await api("GET", `/dashboards/${/** @type {Dashboard} */ (this.dashboard).id}`));
  }

  /** Pins the open dashboard into the top bar, or takes it out. @param {boolean} pin */
  async togglePin(pin) {
    const d = this.dashboard;
    if (!d || this.pinning) return;
    this.pinning = true;
    this.status.classList.remove("ct-form__error");
    this.status.textContent = t("dashboard.pin.saving");
    this.redrawToolbar();
    try {
      if (pin) await api("PUT", `/dashboards/${d.id}/pin`, { project: null });
      else await api("DELETE", `/dashboards/${d.id}/pin`);
      forgetNav();
      this.nav = await loadNav(null).catch(() => this.nav);
      this.status.textContent = "";
      showMessage(pin ? t("dashboard.pin.doneTop", { name: d.name }) : t("dashboard.pin.undoneTop", { name: d.name }));
    } catch (e) {
      this.status.textContent = errorText(e);
      this.status.classList.add("ct-form__error");
    } finally {
      this.pinning = false;
      if (this.isConnected) this.redrawToolbar();
    }
  }

  newDashboard() {
    void openDashboardSettings({ types: this.contextTypes(), scope: "studio", project: null, roles: this.roles });
  }

  /** @override */
  actions() {
    const d = this.dashboard;
    const pinned = d ? this.nav?.pins.some((p) => p.id === d.id) : false;
    return [
      d && this.nav?.canManage && d.visibility !== "private" && !d.context
        ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", disabled: this.pinning, onclick: () => void this.togglePin(!pinned) }, icon(pinned ? "x" : "plus"), pinned ? t("dashboard.pin.removeTop") : t("dashboard.pin.addTop"))
        : null,
      this.nav?.canManage
        ? h(
            "button",
            {
              type: "button",
              class: "ct-button ct-button--quiet ct-dash__desktop",
              onclick: () => void openPagesDialog({ scope: "studio", place: null, project: null, dashboards: this.dashboards, status: this.status, onSaved: () => this.isConnected && this.reload() }),
            },
            t("dashboard.pages.open"),
          )
        : null,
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
    return this.freshTabWidgets();
  }

  /** @param {Widget[]} widgets @override */
  async saveWidgets(widgets) {
    await this.saveTabWidgets(widgets);
  }
}
