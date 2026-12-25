// A project's landing page (ADR-0062, ADR-0074): its overview (the studio's `ui.overview`, or the project's own list)
// and its dashboards, as tabs above one page of widgets. Without an overview or dashboards, entering a project opens
// the first tab of the project bar, as before (ADR-0045). The page opens with the project's cover (ADR-0078).

import { t } from "../i18n/index.js";
import { api } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { confirmAction, errorText } from "../lib/form.js";
import { icon } from "../ui/icons.js";
import { notesOf } from "../lib/notes.js";
import { copyWidgets, dashboardHref } from "../lib/dashboards.js";
import { editableWidgets, widgetsOf } from "../lib/overview.js";
import { landingType } from "../lib/project-nav.js";
import { bannerField, readProject } from "../lib/project-banner.js";
import { navigate } from "../lib/router.js";
import { loadSchema } from "../lib/schema.js";
import { currentUser } from "../lib/session.js";
import { forgetUiSettings, loadUiSettings, projectNavOf } from "../lib/ui-settings.js";
import { showMessage } from "../ui/toast.js";
import { DashboardPage } from "./dashboard-page.js";
import { openPagesDialog } from "./dashboard-pages.js";
import { forgetNav, loadNav } from "../lib/dashboard-nav.js";
import { ProjectCover } from "./project-cover.js";
import { dashboardTabs, deleteDashboard, openDashboardSettings } from "./dashboard-tabs.js";

/**
 * @typedef {import("../lib/overview.js").Widget} Widget
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/dashboards.js").Dashboard} Dashboard
 * @typedef {import("../lib/dashboards.js").DashboardSummary} DashboardSummary
 */

export class CtProject extends DashboardPage {
  /** The UI settings the page was drawn from. @type {Record<string, unknown>} */
  ui = {};
  /** The dashboard shown; null on the overview. @type {Dashboard | null} @override */
  dashboard = null;
  /** The dashboards the reader may see in this project. @type {DashboardSummary[]} */
  dashboards = [];
  /** Roles the reader may share a dashboard with. @type {{ key: string, name: string }[]} */
  roles = [];
  /** Pins, landing dashboard and whether the reader manages them here (ADR-0103 slice 3); null when unread. @type {import("../lib/dashboard-nav.js").DashboardNav | null} */
  nav = null;
  /** A pin being saved from the toolbar. */
  pinning = false;
  /** Whether the overview has widgets for this reader (or an administrator's empty own list), so it has a tab. */
  hasOverview = false;
  /** The project's header with its banner, made once the project is read. @type {ProjectCover | null} */
  coverEl = null;

  /** @override */
  get projectId() {
    return Number(this.params.project);
  }

  get dashboardId() {
    return this.params.dashboard ? Number(this.params.dashboard) : null;
  }

  /** The overview asked for by its own address (`/projects/:id/dashboards`), not the project's landing page. */
  get explicitOverview() {
    return this.params.overview === "1";
  }

  get isAdmin() {
    return Boolean(currentUser()?.isAdmin);
  }

  /** A dashboard about a record opened by its address (ADR-0103): its widgets that need the record say so. @override */
  get contextType() {
    return this.dashboard?.definition?.context?.type ?? null;
  }

  /** Administrators edit the overview (ADR-0063); a dashboard's owner and administrators edit it. @override */
  get canEdit() {
    return this.dashboard ? this.dashboard.editable : this.dashboardId === null && this.isAdmin;
  }

  /** @override */
  pageTitle() {
    return this.dashboard?.name ?? t("overview.title");
  }

  /** @override */
  emptyText() {
    return this.dashboard ? t(this.openTabKey ? "dashboard.tab.empty" : "dashboard.noWidgets") : t("chart.noWidgets");
  }

  /** @override */
  connectedCallback() {
    const id = this.projectId;
    const dashboardId = this.dashboardId;
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    // The project and its banner are read with the page (the schema is usually held already), so the header's height is
    // known before anything is drawn and nothing moves when the picture arrives.
    // The banner is optional: a failed read draws the page with a plain header instead of failing it.
    const project = loadSchema(id)
      .then((schema) => readProject(id, Boolean(bannerField(schema))))
      .catch(() => /** @type {import("../lib/project-banner.js").ProjectState} */ ({ record: null, banner: null }));
    Promise.all([
      loadSchema(id),
      loadUiSettings(),
      project,
      api("GET", `/dashboards?scope=project&project=${id}`),
      dashboardId === null ? Promise.resolve(null) : api("GET", `/dashboards/${dashboardId}?project=${id}`),
      // Pins and the landing dashboard (ADR-0103 slice 3): optional, a failed read draws the page without them.
      loadNav(id).catch(() => null),
    ]).then(
      ([schema, ui, state, list, dashboard, nav]) => {
        if (!this.isConnected || this.projectId !== id || this.dashboardId !== dashboardId) return;
        this.nav = nav;
        // Entering the project: the reader's landing dashboard, when one is set for them (else the overview).
        if (dashboardId === null && !this.explicitOverview && nav?.landing) return navigate(dashboardHref(id, nav.landing.dashboard), { replace: true });
        this.coverEl?.end();
        this.coverEl = new ProjectCover(id, schema, state);
        this.coverEl.start();
        this.ui = ui;
        this.dashboards = Array.isArray(list?.dashboards) ? list.dashboards : [];
        this.roles = Array.isArray(list?.roles) ? list.roles : [];
        this.dashboard = dashboard;
        const overview = widgetsOf(ui, id);
        this.hasOverview = overview.length > 0 || (this.isAdmin && editableWidgets(ui, id).own);
        if (dashboard) return this.startDashboard(schema, dashboard);
        if (!this.hasOverview) {
          // No overview for this reader: their first dashboard, else the first tab of the project bar.
          if (this.dashboards[0]) return navigate(dashboardHref(id, this.dashboards[0].id), { replace: true });
          return this.enterFirstTab(schema, ui);
        }
        this.start(schema, overview);
      },
      (e) => this.pageFailure(e),
    );
  }

  /** @override */
  cover() {
    return this.coverEl?.el ?? null;
  }

  /** @override */
  disconnectedCallback() {
    super.disconnectedCallback();
    this.coverEl?.end();
    this.coverEl = null;
  }

  /** @override */
  reload() {
    forgetUiSettings();
    super.reload();
  }

  /** The dashboards' row, and under it the open dashboard's own tabs (ADR-0103 slice 3). @override */
  tabs() {
    const rows = [dashboardTabs({ project: this.projectId, overview: this.hasOverview, dashboards: this.dashboards, current: this.dashboardId, onNew: () => this.newDashboard() }), this.pageTabRow()].filter(Boolean);
    return rows.length ? h("div", { class: "ct-dash__rows" }, rows) : null;
  }

  /** @override */
  async fetchDashboard() {
    return /** @type {Dashboard} */ (await api("GET", `/dashboards/${/** @type {Dashboard} */ (this.dashboard).id}?project=${this.projectId}`));
  }

  /**
   * Pins the open dashboard into this project's bar, or takes it out (people who manage the project's pins). A pin
   * for every project is changed in "Pages…" (every project), not here.
   * @param {boolean} pin
   */
  async togglePin(pin) {
    const d = this.dashboard;
    if (!d || this.pinning) return;
    this.pinning = true;
    this.status.classList.remove("ct-form__error");
    this.status.textContent = t("dashboard.pin.saving");
    this.redrawToolbar();
    try {
      if (pin) await api("PUT", `/dashboards/${d.id}/pin`, { project: this.projectId });
      else await api("DELETE", `/dashboards/${d.id}/pin?project=${this.projectId}`);
      forgetNav();
      this.nav = await loadNav(this.projectId).catch(() => this.nav);
      this.status.textContent = "";
      showMessage(pin ? t("dashboard.pin.done", { name: d.name }) : t("dashboard.pin.undone", { name: d.name }));
    } catch (e) {
      this.status.textContent = errorText(e);
      this.status.classList.add("ct-form__error");
    } finally {
      this.pinning = false;
      if (this.isConnected) this.redrawToolbar();
    }
  }

  /** The pin button for the open dashboard, or null where it does not apply. */
  pinButton() {
    const d = this.dashboard;
    if (!d || !this.nav?.canManage || d.visibility === "private" || d.context) return null;
    const pin = this.nav.pins.find((p) => p.id === d.id);
    // Pinned for every project: changed in "Pages…" (every project).
    if (pin && pin.project === null) return null;
    return h(
      "button",
      { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", disabled: this.pinning, onclick: () => void this.togglePin(!pin) },
      icon(pin ? "x" : "plus"),
      pin ? t("dashboard.pin.remove") : t("dashboard.pin.add"),
    );
  }

  /**
   * "Pages…": this project's pins and landing dashboards; `every`: those of every project (studio-wide managers).
   * @param {boolean} [every]
   */
  openPages(every = false) {
    void openPagesDialog({
      scope: "project",
      place: every ? null : this.projectId,
      project: this.projectId,
      dashboards: this.dashboards,
      status: this.status,
      onSaved: () => this.isConnected && this.reload(),
      onOtherPlace: () => this.openPages(!every),
    });
  }

  /** A new, empty dashboard in this project. */
  newDashboard() {
    void openDashboardSettings({ types: this.contextTypes(), scope: "project", project: this.projectId, roles: this.roles });
  }

  /** The page as it is now, as a new dashboard of the reader's own (a copy: the page itself does not change). */
  copyPage() {
    void openDashboardSettings({ types: this.contextTypes(), scope: "project", project: this.projectId, roles: this.roles, widgets: copyWidgets(this.widgets), title: t("dashboard.copy") });
  }

  /** @override */
  actions() {
    const d = this.dashboard;
    const own = !d && editableWidgets(this.ui, this.projectId).own;
    return [
      this.pinButton(),
      this.nav?.canManage ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", onclick: () => this.openPages() }, t("dashboard.pages.open")) : null,
      own && this.isAdmin ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", onclick: () => this.useStudioList() }, t("chart.studio")) : null,
      this.widgets.length ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", onclick: () => this.copyPage() }, t("dashboard.copy")) : null,
      d?.editable
        ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", onclick: () => void openDashboardSettings({ types: this.contextTypes(), scope: "project", project: this.projectId, roles: this.roles, dashboard: d }) }, t("dashboard.settings"))
        : null,
      d?.editable ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__desktop", onclick: () => deleteDashboard(d, this.projectId) }, t("dashboard.delete")) : null,
    ];
  }

  /** The list as stored now: a stored copy may miss another person's change. @override */
  async freshWidgets() {
    if (this.dashboard) return this.freshTabWidgets();
    const settings = /** @type {Record<string, unknown>} */ ((await api("GET", "/ui-settings")).settings ?? {});
    return editableWidgets(settings, this.projectId).widgets;
  }

  /**
   * Saves the list: a dashboard's definition (with its version, so a newer save is not overwritten), or the project's
   * own overview list (`null`: the studio's again), then draws the page from it.
   * @param {Widget[] | null} widgets
   * @override
   */
  async saveWidgets(widgets) {
    if (this.dashboard) return this.saveTabWidgets(widgets ?? []);
    await api("PUT", `/projects/${this.projectId}/overview`, { widgets });
    if (this.isConnected) this.reload();
  }

  /** Back to the studio's overview: the project's own list is dropped. */
  useStudioList() {
    void confirmAction(t("chart.studio"), t("chart.studioText"), t("chart.studioSubmit"), async () => {
      await this.saveWidgets(null);
      showMessage(t("chart.studioDone"));
    });
  }

  /**
   * No overview and no dashboards: the first tab of the project bar, as before the overview existed.
   * @param {Schema} schema
   * @param {Record<string, unknown>} ui
   */
  enterFirstTab(schema, ui) {
    const id = this.projectId;
    const first = landingType(schema.entityTypes, projectNavOf(ui));
    const notes = notesOf(schema);
    if (first) navigate(notes && first === notes.type.key ? `/projects/${id}/notes` : `/projects/${id}/${first}`, { replace: true });
    else
      render(
        this,
        h("p", { class: "ct-muted" }, t("project.noTypes")),
        // With nothing switched on, the way to switch something on.
        currentUser()?.isAdmin ? h("p", { class: "ct-project__actions" }, h("a", { class: "ct-button", href: `/admin/projects/${id}` }, t("admin.projectSettings"))) : null,
      );
  }
}
