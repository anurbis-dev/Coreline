// A page of widgets (ADR-0062, ADR-0074): the project overview and the dashboards share it. Its widgets are data; all
// of them load in one `read-many` request, each card links into the grid with its filter, and changes to the types
// they read refresh them (rule 5: `aggregates_stale`, no polling). Widgets sit on a 12-column grid by their places;
// whoever may change the page moves and resizes them in edit mode (desktop), and a phone stacks them in one column.
// Subclasses say where the widgets come from and how a changed list is saved.

import { byLabel } from "../lib/automation.js";
import { locale, t, tOptional } from "../i18n/index.js";
import { api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { formatValue } from "../lib/format.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { notesOf } from "../lib/notes.js";
import {
  BAR_LIMIT,
  PIE_SLICES,
  SERIES_LIMIT,
  areaPath,
  arrange,
  barLayout,
  burnSeries,
  chartMatrix,
  chartShape,
  chartSpec,
  colorOf,
  kpiValue,
  linePath,
  lineSeries,
  newKey,
  pivotTable,
  pointFilter,
  readBodyOf,
  valueKey,
} from "../lib/charts.js";
import { compact, dragCells, keyMove, layoutOf, moveTo, readingOrder, withPlaces } from "../lib/dashboard-layout.js";
import { FormError, confirmAction, openForm } from "../lib/form.js";
import { MAX_WIDGETS, breakdownParts, drawable, gridHref, progressRows, readManyBody, recordHref, staleWidgets, watchedTypes } from "../lib/overview.js";
import { realtime } from "../lib/realtime.js";
import { choicesOf, entityType } from "../lib/schema.js";
import { fitsEditor } from "../lib/widget-editor.js";
import { noteBlocks } from "../lib/note-markdown.js";
import { applyRowChanges, cellValue, rowsSpec, viewHref } from "../lib/view-widget.js";
import { resolvePath } from "../lib/field-paths.js";
import { loadUiSettings, tasksModelOf, workloadModelOf } from "../lib/ui-settings.js";
import { HEAT_PEOPLE, cellLevel, workloadHref } from "../lib/workload.js";
import { openWorkloadCell } from "./workload-cell.js";
import { openWidgetEditor } from "./widget-editor.js";
import { openMenu } from "../ui/popover.js";
import { isInPlaceGrid, isRowSource, linkedReadBody, sourceGrouping, webPageState } from "/shared/widgets.ts";
import { reviewField, reviewPath, shownFields, webFieldKeys, webFrame } from "../lib/page-widgets.js";
import { appendPage, gridCell, gridColumns, groupLines, liveSpec, readFilter, refreshLimit } from "../lib/grid-widget.js";
import { editField, fieldView, isEditable } from "../ui/fields.js";
import { saveField } from "../lib/save.js";
import { choose, fieldLookup, isPageSource, parseSelection, withSelection } from "../lib/linked-widgets.js";
import { replaceAddress } from "../lib/router.js";
import { tabParam, tabSearch } from "../lib/dashboards.js";
import { addTab, moveTab, moveWidgetToTab, openTab, removeTab, renameTab, tabsOf, withTabWidgets, MAX_TAB_WIDGETS, TabEditError } from "/shared/dashboard-tabs.ts";
import { icon } from "../ui/icons.js";
import { scrubAttrs } from "../ui/scrub.js";

/**
 * @typedef {import("../lib/overview.js").Widget} Widget
 * @typedef {import("../lib/overview.js").ReadResult} ReadResult
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/dashboard-layout.js").Place} Place
 */

/** Field types drawn as numbers, right-aligned in a grid widget. */
const NUMERIC = new Set(["number", "percent", "duration", "currency", "timecode"]);

/** Changes arriving in a burst refresh the widgets at most this often. */
const REFRESH_MS = 1500;
/** Below this a refresh is not shown as one: no "Updating…" that blinks (docs/ui-states.md, rule 9). */
const QUIET_MS = 300;

export class DashboardPage extends HTMLElement {
  /** @type {Record<string, string | undefined>} */
  params = {};
  /** The dashboard shown; null on the overview. @type {import("../lib/dashboards.js").Dashboard | null} */
  dashboard = null;
  /** The dashboard's open tab (ADR-0103 slice 3), or null without tabs. @type {string | null} */
  openTabKey = null;
  /** @type {Schema | null} */
  schema = null;
  /** The widgets drawn: those whose display this client knows. @type {Widget[]} */
  widgets = [];
  /** Every place on the grid, by widget key. @type {Map<string, Place>} */
  places = new Map();
  /** In edit mode: the places being arranged, and the widgets removed so far (saved together). @type {Map<string, Place> | null} */
  editPlaces = null;
  /** @type {Set<string>} */
  removed = new Set();
  saving = false;
  /** True while the editor's preview is drawn: the card is not one of the page's. */
  previewing = false;
  /** The widget being dragged, whose card is not redrawn until the drop. @type {string | null} */
  dragging = null;
  /** @type {HTMLElement | null} */
  gridEl = null;
  /** Counts page draws, so a load answering for an earlier one is dropped. */
  generation = 0;
  /** @type {Map<string, ReadResult>} */
  results = new Map();
  /** The day (in the read's zone) each answer was read on: a KPI's "this period" is that day's (ADR-0074). @type {Map<string, string>} */
  readDays = new Map();
  /** Checks for a new day, when KPIs over a date bucket read their periods again. @type {ReturnType<typeof setInterval> | undefined} */
  dayTimer = undefined;
  /** @type {Map<string, HTMLElement>} */
  cards = new Map();
  /** @type {Array<() => void>} */
  unwatch = [];
  /** The workload and task models, for a heatmap's cells (ADR-0074), once read. @type {{ model: import("../lib/ui-settings.js").WorkloadModel, tasks: import("../lib/ui-settings.js").TasksModel } | null} */
  workloadModels = null;
  /** The task and booking types a heatmap sums: their changes refresh it. @type {string[]} */
  workloadTypes = [];
  /** Grid widgets' live rows (ADR-0074): one subscription per widget to its shown rows, by key. @type {Map<string, { spec: string, stop: () => void }>} */
  rowSubs = new Map();
  /** In-place grids' paging (ADR-0103 slice 2): a page being read, or why the last one failed, by widget key. @type {Map<string, { loading: boolean, error: string | null, full: boolean }>} */
  paging = new Map();
  /** The grid widget whose cell editor is open: it is not redrawn under the editor; a change meanwhile waits. @type {string | null} */
  cellEditing = null;
  /** Grid widgets with a cell being saved: drawn again once the save answers. @type {Set<string>} */
  cellSaving = new Set();
  /** Grid widgets whose redraw waits for a cell editor to close. @type {Set<string>} */
  pendingDraws = new Set();
  /** Widget keys waiting for a refresh. */
  stale = new Set();
  /** The sources' selections (ADR-0103), by source key; kept in the address (`?sel=key:value`). @type {Record<string, unknown>} */
  selection = {};
  /** The reader's fields, for followers' conditions. @type {import("/shared/widgets.ts").FieldLookup} */
  lookup = () => undefined;
  /** A selection changed while a load ran: the followers load right after it, not after the refresh delay. */
  loadNext = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  timer = undefined;
  loading = false;
  status = h("span", { class: "ct-overview__status ct-muted", role: "status", "aria-live": "polite" });
  /** The notes type, whose records open on the notes pages (ADR-0027). @type {string | null} */
  notesType = null;
  /** The studio's allow-list of hosts web page widgets frame (ADR-0103 slice 4), once read; null until then. @type {string[] | null} */
  embedHosts = null;
  /** Whether reading the allow-list failed (said on the web page cards, with Retry). */
  embedHostsFailed = false;
  /** Records whose fields a web page's address reads (`{record.code}`), by "type:id". @type {Map<string, { state: "loading" | "ok" | "gone" | "failed", fields: Record<string, unknown> }>} */
  webRecords = new Map();
  /** Origins this page's CSP refused to frame (allowed after the page opened): reloading shows them. @type {Set<string>} */
  blockedFrames = new Set();
  onFrameBlocked = (/** @type {SecurityPolicyViolationEvent} */ e) => {
    if (!/^(frame|child)-src/.test(e.effectiveDirective || e.violatedDirective || "")) return;
    try {
      this.blockedFrames.add(new URL(e.blockedURI).origin);
    } catch {
      return;
    }
    this.redrawWeb();
  };
  /** Cards drawn with a link name still unknown: only they are redrawn when names arrive. */
  waitingNames = new Set();
  /** The card being drawn, for `waitingNames`. @type {string | null} */
  drawing = null;
  onNames = () => {
    this.setTitle();
    const keys = [...this.waitingNames];
    this.waitingNames.clear();
    for (const w of this.widgets) if (keys.includes(w.key)) this.draw(w);
  };

  /** The project the page reads in; null on the studio's page. @returns {number | null} */
  get projectId() {
    return null;
  }

  /** Whether the reader may change this page's widgets. */
  get canEdit() {
    return false;
  }

  /** The record the page is about (a record page's dashboard tab, ADR-0103), or null. @returns {{ type: string, id: number } | null} */
  get pageRecord() {
    return null;
  }

  /** The page's heading. */
  pageTitle() {
    return t("overview.title");
  }

  /** The page's header above the toolbar (a project's cover, ADR-0078). @returns {HTMLElement | null} */
  cover() {
    return null;
  }

  /** Elements above the widgets, under the toolbar: the dashboards' tabs. @returns {HTMLElement | null} */
  tabs() {
    return null;
  }

  /** More buttons of the toolbar, shown outside edit mode. @returns {(HTMLElement | null)[]} */
  actions() {
    return [];
  }

  /** What the page shows with no widgets. */
  emptyText() {
    return t("dashboard.noWidgets");
  }

  /** The widget list as stored now, every widget included (displays this client does not draw too). @returns {Promise<Widget[]>} */
  async freshWidgets() {
    return this.widgets;
  }

  /**
   * Saves the page's widget list and draws the page again.
   * @param {Widget[]} _widgets
   */
  async saveWidgets(_widgets) {}

  /** The dashboard as stored now, read again (subclasses say from where). @returns {Promise<import("../lib/dashboards.js").Dashboard>} */
  async fetchDashboard() {
    throw new Error("no dashboard");
  }

  /**
   * Saves a dashboard's whole definition with its version (a newer save is refused, 409), then draws the page again.
   * @param {import("../lib/dashboards.js").DashboardDefinition} definition
   */
  async saveDefinition(definition) {
    const d = this.dashboard;
    if (!d) return;
    await api("PATCH", `/dashboards/${d.id}`, { definition, version: d.version });
    if (this.isConnected) this.reload();
  }

  /**
   * Draws a dashboard's open tab (ADR-0103 slice 3): the one the address names, else the first; only its widgets are
   * read and watched.
   * @param {Schema} schema
   * @param {import("../lib/dashboards.js").Dashboard} d
   */
  startDashboard(schema, d) {
    const open = openTab(d.definition, tabParam(location.search));
    this.openTabKey = open.tab?.key ?? null;
    this.start(schema, drawable(open.widgets));
  }

  /** The open tab's widgets as stored now. */
  async freshTabWidgets() {
    const d = await this.fetchDashboard();
    this.dashboard = d;
    return openTab(d.definition, this.openTabKey).widgets;
  }

  /**
   * Saves the open tab's widgets; the other tabs keep theirs.
   * @param {Widget[]} widgets
   */
  async saveTabWidgets(widgets) {
    const d = this.dashboard;
    if (!d) return;
    await this.saveDefinition(withTabWidgets(d.definition, this.openTabKey, widgets));
  }

  /**
   * Opens another tab in place: the address names it (its selections cleared), the old tab's reads and subscriptions
   * stop, and only the new tab's widgets are read.
   * @param {string} key
   */
  switchTab(key) {
    const d = this.dashboard;
    if (!d || key === this.openTabKey || this.editPlaces) return;
    replaceAddress(`${location.pathname}${tabSearch(location.search, key)}${location.hash}`);
    const schema = this.schema;
    this.disconnectedCallback();
    this.results.clear();
    this.paging.clear();
    this.readDays.clear();
    this.cards.clear();
    this.waitingNames.clear();
    if (schema) this.startDashboard(schema, d);
  }

  /**
   * Changes the tab list on the dashboard as stored now and saves it; a refusal is said on the status line.
   * @param {(d: import("../lib/dashboards.js").DashboardDefinition) => import("../lib/dashboards.js").DashboardDefinition} change
   * @param {string | null} [open] the tab to open after the save
   */
  async editTabs(change, open) {
    try {
      const d = await this.fetchDashboard();
      this.dashboard = d;
      const next = change(d.definition);
      if (open !== undefined) replaceAddress(`${location.pathname}${tabSearch(location.search, open)}${location.hash}`);
      await this.saveDefinition(next);
    } catch (e) {
      this.status.textContent = e instanceof TabEditError || e instanceof FormError ? e.message : t(errorMessageKey(e));
      this.status.classList.add("ct-form__error");
    }
  }

  /** Asks for a name, then adds a tab at the end and opens it (the first one also turns the widgets so far into a tab). */
  addTabDialog() {
    void openForm({
      title: t("dashboard.tab.add"),
      submitLabel: t("dashboard.tab.addSubmit"),
      fields: [{ key: "title", label: t("dashboard.tab.title"), type: "text", required: true, value: "" }],
      submit: async (v) => {
        const d = await this.fetchDashboard();
        this.dashboard = d;
        let added;
        try {
          added = addTab(d.definition, String(v.title), t("dashboard.tab.first"));
        } catch (e) {
          throw new FormError(e instanceof TabEditError ? e.message : String(e));
        }
        replaceAddress(`${location.pathname}${tabSearch(location.search, added.key)}${location.hash}`);
        await this.saveDefinition(added.definition);
      },
    });
  }

  /**
   * A tab's menu (owner or administrator, desktop): rename, move left or right, delete.
   * @param {Element} anchor
   * @param {import("/shared/dashboard-tabs.ts").DashboardTab} tab
   */
  tabMenu(anchor, tab) {
    const tabs = tabsOf(this.dashboard?.definition);
    const i = tabs.findIndex((x) => x.key === tab.key);
    void openMenu({
      anchor,
      align: "start",
      items: [
        {
          label: t("dashboard.tab.rename"),
          onSelect: () =>
            void openForm({
              title: t("dashboard.tab.rename"),
              fields: [{ key: "title", label: t("dashboard.tab.title"), type: "text", required: true, value: tab.title }],
              submit: async (v) => {
                const d = await this.fetchDashboard();
                this.dashboard = d;
                let next;
                try {
                  next = renameTab(d.definition, tab.key, String(v.title));
                } catch (e) {
                  throw new FormError(e instanceof TabEditError ? e.message : String(e));
                }
                await this.saveDefinition(next);
              },
            }),
        },
        ...(i > 0 ? [{ label: t("dashboard.tab.left"), onSelect: () => void this.editTabs((d) => moveTab(d, tab.key, -1)) }] : []),
        ...(i < tabs.length - 1 ? [{ label: t("dashboard.tab.right"), onSelect: () => void this.editTabs((d) => moveTab(d, tab.key, 1)) }] : []),
        {
          label: t("dashboard.tab.delete"),
          danger: true,
          onSelect: () => {
            const go = () => this.editTabs((d) => removeTab(d, tab.key), null);
            if (!tab.widgets.length) return void go();
            void confirmAction(t("dashboard.tab.deleteNamed", { title: tab.title }), t("dashboard.tab.deleteText", { title: tab.title, count: tab.widgets.length }), t("dashboard.tab.deleteSubmit"), go);
          },
        },
      ],
    });
  }

  /**
   * The row of a dashboard's own tabs (ADR-0103 slice 3), under the dashboards' row: links that keep the address,
   * switched in place; for the owner or an administrator on a desktop, each open tab's menu and "Add tab".
   * @returns {HTMLElement | null}
   */
  pageTabRow() {
    const d = this.dashboard;
    if (!d) return null;
    const tabs = tabsOf(d.definition);
    const editable = d.editable && !this.editPlaces;
    if (!tabs.length) return editable && this.widgets.length ? h("div", { class: "ct-dash__pagetabs ct-dash__desktop" }, this.addTabButton()) : null;
    return h(
      "nav",
      { class: "ct-dash__pagetabs", "aria-label": t("dashboard.tab.row") },
      ...tabs.map((tab) => {
        const active = tab.key === this.openTabKey;
        // While a layout is arranged, the other tabs wait: saving or cancelling comes first.
        if (this.editPlaces) return h("span", { class: `ct-dash__pagetab${active ? " ct-dash__pagetab--active" : ""}` }, h("span", { class: "ct-dash__pagetab-link", "aria-disabled": active ? null : "true" }, tab.title));
        return h(
          "span",
          { class: `ct-dash__pagetab${active ? " ct-dash__pagetab--active" : ""}` },
          h(
            "a",
            {
              href: `${location.pathname}${tabSearch(location.search, tab.key)}`,
              class: "ct-dash__pagetab-link",
              ...(active ? { "aria-current": "page" } : {}),
              onclick: (/** @type {Event} */ ev) => {
                const e = /** @type {MouseEvent} */ (ev);
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                e.preventDefault();
                e.stopPropagation();
                this.switchTab(tab.key);
              },
            },
            tab.title,
          ),
          active && editable
            ? h(
                "button",
                { type: "button", class: "ct-tool ct-dash__pagetab-menu ct-dash__desktop", title: t("dashboard.tab.menu", { title: tab.title }), "aria-label": t("dashboard.tab.menu", { title: tab.title }), onclick: (e) => this.tabMenu(/** @type {Element} */ (e.currentTarget), tab) },
                icon("more"),
              )
            : null,
        );
      }),
      editable && tabs.length < 10 ? this.addTabButton() : null,
    );
  }

  addTabButton() {
    return h("button", { type: "button", class: "ct-tool ct-dash__new ct-dash__desktop", title: t("dashboard.tab.add"), "aria-label": t("dashboard.tab.add"), onclick: () => this.addTabDialog() }, icon("plus"));
  }

  /**
   * Moves a widget to another tab of the dashboard, after that tab's widgets; a follow that would cross tabs is
   * dropped (said first).
   * @param {Widget} w
   * @param {import("/shared/dashboard-tabs.ts").DashboardTab} to
   */
  moveWidget(w, to) {
    const crossing = this.widgets.filter((x) => (x.key === w.key && x.follow) || x.follow?.source === w.key);
    const go = () => this.editTabs((d) => moveWidgetToTab(d, w.key, to.key).definition);
    if (!crossing.length) return void go();
    void confirmAction(
      t("dashboard.tab.moveWidget", { title: to.title }),
      t("dashboard.tab.moveUnlinks", { names: crossing.map((x) => this.titleOf(x)).join(", ") }),
      t("dashboard.tab.moveSubmit"),
      go,
    );
  }

  /** Loads the page; subclasses say from where. */
  connectedCallback() {}

  disconnectedCallback() {
    // Answers of loads still running belong to the page drawn before: they are dropped.
    this.generation++;
    this.loading = false;
    for (const stop of this.unwatch) stop();
    this.unwatch = [];
    for (const sub of this.rowSubs.values()) sub.stop();
    this.rowSubs.clear();
    this.stale.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    clearInterval(this.dayTimer);
    this.dayTimer = undefined;
    this.editPlaces = null;
    this.removed.clear();
    links.removeEventListener(NAMES_EVENT, this.onNames);
    document.removeEventListener("securitypolicyviolation", /** @type {EventListener} */ (this.onFrameBlocked));
  }

  /** Draws the page again from fresh data, after this client changed it. */
  reload() {
    this.disconnectedCallback();
    this.results.clear();
    this.paging.clear();
    this.readDays.clear();
    this.cards.clear();
    this.waitingNames.clear();
    this.connectedCallback();
  }

  /** A failure to load the page itself: what happened, and Try again. @param {unknown} e */
  pageFailure(e) {
    render(
      this,
      h(
        "p",
        { class: "ct-page__loading ct-form__error", role: "alert" },
        t(errorMessageKey(e)),
        " ",
        h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => this.isConnected && this.reload() }, t("overview.retry")),
      ),
    );
  }

  /**
   * The record types a dashboard of this page may be about (ADR-0103): a project page's project types, the studio's
   * studio-wide types (their record pages read the studio's dashboards).
   */
  contextTypes() {
    const studio = this.projectId === null;
    return (this.schema?.entityTypes ?? []).filter((x) => x.enabled !== false && x.projectScoped !== studio && x.key !== "project").map((x) => ({ key: x.key, label: x.label }));
  }

  /** The types a chart can count on this page: the project's (or, on the studio's page, every project type). */
  chartTypes() {
    return (this.schema?.entityTypes ?? []).filter((x) => x.projectScoped && x.enabled !== false);
  }

  /** The types a grid widget may list (ADR-0103 slice 2): every type the reader may see, studio-wide ones too. */
  gridTypes() {
    return (this.schema?.entityTypes ?? []).filter((x) => x.enabled !== false);
  }

  /** The widget editor for a new chart, added to the page's list. */
  addChart() {
    openWidgetEditor(this, null);
  }

  /**
   * The widget editor for one of the page's widgets (from its card menu).
   * @param {Widget} w
   */
  editWidget(w) {
    openWidgetEditor(this, w);
  }

  /**
   * A copy of a widget, placed after the others.
   * @param {Widget} w
   */
  async duplicateWidget(w) {
    try {
      const widgets = await this.freshWidgets();
      if (widgets.length >= MAX_WIDGETS) throw new FormError(t("dashboard.tooMany"));
      const stored = widgets.find((x) => x.key === w.key) ?? w;
      const { grid: _grid, ...copy } = structuredClone(stored);
      await this.saveWidgets([...widgets, { ...copy, key: newKey(widgets, w.key) }]);
    } catch (e) {
      this.status.textContent = e instanceof FormError ? e.message : t(errorMessageKey(e));
      this.status.classList.add("ct-form__error");
    }
  }

  /**
   * Removes one widget after a confirmation, from the list as stored now.
   * @param {Widget} w
   */
  deleteWidget(w) {
    const title = this.titleOf(w);
    void confirmAction(t("dashboard.removeNamed", { title }), t("dashboard.removeText", { title }), t("dashboard.removeSubmit"), async () => {
      const widgets = await this.freshWidgets();
      await this.saveWidgets(widgets.filter((x) => x.key !== w.key));
    });
  }

  /**
   * A card's menu: edit (charts), duplicate, remove.
   * @param {Element} anchor
   * @param {Widget} w
   */
  widgetMenu(anchor, w) {
    void openMenu({
      anchor,
      align: "end",
      items: [
        ...(fitsEditor(w, (this.schema && w.type && entityType(this.schema, String(w.body.type ?? w.type))?.fields) || []) ? [{ label: t("widgetEditor.edit"), onSelect: () => this.editWidget(w) }] : []),
        { label: t("dashboard.duplicate"), onSelect: () => void this.duplicateWidget(w) },
        // Tabs (ADR-0103 slice 3): to another tab with room.
        ...tabsOf(this.dashboard?.definition)
          .filter((x) => x.key !== this.openTabKey)
          .map((x) => ({ label: t("dashboard.tab.moveTo", { title: x.title }), disabled: x.widgets.length >= MAX_TAB_WIDGETS, onSelect: () => this.moveWidget(w, x) })),
        { label: t("dashboard.remove"), danger: true, onSelect: () => this.deleteWidget(w) },
      ],
    });
  }

  /**
   * Draws a widget into a card outside the page (the editor's preview) with the page's own renderer.
   * @param {HTMLElement} card
   * @param {Widget} w
   * @param {any} body
   */
  drawPreview(card, w, body) {
    card.className = `ct-overview__card ct-dash__card ct-overview__card--${w.display} ct-widget-editor__card`;
    this.previewing = true;
    try {
      this.drawBody(w, card, body);
    } finally {
      this.previewing = false;
    }
  }

  /** Edit mode: widgets are moved, resized and removed here, then saved together (one change in the journal). */
  startEdit() {
    if (!this.canEdit || this.editPlaces) return;
    this.editPlaces = new Map(this.places);
    this.removed.clear();
    this.redraw();
  }

  cancelEdit() {
    this.editPlaces = null;
    this.removed.clear();
    this.redraw();
  }

  /** Saves the arranged places and removals onto the list as stored now (another person's new widget is kept). */
  async saveEdit() {
    const places = this.editPlaces;
    if (!places || this.saving) return;
    this.saving = true;
    this.redrawToolbar();
    try {
      const fresh = (await this.freshWidgets()).filter((w) => !this.removed.has(w.key));
      // Widgets this page arranged get their places; others (added meanwhile, or not drawn here) go after them.
      const arranged = withPlaces(
        fresh.filter((w) => places.has(w.key)),
        places,
      );
      await this.saveWidgets([...arranged, ...fresh.filter((w) => !places.has(w.key))]);
    } catch (e) {
      this.status.textContent = t(errorMessageKey(e));
      this.status.classList.add("ct-form__error");
    } finally {
      this.saving = false;
      if (this.isConnected) this.redrawToolbar();
    }
  }

  /** @param {Widget} w */
  removeWidget(w) {
    if (!this.editPlaces) return;
    this.removed.add(w.key);
    this.editPlaces.delete(w.key);
    this.editPlaces = compact(this.editPlaces);
    this.cards.get(w.key)?.remove();
    this.applyPlaces();
    this.redrawToolbar();
  }

  /** The toolbar's buttons: Edit layout and the subclass's actions, or Save and Cancel while editing. */
  toolbarButtons() {
    if (this.editPlaces)
      return [
        h("button", { type: "button", class: "ct-button ct-button--quiet", disabled: this.saving, onclick: () => this.cancelEdit() }, t("dashboard.cancel")),
        h("button", { type: "button", class: "ct-button ct-button--primary", disabled: this.saving, onclick: () => void this.saveEdit() }, this.saving ? t("dashboard.saving") : t("dashboard.save")),
      ];
    return [
      ...this.actions(),
      this.canEdit && this.widgets.length
        ? h("button", { type: "button", class: "ct-button ct-button--quiet ct-dash__edit", onclick: () => this.startEdit() }, icon("layout"), t("dashboard.edit"))
        : null,
      this.canEdit ? h("button", { type: "button", class: "ct-button ct-dash__desktop", onclick: () => this.addChart() }, icon("plus"), t("widgetEditor.addButton")) : null,
    ];
  }

  toolbar = h("div", { class: "ct-toolbar__right" });

  redrawToolbar() {
    render(this.toolbar, ...this.toolbarButtons());
  }

  /**
   * Draws the page: toolbar, tabs, and the widgets on the grid.
   * @param {Schema} schema
   * @param {Widget[]} widgets
   */
  start(schema, widgets) {
    this.schema = schema;
    this.widgets = widgets;
    this.places = layoutOf(widgets);
    links.setTypes(schema.entityTypes);
    links.addEventListener(NAMES_EVENT, this.onNames);
    this.notesType = notesOf(schema)?.type.key ?? null;
    this.lookup = fieldLookup(schema);
    this.selection = parseSelection(location.search, widgets);
    this.setTitle();
    this.redraw();
    if (widgets.some((w) => w.read !== "none")) void this.load(widgets.map((w) => w.key));
    this.watch();
    if (widgets.some((w) => w.read === "workload")) void this.loadWorkloadModels();
  }

  /**
   * The workload model a heatmap needs: which types to watch (tasks, bookings) and how a cell's tasks open. The cards
   * draw without it; it only adds the watch and the cell popover.
   */
  async loadWorkloadModels() {
    const generation = this.generation;
    try {
      const ui = await loadUiSettings();
      if (!this.isConnected || generation !== this.generation) return;
      const model = workloadModelOf(ui);
      const tasks = tasksModelOf(ui);
      this.workloadModels = model && tasks ? { model, tasks } : null;
      this.workloadTypes = model && tasks ? [tasks.type, ...(model.bookings?.type ? [model.bookings.type] : [])] : [];
      // Watch the new types too: the subscriptions are made again.
      for (const stop of this.unwatch) stop();
      this.unwatch = [];
      this.watch();
    } catch {
      // Without the settings a heatmap still draws; it refreshes with the page and its cells do not open.
    }
  }

  /** Draws the page around the cards; answers already known are drawn again at once, nothing is loaded. */
  redraw() {
    const places = this.editPlaces ?? this.places;
    const shown = readingOrder(
      this.widgets.filter((w) => !this.removed.has(w.key)),
      places,
    );
    const grid = h("div", { class: `ct-dash__grid${this.editPlaces ? " ct-dash__grid--editing" : ""}` });
    this.gridEl = grid;
    for (const w of shown) {
      let card = this.cards.get(w.key);
      if (!card) {
        card = h("section", { class: `ct-overview__card ct-dash__card ct-overview__card--${w.display}`, "aria-busy": "true" });
        this.cards.set(w.key, card);
      }
      grid.append(card);
    }
    this.redrawToolbar();
    render(
      this,
      this.cover(),
      h("div", { class: "ct-toolbar" }, h("div", { class: "ct-toolbar__left" }, h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, this.pageTitle()), this.status), this.toolbar),
      this.tabs(),
      this.editPlaces ? h("p", { class: "ct-muted ct-dash__hint" }, t("dashboard.editHint")) : null,
      h("div", { class: "ct-overview" }, shown.length ? grid : h("p", { class: "ct-muted" }, this.emptyText())),
    );
    this.applyPlaces();
    this.drawAll();
  }

  /** Puts every card at its place (CSS variables, so a phone's one column can ignore them). */
  applyPlaces() {
    const places = this.editPlaces ?? this.places;
    for (const [key, card] of this.cards) {
      const p = places.get(key);
      if (!p) continue;
      card.style.setProperty("--ct-dash-x", String(p.x + 1));
      card.style.setProperty("--ct-dash-y", String(p.y + 1));
      card.style.setProperty("--ct-dash-w", String(p.w));
      card.style.setProperty("--ct-dash-h", String(p.h));
    }
  }

  /**
   * Starts moving or resizing a widget with the pointer, in edit mode. The grid's column and row sizes are measured
   * once; every move puts the widget on the cell under the pointer and packs the others around it.
   * @param {PointerEvent} e
   * @param {Widget} w
   * @param {"move" | "resize"} mode
   */
  dragStart(e, w, mode) {
    const places = this.editPlaces;
    const grid = this.gridEl;
    const start = places?.get(w.key);
    if (!places || !grid || !start || e.button !== 0) return;
    // A press on a link or button in the header does what it says.
    if (mode === "move" && /** @type {HTMLElement} */ (e.target).closest("a, button")) return;
    e.preventDefault();
    const style = getComputedStyle(grid);
    const gap = parseFloat(style.columnGap) || 0;
    const cell = { col: (grid.clientWidth - gap * 11) / 12 + gap, row: (parseFloat(style.gridAutoRows) || 80) + (parseFloat(style.rowGap) || 0) };
    const base = new Map(places);
    const card = this.cards.get(w.key);
    card?.classList.add("ct-dash__card--dragging");
    // The card is not redrawn while it is dragged (a refresh would replace the header under the pointer); the window
    // follows the pointer, so the drag ends even if it leaves the card.
    this.dragging = w.key;
    const move = (/** @type {PointerEvent} */ ev) => {
      const delta = { dx: ev.clientX - e.clientX, dy: ev.clientY - e.clientY };
      const place =
        mode === "move"
          ? { ...start, ...dragCells(start, delta, cell) }
          : (() => {
              const c = dragCells({ x: start.w, y: start.h }, delta, cell);
              return { ...start, w: c.x, h: c.y };
            })();
      this.editPlaces = moveTo(base, w.key, place);
      this.applyPlaces();
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      card?.classList.remove("ct-dash__card--dragging");
      this.dragging = null;
      // Dropped: nothing stays pinned, so a hole left above the widget closes.
      if (this.editPlaces) this.editPlaces = compact(this.editPlaces);
      this.applyPlaces();
      // An answer that arrived during the drag is drawn now.
      if (this.isConnected) this.draw(w);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  /**
   * Arrow keys move a focused widget in edit mode, Shift with arrows resizes it.
   * @param {KeyboardEvent} e
   * @param {Widget} w
   */
  keyEdit(e, w) {
    const p = this.editPlaces?.get(w.key);
    if (!p || e.target !== e.currentTarget) return;
    const next = keyMove(p, e.key, e.shiftKey);
    if (!next || !this.editPlaces) return;
    e.preventDefault();
    this.editPlaces = moveTo(this.editPlaces, w.key, next);
    this.applyPlaces();
    this.status.textContent = t("dashboard.placed", { title: this.titleOf(w), x: next.x + 1, y: next.y + 1, w: next.w, h: next.h });
  }

  /** The tab's title, with the project's name once it is known. */
  setTitle() {
    const id = this.projectId;
    const name = id === null ? null : links.name({ type: "project", id });
    document.title = `${this.pageTitle()} · ${name ?? t("app.name")}`;
  }

  /**
   * Loads some widgets (all at first) in one request; a known answer stays on screen while it is refreshed, and a card
   * is redrawn only when its answer changed (focus and pictures stay).
   * @param {string[]} keys
   */
  async load(keys) {
    if (this.loading) {
      for (const k of keys) this.stale.add(k);
      return;
    }
    const generation = this.generation;
    const first = this.results.size === 0;
    // Followers without the selection they need, and widgets about a record with none, read nothing and say why.
    /** @type {Map<string, Record<string, unknown>>} */
    const bodies = new Map();
    const list = this.widgets.filter((w) => {
      if (!keys.includes(w.key) || w.read === "none") return false;
      const r = this.readOf(w);
      if (r.ok) {
        // An in-place grid read again keeps the rows it holds (ADR-0103 slice 2), so "Show more" is not undone.
        const held = isInPlaceGrid(w) ? this.results.get(w.key)?.body?.records?.length : undefined;
        bodies.set(w.key, typeof held === "number" ? { ...r.body, limit: refreshLimit(held, Number(r.body.limit) || 0) } : r.body);
        return true;
      }
      const next = { status: -1, body: r };
      const before = this.results.get(w.key);
      this.results.set(w.key, next);
      if (JSON.stringify(before) !== JSON.stringify(next)) this.draw(w);
      return false;
    });
    if (!list.length) return;
    this.loading = true;
    const quiet = setTimeout(() => {
      if (!first) this.status.textContent = t("overview.updating");
    }, QUIET_MS);
    const days = new Map(list.map((w) => [w.key, localToday(zoneOf(w))]));
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const { results } = await api("POST", "/read-many", readManyBody(list, this.projectId, zone, bodies));
      if (!this.isConnected || generation !== this.generation) return;
      for (const w of list) {
        const r = results?.[w.key];
        const next = r && typeof r.status === "number" ? r : { status: 500, body: null };
        const before = this.results.get(w.key);
        const dayBefore = this.readDays.get(w.key);
        this.results.set(w.key, next);
        this.readDays.set(w.key, /** @type {string} */ (days.get(w.key)));
        if (!before || dayBefore !== days.get(w.key) || JSON.stringify(before) !== JSON.stringify(next)) this.draw(w);
      }
      this.status.textContent = "";
    } catch (e) {
      if (!this.isConnected || generation !== this.generation) return;
      // Cards with an answer keep it; cards still empty say what went wrong and offer to try again (status 0: the
      // request itself failed, kept so a redraw shows it again, not "Loading…").
      for (const w of list)
        if (!this.results.has(w.key) || this.results.get(w.key)?.status === 0) {
          this.results.set(w.key, { status: 0, body: { message: t(errorMessageKey(e)) } });
          this.draw(w);
        }
      this.status.textContent = first ? "" : t("overview.updateFailed");
    } finally {
      clearTimeout(quiet);
      if (generation === this.generation) {
        this.loading = false;
        if (this.isConnected && this.loadNext && this.stale.size) {
          this.loadNext = false;
          const next = [...this.stale];
          this.stale.clear();
          void this.load(next);
        } else if (this.isConnected && this.stale.size) this.schedule();
      }
    }
  }

  /**
   * One subscription per type the widgets read (and, for the activity feed, per project type), each to an empty view
   * that only asks for `aggregates_stale` about this project (`aggregates.project`): work in other projects does not
   * refresh it.
   */
  watch() {
    // A KPI over a date bucket counts "this period": when the day turns (the page left open overnight, a laptop
    // waking), its periods are read again, though nothing changed.
    // A workload heatmap starts at this week, which a new day may change.
    const periodic = this.widgets.filter((w) => (w.display === "kpi" && chartShape(w).groups[0]?.bucket) || w.display === "workload");
    clearInterval(this.dayTimer);
    this.dayTimer = periodic.length
      ? setInterval(() => {
          const turned = periodic.filter((w) => this.readDays.has(w.key) && this.readDays.get(w.key) !== localToday(zoneOf(w)));
          if (turned.length) this.markStale(turned.map((w) => w.key));
        }, 60_000)
      : undefined;
    for (const type of watchedTypes(this.widgets, this.schema?.entityTypes ?? [], this.workloadTypes)) {
      let first = true;
      const stop = realtime.subscribe({ type, filter: { field: "id", op: "is", value: 0 }, aggregates: this.projectId === null ? {} : { project: this.projectId } }, (msg) => {
        if (msg.t === "aggregates_stale") this.markStale(staleWidgets(this.widgets, type, this.workloadTypes));
        else if (msg.t === "view") {
          // The first view confirms the subscription; later ones follow a reconnect, when changes may have been missed.
          if (!first) this.markStale(staleWidgets(this.widgets, type, this.workloadTypes));
          first = false;
        }
      });
      this.unwatch.push(stop);
    }
  }

  /**
   * A widget's read on this page (ADR-0103): its source's selection and the page's record composed in by the shared
   * code, or what it waits for.
   * @param {Widget} w
   */
  readOf(w) {
    return linkedReadBody(/** @type {any} */ (w), { widgets: /** @type {any} */ (this.widgets), selection: this.selection, record: this.pageRecord, fieldOf: this.lookup });
  }

  /**
   * Chooses a value in a source (a row's id, a segment's value; the same again clears it): the address keeps it, the
   * source shows it, and the widgets following it read again ("Loading…" at once: their old answer was for another
   * selection).
   * @param {Widget} source
   * @param {unknown} value
   */
  select(source, value) {
    if (this.previewing) return;
    const { selection, changed } = choose(this.selection, this.widgets, source.key, value);
    this.selection = selection;
    replaceAddress(`${location.pathname}${withSelection(location.search, selection)}${location.hash}`);
    this.draw(source);
    for (const key of changed) {
      this.results.delete(key);
      this.paging.delete(key);
    }
    for (const w of this.widgets) if (changed.includes(w.key)) this.draw(w);
    if (!changed.length) return;
    if (this.loading) {
      for (const k of changed) this.stale.add(k);
      this.loadNext = true;
    } else void this.load(changed);
  }

  /**
   * Whether a value is the one chosen in a source.
   * @param {Widget} source
   * @param {unknown} value
   */
  picked(source, value) {
    return source.key in this.selection && JSON.stringify(this.selection[source.key]) === JSON.stringify(value);
  }

  /**
   * The words for a source's chosen value: a row's record name, a segment's label.
   * @param {Widget} source
   * @param {unknown} value
   */
  pickedText(source, value) {
    if (isRowSource(/** @type {any} */ (source))) {
      const name = source.type && typeof value === "number" ? links.name({ type: source.type, id: value }) : undefined;
      if (name === undefined && this.drawing) this.waitingNames.add(this.drawing);
      return name ?? `#${String(value)}`;
    }
    const g = sourceGrouping(/** @type {any} */ (source));
    if (g?.bucket && typeof value === "string") return formatDay(value);
    return this.label(this.fieldOf(/** @type {string | undefined} */ (source.body.type) ?? source.type, g?.field), value).text;
  }

  /**
   * A follower's chip in its header: what it is narrowed to, with a button that clears the selection.
   * @param {Widget} w
   */
  followChip(w) {
    const key = w.follow?.source;
    const source = key ? this.widgets.find((x) => x.key === key) : undefined;
    if (!source || !(source.key in this.selection) || this.previewing) return null;
    const text = this.pickedText(source, this.selection[source.key]);
    const typeLabel = (this.schema && source.type && entityType(this.schema, source.type)?.label) ?? source.type ?? "";
    return h(
      "span",
      { class: "ct-dash__follow ct-muted" },
      h("span", { class: "ct-dash__follow-text", title: t("linked.narrowed", { type: typeLabel, value: text }) }, t("linked.narrowed", { type: typeLabel, value: text })),
      h("button", { type: "button", class: "ct-tool ct-dash__follow-clear", title: t("linked.clear"), "aria-label": t("linked.clearNamed", { value: text }), onclick: () => this.select(source, undefined) }, icon("x")),
    );
  }

  /**
   * A widget that reads nothing yet: what it waits for (a selection in its source, the page's record).
   * @param {Widget} w
   * @param {{ wait: string, source?: string }} r
   */
  drawWaiting(w, r) {
    const card = this.cards.get(w.key);
    if (!card) return;
    card.removeAttribute("aria-busy");
    render(card, this.header(w), this.waitingLine(r));
  }

  /**
   * What a widget waits for, in words: the page's record, or a choice in its source (a row, a picture, a part).
   * @param {{ wait: string, source?: string }} r
   */
  waitingLine(r) {
    const source = r.source ? this.widgets.find((x) => x.key === r.source) : undefined;
    let text;
    if (r.wait === "record") {
      const type = /** @type {string | undefined} */ (this.contextType);
      text = t("linked.needsRecord", { type: (this.schema && type && entityType(this.schema, type)?.label) ?? type ?? "" });
    } else if (!source) text = t("linked.sourceGone");
    else text = t(source.display === "grid" ? "linked.chooseRow" : source.display === "strip" ? "linked.choosePicture" : "linked.choosePart", { source: this.titleOf(source) });
    return h("p", { class: "ct-muted ct-overview__state", role: "status" }, text);
  }

  /** The record type the page is about (a dashboard's `context`, ADR-0103), or null. @returns {string | null} */
  get contextType() {
    return null;
  }

  /** @param {string[]} keys */
  markStale(keys) {
    for (const k of keys) this.stale.add(k);
    this.schedule();
  }

  /**
   * Try again on a failed card: it shows "Loading…" at once, and loads now (or right after the load running).
   * @param {Widget} w
   */
  retry(w) {
    this.results.delete(w.key);
    this.paging.delete(w.key);
    this.draw(w);
    if (this.loading) this.stale.add(w.key);
    else void this.load([w.key]);
  }

  schedule() {
    if (this.timer !== undefined || !this.isConnected) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const keys = [...this.stale];
      this.stale.clear();
      if (keys.length) void this.load(keys);
    }, REFRESH_MS);
  }

  drawAll() {
    for (const w of this.widgets) this.draw(w);
  }

  /** @param {Widget} w */
  titleOf(w) {
    if (w.display === "note" && !w.title && !w.titleKey) return t("noteWidget.title");
    if (w.display === "workload" && !w.title && !w.titleKey) return t("workload.title");
    if (w.display === "web" && !w.title && !w.titleKey) return t("webWidget.title");
    if (w.display === "activity" && !w.title && !w.titleKey) return t("activityWidget.title");
    if (w.display === "fields" && !w.title && !w.titleKey && w.type) return (this.schema && entityType(this.schema, w.type)?.label) ?? w.type;
    return (w.titleKey ? tOptional(w.titleKey) : null) ?? w.title ?? (w.type ? (this.schema && entityType(this.schema, w.type)?.labelPlural) ?? w.type : w.key);
  }

  /**
   * A card's heading: the title, a link into the grid with the widget's filter when it names a type.
   * @param {Widget} w
   * @param {string | number | null} [count]
   */
  header(w, count = null) {
    const href = w.read === "view" ? this.viewLink(w) : w.read === "workload" ? workloadHref(this.projectId, readBodyOf(w)) : gridHref(w, this.projectId, { notesType: this.notesType });
    const title = this.titleOf(w);
    const preview = this.previewing;
    const editing = this.editPlaces !== null && !preview;
    // In edit mode the header moves the widget, the corner resizes it, and the card takes the arrow keys.
    const card = preview ? undefined : this.cards.get(w.key);
    if (card) {
      card.tabIndex = editing ? 0 : -1;
      card.onkeydown = editing ? (e) => this.keyEdit(e, w) : null;
      if (editing) card.setAttribute("aria-label", t("dashboard.widgetLabel", { title }));
      else card.removeAttribute("aria-label");
    }
    return h(
      "header",
      { class: `ct-overview__head${editing ? " ct-dash__handle" : ""}`, ...(editing ? { onpointerdown: /** @type {EventListener} */ ((e) => this.dragStart(/** @type {PointerEvent} */ (e), w, "move")) } : {}) },
      h("h2", { class: "ct-overview__title" }, href && !editing && !preview ? h("a", { href, class: "ct-overview__link" }, title) : title),
      count !== null ? h("span", { class: "ct-count ct-num" }, String(count)) : null,
      editing ? null : this.followChip(w),
      this.canEdit && !editing && !preview
        ? h(
            "button",
            {
              type: "button",
              class: "ct-tool ct-overview__menu ct-dash__desktop",
              title: t("dashboard.widgetMenu"),
              "aria-label": t("dashboard.widgetMenuNamed", { title }),
              "aria-haspopup": "menu",
              onclick: (/** @type {Event} */ e) => this.widgetMenu(/** @type {Element} */ (e.currentTarget), w),
            },
            icon("more"),
          )
        : null,
      editing
        ? h(
            "button",
            { type: "button", class: "ct-tool ct-overview__remove", title: t("dashboard.remove"), "aria-label": t("dashboard.removeNamed", { title }), onclick: () => this.removeWidget(w) },
            icon("x"),
          )
        : null,
      editing
        ? h("span", {
            class: "ct-dash__resize",
            title: t("dashboard.resize"),
            "aria-hidden": "true",
            onpointerdown: /** @type {EventListener} */ (
              (e) => {
                // The header around it would start a move too.
                e.stopPropagation();
                this.dragStart(/** @type {PointerEvent} */ (e), w, "resize");
              }
            ),
          })
        : null,
    );
  }

  /** @param {Widget} w */
  draw(w) {
    const card = this.cards.get(w.key);
    if (!card || this.dragging === w.key) return;
    if (this.cellEditing === w.key || this.cellSaving.has(w.key)) {
      this.pendingDraws.add(w.key);
      return;
    }
    if (w.read === "none") {
      card.removeAttribute("aria-busy");
      this.drawing = w.key;
      try {
        this.drawBody(w, card, null);
      } finally {
        this.drawing = null;
      }
      return;
    }
    const r = this.results.get(w.key);
    if (!r) {
      card.setAttribute("aria-busy", "true");
      render(card, this.header(w), h("p", { class: "ct-muted ct-overview__state", role: "status" }, t("app.loading")));
      return;
    }
    card.removeAttribute("aria-busy");
    if (r.status === -1) {
      this.drawWaiting(w, r.body);
      this.syncRows(w, null);
      return;
    }
    if (r.status !== 200) {
      // A grid widget's view: gone or no longer shared (404), or filtering by a field hidden from this reader (403).
      const view = w.read === "view" ? (r.status === 404 ? t("viewWidget.gone") : r.status === 403 ? t("viewWidget.forbidden") : null) : null;
      this.drawFailure(w, view ?? (r.status === 0 ? String(r.body?.message ?? t("overview.failed")) : r.status === 403 ? t("overview.forbidden") : t("overview.failed")), view === null);
      this.syncRows(w, null);
      return;
    }
    this.drawing = w.key;
    try {
      this.drawBody(w, card, r.body);
    } finally {
      this.drawing = null;
    }
    if (w.read === "view" || isInPlaceGrid(w) || w.display === "fields") this.syncRows(w, r.body);
  }

  /**
   * Keeps a grid widget's shown rows current by key (rule 5): a subscription to the view's filter narrowed to those
   * rows applies edits at once and drops rows that leave the view; rows entering it come with the page read again
   * after `aggregates_stale` (the page watches the view's type), which also moves the subscription to the new rows.
   * @param {Widget} w
   * @param {any} body the `view` read's answer, or null to stop
   */
  syncRows(w, body) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const spec = body ? (isInPlaceGrid(w) || w.display === "fields" ? this.inPlaceSpec(w, body, zone) : rowsSpec(body, zone)) : null;
    const key = spec ? JSON.stringify(spec) : "";
    const old = this.rowSubs.get(w.key);
    if (old?.spec === key) return;
    old?.stop();
    this.rowSubs.delete(w.key);
    if (!spec || !this.isConnected) return;
    const stop = realtime.subscribe(spec, (msg) => {
      if (msg.t === "delta") {
        const r = this.results.get(w.key);
        if (r?.status !== 200) return;
        const next = applyRowChanges(r.body, /** @type {any} */ (msg.changes));
        if (!next.changed) return;
        this.results.set(w.key, { status: 200, body: next.answer });
        this.draw(w);
        // A row left the view: the page is read again to fill its place.
        if (next.removed) this.markStale([w.key]);
      } else if (msg.t === "reload" || msg.t === "columns_stale") this.markStale([w.key]);
    });
    this.rowSubs.set(w.key, { spec: key, stop });
  }

  /**
   * An in-place grid's live subscription: the filter its read ran with (the follow condition and the record composed
   * in, the project narrowing a project-scoped type gets) cut to the rows held.
   * @param {Widget} w
   * @param {any} body the query's answer, with every row held
   * @param {string} zone
   */
  inPlaceSpec(w, body, zone) {
    const r = this.readOf(w);
    const type = typeof w.type === "string" ? w.type : null;
    if (!r.ok || !type || !Array.isArray(body?.records)) return null;
    const scoped = (this.schema && entityType(this.schema, type)?.projectScoped) ?? true;
    return liveSpec(type, readFilter(r.body, this.projectId, scoped), body.records, zone);
  }

  /**
   * @param {Widget} w
   * @param {HTMLElement} card
   * @param {any} body
   */
  drawBody(w, card, body) {
    switch (w.display) {
      case "progress":
        return render(card, ...this.progress(w, body));
      case "breakdown":
        return render(card, ...this.breakdown(w, body));
      case "list":
        return render(card, ...this.list(w, body));
      case "strip":
        return render(card, ...this.strip(w, body));
      case "activity":
        return render(card, ...this.activity(w, body));
      case "team":
        return render(card, ...this.team(w, body));
      case "bar":
        return render(card, ...this.barChart(w, body));
      case "pie":
        return render(card, ...this.pieChart(w, body));
      case "line":
        return render(card, ...this.lineChart(w, body));
      case "kpi":
        return render(card, ...this.kpi(w, body));
      case "pivot":
        return render(card, ...this.pivot(w, body));
      case "burnup":
      case "burndown":
        return render(card, ...this.burnChart(w, body));
      case "grid":
        return render(card, ...(isInPlaceGrid(w) ? this.inPlaceGrid(w, body) : this.viewGrid(w, body)));
      case "note":
        return render(card, ...this.note(w));
      case "workload":
        return render(card, ...this.heatmap(w, body));
      case "web": {
        const nodes = this.webPage(w, card);
        // The same frame is kept: drawing it again would load the page in it again.
        return nodes ? render(card, ...nodes) : undefined;
      }
      case "fields":
        return render(card, ...this.recordFields(w, body));
    }
  }

  /** Draws the web page widgets again (the allow-list or a record they read arrived, a frame was refused). */
  redrawWeb() {
    for (const w of this.widgets) if (w.display === "web") this.draw(w);
    this.dispatchEvent(new Event("ct-widget-async"));
  }

  /** Reads the allow-list of hosts web pages frame (the public UI settings, cached). */
  loadEmbedHosts() {
    if (this.embedHostsLoading) return;
    this.embedHostsLoading = true;
    this.embedHostsFailed = false;
    loadUiSettings().then(
      (ui) => {
        const list = /** @type {Record<string, unknown>} */ (ui)['ui.embedHosts'];
        this.embedHosts = Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
        this.embedHostsLoading = false;
        this.redrawWeb();
      },
      () => {
        this.embedHostsLoading = false;
        this.embedHostsFailed = true;
        this.redrawWeb();
      },
    );
  }

  /** Set while the allow-list is read. */
  embedHostsLoading = false;

  /**
   * The fields of a record a web page's address reads, read once by the reader's own query (fields they may not see
   * never come); null while it is read.
   * @param {{ type: string, id: number }} ref
   */
  webRecord(ref) {
    const key = `${ref.type}:${ref.id}`;
    const held = this.webRecords.get(key);
    if (held) return held;
    const entry = { state: /** @type {"loading" | "ok" | "gone" | "failed"} */ ("loading"), fields: {} };
    this.webRecords.set(key, entry);
    api("POST", "/query", { type: ref.type, filter: { field: "id", op: "in", value: [ref.id] }, limit: 1 }).then(
      (r) => {
        const rec = Array.isArray(r?.records) ? r.records[0] : null;
        this.webRecords.set(key, rec ? { state: "ok", fields: rec.fields ?? {} } : { state: "gone", fields: {} });
        this.redrawWeb();
      },
      () => {
        this.webRecords.set(key, { state: "failed", fields: {} });
        this.redrawWeb();
      },
    );
    return entry;
  }

  /**
   * A web page (ADR-0103 slice 4): its address filled from the page's record, project and selected record (URL-encoded,
   * by the shared code), framed in a sandbox when its host is on the studio's allow-list. Every other case is said on
   * the card, the address offered as a link where it is known. Null when the card already shows this frame.
   * @param {Widget} w
   * @param {HTMLElement} card
   * @returns {(Node | string | null)[] | null}
   */
  webPage(w, card) {
    const url = typeof w.options?.url === "string" ? w.options.url : "";
    const line = (/** @type {string} */ text, /** @type {boolean} */ alert = false, /** @type {Node | null} */ extra = null) =>
      h("p", { class: `ct-overview__state ${alert ? "ct-form__error" : "ct-muted"}`, role: alert ? "alert" : "status" }, text, extra ? " " : null, extra);
    const retry = (/** @type {() => void} */ again) => h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: again }, t("overview.retry"));
    const state = webPageState(/** @type {any} */ (w), { widgets: /** @type {any} */ (this.widgets), selection: this.selection, record: this.pageRecord });
    delete card.dataset.frame;
    if (!state.ok) return [this.header(w), this.waitingLine(state)];
    if (this.embedHostsFailed) return [this.header(w), line(t("webWidget.hostsFailed"), true, retry(() => this.loadEmbedHosts()))];
    if (this.embedHosts === null) {
      this.loadEmbedHosts();
      return [this.header(w), line(t("app.loading"))];
    }
    const keys = webFieldKeys(url);
    const read = (/** @type {{ type: string, id: number } | null} */ ref, /** @type {string[]} */ want) => (ref && want.length ? this.webRecord(ref) : null);
    const rec = read(state.record, keys.record);
    const sel = read(state.selection, keys.selection);
    for (const [entry, ref] of /** @type {const} */ ([
      [rec, state.record],
      [sel, state.selection],
    ])) {
      if (!entry || !ref) continue;
      if (entry.state === "loading") return [this.header(w), line(t("app.loading"))];
      if (entry.state === "failed")
        return [
          this.header(w),
          line(
            t("webWidget.recordFailed"),
            true,
            retry(() => {
              this.webRecords.delete(`${ref.type}:${ref.id}`);
              this.redrawWeb();
            }),
          ),
        ];
      if (entry.state === "gone") return [this.header(w), line(t("webWidget.recordGone"))];
    }
    const frame = webFrame(
      url,
      {
        record: state.record ? { ...state.record, fields: rec?.fields ?? {} } : null,
        project: this.projectId,
        selection: state.selection ? { ...state.selection, fields: sel?.fields ?? {} } : null,
      },
      this.embedHosts,
      location.origin,
    );
    const open = (/** @type {string} */ href) => h("a", { class: "ct-overview__more", href, target: "_blank", rel: "noopener noreferrer" }, t("webWidget.openNew"));
    if (frame.kind === "missing") return [this.header(w), line(t("webWidget.missing", { token: frame.token }))];
    if (frame.kind === "self") return [this.header(w), line(t("webWidget.self"))];
    if (frame.kind === "host") return [this.header(w), line(t("webWidget.notAllowed", { host: frame.host }), false, open(frame.url))];
    if (this.blockedFrames.has(new URL(frame.url).origin)) return [this.header(w), line(t("webWidget.reload", { host: frame.host }), false, open(frame.url))];
    // The card already shows this address (a redraw for names, a refresh): the frame keeps its page.
    const editing = this.editPlaces !== null && !this.previewing;
    const key = `${frame.url}|${editing}`;
    if (!this.previewing && card.dataset.frame === key && card.querySelector("iframe")) {
      // Only the header is drawn again (a name arrived for its chip).
      const head = card.firstElementChild;
      if (head && head.tagName !== "IFRAME") head.replaceWith(this.header(w));
      return null;
    }
    if (!this.previewing) card.dataset.frame = key;
    document.addEventListener("securitypolicyviolation", /** @type {EventListener} */ (this.onFrameBlocked));
    return [
      this.header(w),
      h("iframe", {
        class: "ct-dash__frame",
        src: frame.url,
        title: this.titleOf(w),
        // Scripts and the site's own origin (it is never Coreline's, `webFrame`), forms, and links that open a new tab;
        // no top navigation, downloads or device access.
        sandbox: "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox",
        referrerpolicy: "no-referrer",
        allow: "",
        loading: "lazy",
        // Editing the page's layout: the frame does not take the pointer, so a drag over it keeps working.
        ...(editing ? { inert: true } : {}),
      }),
      h("p", { class: "ct-dash__frame-foot ct-muted" }, h("span", { class: "ct-dash__frame-host" }, frame.host), " ", open(frame.url)),
    ];
  }

  /**
   * A record's fields (ADR-0103 slice 4): the context record or the one chosen in a source, its chosen fields as the
   * record page draws them. Fields the reader may edit are edited in place and saved through the grid's path
   * (`saveField`: versioned batch, Undo, 409 and 403 said); the card is not redrawn under an open editor.
   * @param {Widget} w
   * @param {any} body the query's answer: at most one record
   */
  recordFields(w, body) {
    const type = this.schema && typeof w.type === "string" ? entityType(this.schema, w.type) : null;
    if (!type || !this.schema) return this.empty(w);
    const schema = this.schema;
    const record = Array.isArray(body?.records) ? body.records[0] : null;
    if (!record) return [this.header(w), h("p", { class: "ct-muted ct-overview__state" }, t("fieldsWidget.none", { type: type.label }))];
    const fields = shownFields(type, w.options?.fields);
    const preview = this.previewing;
    /** @param {any} saved */
    const onSaved = (saved) => {
      const res = this.results.get(w.key);
      if (res?.status !== 200) return;
      const next = applyRowChanges(res.body, [{ op: "upsert", id: saved.id, record: saved }]);
      if (next.changed) this.results.set(w.key, { status: 200, body: next.answer });
    };
    /** @type {import("../ui/fields.js").FieldContext} */
    const ctx = {
      schema,
      projectId: this.projectId,
      save: async (rec, field, value) => {
        this.cellSaving.add(w.key);
        try {
          return await saveField(rec, field, value, onSaved);
        } finally {
          this.cellSaving.delete(w.key);
          this.editDone(w);
        }
      },
      editStart: () => (this.cellEditing = w.key),
      editEnd: () => queueMicrotask(() => !this.cellSaving.has(w.key) && this.editDone(w)),
    };
    const readCtx = { schema, projectId: this.projectId };
    const name = (type.displayField ? String(record.fields[type.displayField] ?? "") : "") || `#${record.id}`;
    const rows = fields.map((f) => {
      const editable = !preview && isEditable(f);
      const value = record.fields[f.key];
      const empty = value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);
      const view = fieldView(f, record, editable ? ctx : readCtx);
      const shown = empty && view === "" ? h("span", { class: "ct-muted" }, "–") : view;
      // Chips and checkboxes edit with a tap; other fields open their editor with a tap or Enter (a phone included).
      const inline = f.type === "status" || f.type === "enum" || f.type === "checkbox";
      if (!editable || inline) return [h("dt", { class: "ct-fieldswidget__label" }, f.label), h("dd", { class: "ct-fieldswidget__value" }, shown)];
      const dd = h(
        "dd",
        {
          class: "ct-fieldswidget__value ct-fieldswidget__value--edit",
          tabindex: "0",
          role: "button",
          title: t("grid.change", { field: f.label }),
          "aria-label": t("grid.change", { field: f.label }),
          onclick: (/** @type {Event} */ e) => {
            if (/** @type {HTMLElement} */ (e.target).closest("a, input, textarea, select")) return;
            this.editCell(dd, w, f, record, ctx);
          },
          onkeydown: /** @type {EventListener} */ (
            (e) => {
              const k = /** @type {KeyboardEvent} */ (e);
              if (k.target !== dd || (k.key !== "Enter" && k.key !== "F2")) return;
              k.preventDefault();
              this.editCell(dd, w, f, record, ctx);
            }
          ),
        },
        shown,
      );
      return [h("dt", { class: "ct-fieldswidget__label" }, f.label), dd];
    });
    return [
      this.header(w),
      h("a", { class: "ct-fieldswidget__name", href: recordHref({ type: type.key, id: record.id }, this.projectId, type, this.notesType) }, name),
      fields.length ? h("dl", { class: "ct-fieldswidget" }, rows.flat()) : h("p", { class: "ct-muted ct-overview__state" }, t("fieldsWidget.noneShown")),
    ];
  }

  /**
   * @param {Widget} w
   * @param {string} message
   */
  drawFailure(w, message, retry = true) {
    const card = this.cards.get(w.key);
    if (!card) return;
    card.removeAttribute("aria-busy");
    render(
      card,
      this.header(w),
      h(
        "p",
        { class: "ct-overview__state ct-form__error", role: "alert" },
        message,
        " ",
        retry ? h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => this.retry(w) }, t("overview.retry")) : null,
      ),
    );
  }

  /** @param {Widget} w */
  empty(w) {
    return [this.header(w, 0), h("p", { class: "ct-muted ct-overview__state" }, t("overview.empty"))];
  }

  /**
   * The field a widget's breakdown or grouping is about, to label and color values.
   * @param {string | undefined} typeKey
   * @param {unknown} path
   */
  fieldOf(typeKey, path) {
    if (!this.schema || !typeKey || typeof path !== "string" || path.includes(".")) return null;
    return entityType(this.schema, typeKey)?.fields.find((f) => f.key === path.split(":")[0]) ?? null;
  }

  /**
   * A value's label and color: a choice by its list, a link by its record's name.
   * @param {import("../lib/schema.js").Field | null} field
   * @param {unknown} value
   */
  label(field, value) {
    if (value === null || value === undefined) return { text: t("filter.noValue"), color: null };
    if (value && typeof value === "object" && "type" in value && "id" in value) {
      const name = links.name(/** @type {{ type: string, id: number }} */ (value));
      if (name === undefined && this.drawing) this.waitingNames.add(this.drawing);
      return { text: name ?? "…", color: null };
    }
    if (field && this.schema) {
      const choice = choicesOf(this.schema, field).find((c) => c.key === value);
      if (choice) return { text: choice.label ?? String(value), color: choice.color ?? null };
    }
    return { text: String(value), color: null };
  }

  /**
   * A bar of colored parts, widths by count; each part opens the grid filtered to its value.
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field | null} field
   * @param {{ value: unknown, count: number }[]} parts
   * @param {unknown} [scope] a condition every part's link keeps (one row of a progress widget)
   */
  bar(w, field, parts, scope) {
    parts = this.ordered(field, parts);
    const total = parts.reduce((n, p) => n + p.count, 0);
    const bar = h("div", { class: "ct-overview__bar", role: "img" });
    /** @type {string[]} */
    const names = [];
    for (const p of parts) {
      const { text, color } = this.label(field, p.value);
      const name = t("summary.part", { label: text, count: p.count });
      names.push(name);
      const cond = field ? (p.value === null ? { field: field.key, op: "is_null" } : { field: field.key, op: "is", value: p.value }) : null;
      const href = gridHref(w, this.projectId, { extra: scope && cond ? { and: [scope, cond] } : (cond ?? scope), notesType: this.notesType });
      const seg = h(href ? "a" : "span", { class: "ct-overview__part", title: name, ...(href ? { href, "aria-label": name } : {}) });
      seg.style.flexGrow = String(p.count);
      if (color) seg.style.background = color;
      bar.append(seg);
    }
    bar.setAttribute("aria-label", `${names.join(", ")}. ${t("summary.total", { count: total })}`);
    return bar;
  }

  /**
   * Parts in the order of the field's choices (a status list reads left to right as work moves on), others after.
   * @template {{ value: unknown }} P
   * @param {import("../lib/schema.js").Field | null} field
   * @param {P[]} parts
   * @returns {P[]}
   */
  ordered(field, parts) {
    if (!field || !this.schema) return parts;
    const order = choicesOf(this.schema, field).map((c) => c.key);
    const at = (/** @type {unknown} */ v) => {
      const i = order.indexOf(/** @type {string} */ (v));
      return i < 0 ? order.length : i;
    };
    return [...parts].sort((a, b) => at(a.value) - at(b.value));
  }

  /** The values of a breakdown with their counts, as a legend under its bar. */
  legend(/** @type {import("../lib/schema.js").Field | null} */ field, /** @type {{ value: unknown, count: number }[]} */ parts) {
    parts = this.ordered(field, parts);
    return h(
      "ul",
      { class: "ct-overview__legend" },
      parts.map((p) => {
        const { text, color } = this.label(field, p.value);
        const dot = h("span", { class: "ct-overview__dot", "aria-hidden": "true" });
        if (color) dot.style.background = color;
        return h("li", {}, dot, text, " ", h("span", { class: "ct-num ct-muted" }, String(p.count)));
      }),
    );
  }

  /**
   * Progress by a grouping (by step): one bar per group.
   * @param {Widget} w
   * @param {any} body
   */
  progress(w, body) {
    const rows = progressRows(body);
    if (!rows.length) return this.empty(w);
    const type = /** @type {string | undefined} */ (w.body.type);
    const agg = Array.isArray(w.body.aggregates) ? w.body.aggregates.find((/** @type {any} */ a) => a?.op === "breakdown") : null;
    const field = this.fieldOf(type, agg?.field);
    const groupBy = Array.isArray(w.body.groupBy) ? w.body.groupBy[0] : null;
    const groupPath = typeof groupBy === "string" ? groupBy : groupBy?.field;
    const groupField = this.fieldOf(type, groupPath);
    return [
      this.header(w, rows.reduce((n, r) => n + r.total, 0)),
      h(
        "ul",
        { class: "ct-overview__rows" },
        rows.map((r) => {
          const { text } = this.label(groupField, r.by);
          const scope = groupField ? (r.by === null ? { field: groupField.key, op: "is_null" } : { field: groupField.key, op: "is", value: r.by }) : undefined;
          return h(
            "li",
            { class: "ct-overview__row" },
            h("span", { class: "ct-overview__row-label" }, text),
            this.bar(w, field, r.parts, scope),
            h("span", { class: "ct-num ct-muted ct-overview__row-count" }, String(r.total)),
          );
        }),
      ),
    ];
  }

  /**
   * Records by one field's values (shots by status): a bar and its legend.
   * @param {Widget} w
   * @param {any} body
   */
  breakdown(w, body) {
    const parts = breakdownParts(body);
    if (!parts.length) return this.empty(w);
    const field = this.fieldOf(/** @type {string | undefined} */ (w.body.type), w.body.field);
    return [this.header(w, parts.reduce((n, p) => n + p.count, 0)), this.bar(w, field, parts), this.legend(field, parts)];
  }

  /**
   * Records (overdue tasks, open notes): their names, linked to their pages, with a status and a date when they have one.
   * @param {Widget} w
   * @param {any} body
   */
  list(w, body) {
    const records = Array.isArray(body?.records) ? body.records : [];
    if (!records.length) return this.empty(w);
    const type = this.schema && typeof w.body.type === "string" ? entityType(this.schema, w.body.type) : null;
    if (!type || !this.schema) return this.empty(w);
    const status = type.fields.find((f) => f.type === "status");
    const date = type.fields.find((f) => (f.type === "date" || f.type === "datetime") && Array.isArray(w.body.sort) && w.body.sort.some((/** @type {any} */ s) => s?.field === f.key));
    const link = type.fields.find((f) => f.type === "entity" && !["project"].includes(f.key) && f.targets?.some((x) => x !== "project" && x !== "person"));
    const all = gridHref(w, this.projectId, { notesType: this.notesType });
    const more = body?.nextCursor && all ? h("a", { class: "ct-overview__more", href: all }, t("overview.more")) : null;
    return [
      this.header(w, body?.nextCursor ? `${records.length}+` : records.length),
      h(
        "ul",
        { class: "ct-overview__items" },
        records.map((/** @type {any} */ r) => {
          const name = type.displayField ? String(r.fields[type.displayField] ?? "") : `#${r.id}`;
          const owner = link && r.fields[link.key] ? this.label(null, r.fields[link.key]).text : null;
          return h(
            "li",
            { class: "ct-overview__item" },
            h("a", { href: recordHref({ type: type.key, id: r.id }, this.projectId, type, this.notesType), class: "ct-overview__item-name" }, owner ? `${owner} · ${name || `#${r.id}`}` : name || `#${r.id}`),
            status && r.fields[status.key] !== undefined ? this.chip(status, r.fields[status.key]) : null,
            date && r.fields[date.key] ? h("span", { class: "ct-num ct-muted ct-overview__item-date" }, formatValue(date, r.fields[date.key])) : null,
          );
        }),
      ),
      more,
    ];
  }

  /**
   * @param {import("../lib/schema.js").Field} field
   * @param {unknown} value
   */
  chip(field, value) {
    const { text, color } = this.label(field, value);
    const chip = h("span", { class: "ct-chip ct-chip--static" }, h("span", { class: "ct-chip__dot", "aria-hidden": "true" }), text);
    if (color) chip.style.setProperty("--ct-chip-color", color);
    return chip;
  }

  /**
   * The latest records with their pictures (versions). A picture opens its file in the review screen (the record's page
   * when it has no file); in a source (ADR-0103 slice 4) a tap chooses the record for the widgets following it, and
   * the review opens from the tile's own button.
   * @param {Widget} w
   * @param {any} body
   */
  strip(w, body) {
    const records = Array.isArray(body?.records) ? body.records : [];
    if (!records.length) return this.empty(w);
    const type = this.schema && typeof w.body.type === "string" ? entityType(this.schema, w.body.type) : null;
    if (!type) return this.empty(w);
    const thumbKey = Array.isArray(w.body.columns) ? (w.body.columns.find((/** @type {any} */ c) => c?.thumbnail === true)?.key ?? "@thumbnail") : null;
    const source = !this.previewing && isPageSource(w, this.widgets);
    return [
      this.header(w, body?.nextCursor ? `${records.length}+` : records.length),
      h(
        "ul",
        { class: "ct-overview__strip" },
        records.map((/** @type {any} */ r) => {
          const pic = thumbKey ? r.columns?.[thumbKey] : null;
          const name = type.displayField ? String(r.fields[type.displayField] ?? "") : `#${r.id}`;
          const ref = { type: type.key, id: r.id };
          const field = reviewField(type, r, typeof pic?.file === "number" ? pic.file : null);
          const href = field ? reviewPath(ref, field) : recordHref(ref, this.projectId, type, this.notesType);
          const picture = h(
            "span",
            { class: "ct-overview__pic", ...(pic?.url ? scrubAttrs(pic) : {}) },
            pic?.url ? h("img", { src: pic.url, alt: "", loading: "lazy", decoding: "async" }) : pic?.processing ? h("span", { class: "ct-muted" }, t("overview.processing")) : icon("play"),
          );
          const label = h("span", { class: "ct-overview__tile-name" }, name || `#${r.id}`);
          if (!source) return h("li", { class: "ct-overview__tile" }, h("a", { href, class: "ct-overview__tile-link", title: field ? t("stripWidget.review", { name: name || `#${r.id}` }) : null }, picture, label));
          const on = this.picked(w, r.id);
          return h(
            "li",
            { class: `ct-overview__tile${on ? " ct-overview__tile--picked" : ""}` },
            h("button", { type: "button", class: "ct-overview__tile-link ct-overview__tile-pick", "aria-pressed": String(on), title: t("linked.choose", { name: name || `#${r.id}` }), onclick: () => this.select(w, r.id) }, picture, label),
            h("a", { class: "ct-overview__tile-open", href, title: field ? t("stripWidget.review", { name: name || `#${r.id}` }) : t("stripWidget.open", { name: name || `#${r.id}` }) }, icon(field ? "play" : "chevron-right"), h("span", { class: "ct-visually-hidden" }, field ? t("stripWidget.review", { name: name || `#${r.id}` }) : t("stripWidget.open", { name: name || `#${r.id}` }))),
          );
        }),
      ),
    ];
  }

  /**
   * The project's latest changes: who did what to which record, newest first.
   * @param {Widget} w
   * @param {any} body
   */
  activity(w, body) {
    const events = Array.isArray(body?.events) ? body.events : [];
    if (!events.length) return this.empty(w);
    const when = new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" });
    return [
      this.header(w),
      h(
        "ol",
        { class: "ct-overview__events" },
        events.map((/** @type {any} */ e) => {
          const type = this.schema ? entityType(this.schema, e.type) : null;
          const what = type ? type.label : e.type;
          const name = e.display ?? `#${e.id}`;
          const key = e.op === "create" ? "overview.eventCreated" : e.op === "delete" ? "overview.eventDeleted" : e.op === "purge" ? "overview.eventPurged" : e.op === "restore" ? "overview.eventRestored" : "overview.eventUpdated";
          const target = e.op === "delete" || e.op === "purge" || !type ? h("span", {}, name) : h("a", { href: recordHref({ type: e.type, id: e.id }, this.projectId, type, this.notesType) }, name);
          return h(
            "li",
            { class: "ct-overview__event" },
            h("span", {}, h("strong", {}, byLabel(e.actor?.name ?? t("overview.server"), e.automation)), " ", t(key, { type: what }), " ", target),
            h("time", { class: "ct-muted ct-num", datetime: String(e.at) }, when.format(new Date(e.at))),
          );
        }),
      ),
    ];
  }

  /**
   * The project's members and their roles here.
   * @param {Widget} w
   * @param {any} body
   */
  team(w, body) {
    const members = Array.isArray(body?.members) ? body.members.filter((/** @type {any} */ m) => m?.user?.active !== false) : [];
    if (!members.length) return this.empty(w);
    return [
      this.header(w, members.length),
      h(
        "ul",
        { class: "ct-overview__team" },
        members.map((/** @type {any} */ m) =>
          h(
            "li",
            { class: "ct-overview__member" },
            h("span", { class: "ct-overview__avatar", "aria-hidden": "true" }, initials(String(m.user?.name ?? m.user?.login ?? "?"))),
            h("span", {}, String(m.user?.name ?? m.user?.login ?? "")),
          ),
        ),
      ),
    ];
  }

  /**
   * A chart's field, measure and how its values read (ADR-0063).
   * @param {Widget} w
   */
  chartOf(w) {
    const spec = chartSpec(w);
    const type = /** @type {string | undefined} */ (w.body.type);
    const measure = spec.measure ? this.fieldOf(type, spec.measure) : null;
    /** @param {number | null} n */
    const show = (n) => (n === null ? "–" : measure ? formatValue(measure, spec.op === "avg" ? Math.round(n * 100) / 100 : n) : String(n));
    return { spec, field: this.fieldOf(type, spec.field), show };
  }

  /**
   * The number of records a counting chart covers, each once (a list field counts a record under each of its values).
   * @param {{ op: string }} spec
   * @param {any} body
   */
  recordCount(spec, body) {
    return spec.op === "count" && typeof body?.count === "number" ? body.count : null;
  }

  /**
   * The link one bar, slice or point opens: the grid filtered to its value, or null.
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field | null} field
   * @param {unknown} value
   * @param {string | null} [bucket]
   */
  pointHref(w, field, value, bucket = null) {
    // The notes page keeps its own filter (ADR-0027): a part of a notes chart has no page of its own.
    if (this.notesType && w.type === this.notesType) return null;
    const cond = pointFilter(field, value, { bucket });
    return cond ? gridHref(w, this.projectId, { extra: cond, notesType: this.notesType }) : null;
  }

  /** A widget's display options (ADR-0074), an empty object when it has none. @param {Widget} w */
  optionsOf(w) {
    return /** @type {Record<string, any>} */ (w.options ?? {});
  }

  /**
   * How a chart's values are put in order by default: a choice field in its own list order, date buckets by date,
   * counted values as the server sent them (largest first), other measures largest first.
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field | null} field
   * @param {string | null} bucket
   * @returns {import("../lib/charts.js").ArrangeOptions}
   */
  orderFor(w, field, bucket) {
    const o = this.optionsOf(w);
    const list = field && this.schema ? choicesOf(this.schema, field).map((c) => c.key) : [];
    const order = list.length
      ? (/** @type {unknown} */ v) => {
          const i = list.indexOf(/** @type {string} */ (v));
          return i < 0 ? list.length : i;
        }
      : undefined;
    const sort = o.sort ?? (bucket ? "label" : order ? "order" : chartShape(w).op === "count" ? undefined : "value_desc");
    // A label sort reads the text shown (a choice's label, a record's name); date buckets sort by their dates.
    return { sort, ...(order ? { order } : {}), ...(bucket ? {} : { label: (/** @type {unknown} */ v) => this.label(field, v).text }) };
  }

  /**
   * A value's label and colour on a chart: "Others" for the folded rest, the widget's colour overrides first.
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field | null} field
   * @param {unknown} value
   * @param {number} i
   */
  paint(w, field, value, i) {
    if (value === undefined) return { text: t("chart.other"), color: colorOf(value, i, null, this.optionsOf(w).colors) };
    const { text, color } = this.label(field, value);
    return { text, color: colorOf(value, i, color, this.optionsOf(w).colors) };
  }

  /**
   * The link a bar, slice, cell or point opens: the grid with the widget's filter and each grouping's value and-ed in,
   * or null when one of them cannot be said in a filter (an "Others" part, a date-time bucket).
   * @param {Widget} w
   * @param {{ field: import("../lib/schema.js").Field | null, value: unknown, bucket?: string | null | undefined }[]} parts
   */
  partsHref(w, parts) {
    if (this.notesType && w.type === this.notesType) return null;
    const conds = parts.map((p) => pointFilter(p.field, p.value, { bucket: p.bucket ?? null }));
    if (conds.some((c) => c === null)) return null;
    return gridHref(w, this.projectId, { extra: conds.length === 1 ? conds[0] : { and: conds }, notesType: this.notesType });
  }

  /**
   * The bars of a one-grouping bar chart, in order and cut to the top N (Others when asked).
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field | null} field
   * @param {import("../lib/charts.js").MatrixRow[]} rows
   */
  barRows(w, field, rows) {
    const o = this.optionsOf(w);
    const shape = chartShape(w);
    return arrange(rows, shape.op, { ...this.orderFor(w, field, shape.groups[0]?.bucket ?? null), top: o.top ?? BAR_LIMIT, others: o.others === true });
  }

  /**
   * A bar's colour when the chart has one series: the widget's colour for the value, else the value's own, else the
   * first slot (every bar alike); "Others" muted.
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field | null} field
   * @param {unknown} value
   */
  barColor(w, field, value) {
    return colorOf(value, 0, value === undefined ? null : this.label(field, value).color, this.optionsOf(w).colors);
  }

  /**
   * The series of a two-grouping bar chart, in order; the rest fold into Others for counts and sums.
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field | null} f2
   * @param {import("../lib/charts.js").Cell[]} series
   */
  barSeries(w, f2, series) {
    const shape = chartShape(w);
    return arrange(series, shape.op, { ...this.orderFor(w, f2, shape.groups[1]?.bucket ?? null), top: SERIES_LIMIT, others: shape.op === "count" || shape.op === "sum" });
  }

  /**
   * A pie's slices: the largest first, the rest as Others.
   * @param {Widget} w
   * @param {import("../lib/charts.js").MatrixRow[]} rows
   */
  slicesOf(w, rows) {
    const o = this.optionsOf(w);
    return arrange(rows, chartShape(w).op, { sort: "value_desc", top: o.top ?? PIE_SLICES, others: o.others !== false });
  }

  /**
   * The values a chart colours and the colour each is drawn in, as its renderer draws them (the widget editor's
   * colour list): the bars or slices of one grouping, the series of two (bars, lines). None for date buckets.
   * @param {Widget} w
   * @param {any} body
   * @returns {{ value: unknown, text: string, color: string }[]}
   */
  chartColors(w, body) {
    const shape = chartShape(w);
    const type = /** @type {string | undefined} */ (w.body.type);
    const last = shape.groups[shape.groups.length - 1];
    if (!last || last.bucket) return [];
    const field = this.fieldOf(type, last.field);
    const m = chartMatrix(body, w);
    /** @type {{ value: unknown, text: string, color: string }[]} */
    let out = [];
    if (w.display === "bar" && shape.groups.length === 1) out = this.barRows(w, field, m.rows).map((p) => ({ value: p.value, text: this.paint(w, field, p.value, 0).text, color: this.barColor(w, field, p.value) }));
    else if (w.display === "pie" && shape.groups.length === 1) out = this.slicesOf(w, m.rows.filter((p) => typeof p.n === "number" && p.n > 0)).map((p, i) => ({ value: p.value, ...this.paint(w, field, p.value, i) }));
    else if (w.display === "bar" && shape.groups.length === 2) out = this.barSeries(w, field, m.series).map((p, i) => ({ value: p.value, ...this.paint(w, field, p.value, i) }));
    else if (w.display === "line" && shape.groups.length === 2) {
      const o = this.optionsOf(w);
      out = lineSeries(body, w, { top: o.top ?? SERIES_LIMIT, others: o.others, cumulative: o.cumulative === true }).lines.map((l, i) => ({ value: l.value, ...this.paint(w, field, l.value, i) }));
    }
    // "Others" folds whatever is left: it has no value of its own to colour.
    return out.filter((x) => x.value !== undefined);
  }

  /**
   * A legend of colour dots and names.
   * @param {{ text: string, color: string, value?: string }[]} items
   */
  seriesLegend(items) {
    return h(
      "ul",
      { class: "ct-overview__legend ct-chart__series-legend" },
      items.map((it) => {
        const dot = h("span", { class: "ct-overview__dot", "aria-hidden": "true" });
        dot.style.background = it.color;
        return h("li", {}, dot, it.text, it.value ? h("span", { class: "ct-num ct-muted" }, ` ${it.value}`) : null);
      }),
    );
  }

  /**
   * Bars, one per value (choices in their list order, other counts largest first); with a second grouping each bar
   * is stacked or grouped by it. Options: top N with Others, sort, percent, labels, colours.
   * @param {Widget} w
   * @param {any} body
   */
  barChart(w, body) {
    const shape = chartShape(w);
    if (shape.groups.length === 2) return this.seriesBars(w, body);
    const { spec, field, show } = this.chartOf(w);
    const o = this.optionsOf(w);
    const bucket = shape.groups[0]?.bucket ?? null;
    const rows = chartMatrix(body, w).rows;
    if (!rows.length) return this.empty(w);
    const top = o.top ?? BAR_LIMIT;
    const kept = this.barRows(w, field, rows);
    const cut = Boolean(body?.truncated) || (rows.length > top && o.others !== true);
    const total = kept.reduce((s, p) => s + Math.max(0, p.n ?? 0), 0);
    const max = o.percent ? total : Math.max(0, ...kept.map((p) => p.n ?? 0));
    const valueText = (/** @type {number | null} */ n) => (o.percent ? `${total > 0 ? Math.round((100 * Math.max(0, n ?? 0)) / total) : 0}%` : show(n));
    const source = !this.previewing && isPageSource(w, this.widgets);
    return [
      this.header(w, this.recordCount(spec, body)),
      h(
        "ul",
        { class: `ct-chart__bars${source && w.key in this.selection ? " ct-chart__bars--picking" : ""}` },
        kept.map((p, i) => {
          const { text } = this.paint(w, field, p.value, i);
          const fill = h("span", { class: "ct-chart__fill" });
          fill.style.width = `${max > 0 && p.n !== null ? Math.max(0, (100 * p.n) / max) : 0}%`;
          fill.style.background = this.barColor(w, field, p.value);
          const href = p.value === undefined ? null : this.partsHref(w, [{ field, value: p.value, bucket }]);
          const name = t("chart.point", { label: text, value: valueText(p.n) });
          // A source (ADR-0103): a bar chooses its value for the widgets following it; "Others" chooses nothing.
          const pick = source && p.value !== undefined;
          const on = pick && this.picked(w, p.value);
          return h(
            "li",
            { class: "ct-chart__bar-row" },
            h(
              pick ? "button" : href ? "a" : "span",
              {
                class: `ct-chart__bar${on ? " ct-chart__bar--picked" : ""}`,
                title: name,
                "aria-label": name,
                ...(pick ? { type: "button", "aria-pressed": String(on), onclick: () => this.select(w, p.value) } : href ? { href } : {}),
              },
              h("span", { class: "ct-chart__bar-label" }, bucket && typeof p.value === "string" ? formatDay(p.value) : text),
              h("span", { class: "ct-chart__track" }, fill),
              o.labels === false ? h("span") : h("span", { class: "ct-num ct-chart__value" }, valueText(p.n)),
            ),
          );
        }),
      ),
      cut ? h("p", { class: "ct-muted ct-chart__note" }, t("chart.truncated")) : null,
    ];
  }

  /**
   * Bars by two groupings: one row per value of the first, its parts by the second, stacked in one bar (default) or
   * grouped as thin bars; with `percent` every bar is its own whole. A legend names the series.
   * @param {Widget} w
   * @param {any} body
   */
  seriesBars(w, body) {
    const shape = chartShape(w);
    const { spec, show } = this.chartOf(w);
    const o = this.optionsOf(w);
    const type = /** @type {string | undefined} */ (w.body.type);
    const [g1, g2] = shape.groups;
    const f1 = this.fieldOf(type, g1?.field);
    const f2 = this.fieldOf(type, g2?.field);
    const m = chartMatrix(body, w);
    if (!m.rows.length) return this.empty(w);
    const top = o.top ?? BAR_LIMIT;
    const rows = /** @type {import("../lib/charts.js").MatrixRow[]} */ (arrange(m.rows, shape.op, { ...this.orderFor(w, f1, g1?.bucket ?? null), top, others: false }));
    const additive = shape.op === "count" || shape.op === "sum";
    const series = this.barSeries(w, f2, m.series);
    const keys = series.map((s) => valueKey(s.value));
    // Averages, minimums and maximums do not add up: their parts are always grouped, never stacked or shares.
    const stacked = o.stacked !== false && additive;
    const percent = o.percent === true && additive;
    const layout = barLayout(rows, keys, shape.op, { stacked, percent });
    const paints = series.map((s, i) => this.paint(w, f2, s.value, i));
    const bucketText = (/** @type {unknown} */ v, /** @type {string | null | undefined} */ b, /** @type {string} */ text) => (b && typeof v === "string" ? formatDay(v) : text);
    return [
      this.header(w, this.recordCount(spec, body)),
      h(
        "ul",
        { class: `ct-chart__bars ct-chart__bars--${stacked ? "stacked" : "grouped"}` },
        layout.map(({ row, total, parts }) => {
          const rowText = bucketText(row.value, g1?.bucket, this.label(f1, row.value).text);
          const track = h("span", { class: "ct-chart__track" });
          for (const [j, p] of parts.entries()) {
            if (stacked && p.size <= 0) continue;
            const s = series[j];
            const paint = /** @type {{ text: string, color: string }} */ (paints[j]);
            const value = percent ? `${Math.round(p.share * 100)}%` : show(p.n);
            const name = t("chart.part", { label: rowText, part: bucketText(s?.value, g2?.bucket, paint.text), value });
            const href = s?.value === undefined ? null : this.partsHref(w, [{ field: f1, value: row.value, bucket: g1?.bucket }, { field: f2, value: s.value, bucket: g2?.bucket }]);
            const seg = h(href ? "a" : "span", { class: "ct-chart__seg", title: name, "aria-label": name, ...(href ? { href } : {}) });
            seg.style.background = paint.color;
            if (stacked) {
              seg.style.left = `${p.start * 100}%`;
              seg.style.width = `${p.size * 100}%`;
            } else seg.style.width = `${Math.max(0, p.size * 100)}%`;
            track.append(seg);
          }
          const rowTotal = percent ? "100%" : show(stacked ? total : row.n);
          return h(
            "li",
            { class: "ct-chart__bar ct-chart__bar--parts" },
            h("span", { class: "ct-chart__bar-label", title: rowText }, rowText),
            track,
            o.labels === false || (!stacked && !additive) ? h("span") : h("span", { class: "ct-num ct-chart__value" }, rowTotal),
          );
        }),
      ),
      o.legend === false ? null : this.seriesLegend(paints.map((p, j) => ({ text: bucketText(series[j]?.value, g2?.bucket, p.text), color: p.color }))),
      m.truncated || m.rows.length > rows.length ? h("p", { class: "ct-muted ct-chart__note" }, t("chart.truncated")) : null,
    ];
  }

  /**
   * A pie (or, with `donut`, a ring) of slices, the largest first, the rest as one; a legend names each with its share.
   * @param {Widget} w
   * @param {any} body
   */
  pieChart(w, body) {
    const { spec, field, show } = this.chartOf(w);
    const o = this.optionsOf(w);
    const rows = chartMatrix(body, w).rows.filter((p) => typeof p.n === "number" && p.n > 0);
    const slices = this.slicesOf(w, rows);
    if (!slices.length) return this.empty(w);
    const total = slices.reduce((n, p) => n + (p.n ?? 0), 0);
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "-1.1 -1.1 2.2 2.2");
    svg.setAttribute("class", "ct-chart__pie");
    svg.setAttribute("aria-hidden", "true");
    const legend = h("ul", { class: "ct-overview__legend ct-chart__legend" });
    const inner = o.donut ? 0.6 : 0;
    let angle = -Math.PI / 2;
    const source = !this.previewing && isPageSource(w, this.widgets);
    for (const [i, p] of slices.entries()) {
      const share = (p.n ?? 0) / total;
      const { text, color } = this.paint(w, field, p.value, i);
      // A source (ADR-0103): a slice and its legend entry choose the value for the widgets following it.
      const pick = source && p.value !== undefined;
      const on = pick && this.picked(w, p.value);
      const href = pick || p.value === undefined ? null : this.pointHref(w, field, p.value);
      const name = t("chart.slice", { label: text, value: show(p.n), percent: Math.round(share * 100) });
      const shape = slicePath(ns, angle, angle + share * 2 * Math.PI, inner);
      shape.setAttribute("fill", color);
      shape.setAttribute("class", `ct-chart__slice${on ? " ct-chart__slice--picked" : ""}${pick && source && Object.keys(this.selection).includes(w.key) && !on ? " ct-chart__slice--dim" : ""}`);
      if (pick) shape.addEventListener("click", () => this.select(w, p.value));
      const tip = document.createElementNS(ns, "title");
      tip.textContent = name;
      shape.append(tip);
      if (href) {
        const a = document.createElementNS(ns, "a");
        a.setAttribute("href", href);
        a.append(shape);
        svg.append(a);
      } else svg.append(shape);
      angle += share * 2 * Math.PI;
      const dot = h("span", { class: "ct-overview__dot", "aria-hidden": "true" });
      dot.style.background = color;
      const label = [dot, text, " ", o.labels === false ? null : h("span", { class: "ct-num ct-muted" }, `${show(p.n)} · ${Math.round(share * 100)}%`)];
      legend.append(
        h(
          "li",
          {},
          pick
            ? h("button", { type: "button", class: `ct-chart__legend-link ct-chart__legend-pick${on ? " ct-chart__legend-pick--on" : ""}`, "aria-label": name, "aria-pressed": String(on), onclick: () => this.select(w, p.value) }, ...label)
            : href
              ? h("a", { href, class: "ct-chart__legend-link", "aria-label": name }, ...label)
              : h("span", { "aria-label": name }, ...label),
        ),
      );
    }
    if (o.donut && o.labels !== false) {
      const mid = document.createElementNS(ns, "text");
      mid.setAttribute("class", "ct-chart__pie-total");
      mid.setAttribute("text-anchor", "middle");
      mid.setAttribute("dominant-baseline", "central");
      mid.textContent = show(total);
      svg.append(mid);
    }
    return [this.header(w, this.recordCount(spec, body)), h("div", { class: "ct-chart__pie-wrap" }, svg, o.legend === false ? null : legend)];
  }

  /**
   * Lines over date buckets in one SVG box, with hit columns per bucket (a click opens the bucket's grid, date fields
   * only) and a table of the numbers for screen readers.
   * @param {Widget} w
   * @param {string[]} dates
   * @param {{ text: string, color: string, ns: (number | null)[], dashed?: boolean }[]} lines
   * @param {(n: number | null) => string} show
   * @param {{ area?: boolean, href?: (date: string, i: number) => string | null, legend?: boolean }} opts
   */
  linesBox(w, dates, lines, show, opts) {
    const max = Math.max(0, ...lines.flatMap((l) => l.ns.map((n) => n ?? 0)));
    const W = 600;
    const H = 160;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("class", "ct-chart__line");
    svg.setAttribute("aria-hidden", "true");
    const base = document.createElementNS(ns, "path");
    base.setAttribute("d", `M0 ${H}H${W}`);
    base.setAttribute("class", "ct-chart__axis");
    svg.append(base);
    const pointsOf = (/** @type {(number | null)[]} */ values) => values.map((n, i) => ({ value: dates[i], n }));
    for (const l of lines) {
      if (opts.area) {
        const area = document.createElementNS(ns, "path");
        area.setAttribute("d", areaPath(l.ns, W, H - 4, max) || "");
        area.setAttribute("transform", "translate(0 2)");
        area.setAttribute("class", "ct-chart__area");
        area.setAttribute("fill", l.color);
        svg.append(area);
      }
      const d = linePath(pointsOf(l.ns), W, H - 4, max);
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", d || "");
      path.setAttribute("transform", "translate(0 2)");
      path.setAttribute("class", `ct-chart__stroke${l.dashed ? " ct-chart__stroke--dashed" : ""}`);
      path.style.stroke = l.color;
      svg.append(path);
      if (dates.length <= 60 && !l.dashed) {
        // Markers on the points: zero-length strokes with round caps keep their size in the stretched box.
        const marks = document.createElementNS(ns, "path");
        marks.setAttribute("d", d.replace(/[ML]([\d.]+) ([\d.]+)/g, "M$1 $2h0"));
        marks.setAttribute("transform", "translate(0 2)");
        marks.setAttribute("class", "ct-chart__marks");
        marks.style.stroke = l.color;
        svg.append(marks);
      }
    }
    const step = dates.length > 1 ? W / (dates.length - 1) : W;
    for (const [i, date] of dates.entries()) {
      const x = dates.length > 1 ? i * step : W / 2;
      const name = [formatDay(date), ...lines.map((l) => (lines.length > 1 ? `${l.text}: ${show(l.ns[i] ?? null)}` : show(l.ns[i] ?? null)))].join(lines.length > 1 ? " · " : ": ");
      const col = document.createElementNS(ns, "rect");
      col.setAttribute("x", String(Math.max(0, x - step / 2)));
      col.setAttribute("width", String(step));
      col.setAttribute("y", "0");
      col.setAttribute("height", String(H));
      col.setAttribute("class", "ct-chart__hit");
      const tip = document.createElementNS(ns, "title");
      tip.textContent = name;
      col.append(tip);
      const href = opts.href?.(date, i) ?? null;
      if (href) {
        const a = document.createElementNS(ns, "a");
        a.setAttribute("href", href);
        a.append(col);
        svg.append(a);
      } else svg.append(col);
    }
    const first = dates[0];
    const last = dates[dates.length - 1];
    return [
      h(
        "div",
        { class: "ct-chart__line-wrap" },
        h("span", { class: "ct-num ct-muted ct-chart__max" }, show(max)),
        svg,
        h("div", { class: "ct-chart__dates ct-num ct-muted" }, h("span", {}, first ? formatDay(first) : ""), h("span", {}, last && last !== first ? formatDay(last) : "")),
      ),
      opts.legend === false || lines.length < 2 ? null : this.seriesLegend(lines.map((l) => ({ text: l.text, color: l.color }))),
      // A table cannot be shrunk to the hidden box's size, so a wrapper hides it (else the card scrolls).
      h(
        "div",
        { class: "ct-visually-hidden" },
        h(
          "table",
          {},
          h("caption", {}, this.titleOf(w)),
          lines.length > 1 ? h("thead", {}, h("tr", {}, h("td"), lines.map((l) => h("th", { scope: "col" }, l.text)))) : null,
          h("tbody", {}, dates.map((d, i) => h("tr", {}, h("th", { scope: "row" }, formatDay(d)), lines.map((l) => h("td", {}, show(l.ns[i] ?? null)))))),
        ),
      ),
    ];
  }

  /**
   * A line over the date buckets, or one per value of a second grouping; `cumulative` draws running totals, `area`
   * fills under each line. Each bucket opens the grid filtered to it (date fields).
   * @param {Widget} w
   * @param {any} body
   */
  lineChart(w, body) {
    const shape = chartShape(w);
    const { spec, field, show } = this.chartOf(w);
    const o = this.optionsOf(w);
    const { dates, lines } = lineSeries(body, w, { top: o.top ?? SERIES_LIMIT, others: o.others, cumulative: o.cumulative === true });
    if (!dates.length) return this.empty(w);
    const f2 = this.fieldOf(/** @type {string | undefined} */ (w.body.type), shape.groups[1]?.field);
    const drawn = lines.map((l, i) => {
      const p = shape.groups.length > 1 ? this.paint(w, f2, l.value, i) : { text: this.titleOf(w), color: colorOf(null, 0, null, undefined) };
      return { text: p.text, color: p.color, ns: l.ns };
    });
    // A bucket with nothing in it opens an empty grid: only buckets that count something link.
    const has = (/** @type {number} */ i) => lines.some((l) => {
      const n = l.ns[i];
      const before = o.cumulative && i > 0 ? l.ns[i - 1] : 0;
      return typeof n === "number" && n - (before ?? 0) > 0;
    });
    return [
      this.header(w, this.recordCount(spec, body)),
      ...this.linesBox(w, dates, drawn, show, { area: o.area === true, legend: o.legend !== false, href: (d, i) => (has(i) ? this.pointHref(w, field, d, spec.bucket) : null) }),
    ];
  }

  /**
   * A KPI: one number, the measure of every record the widget counts; over a date bucket, this period's number and
   * its change from the previous period.
   * @param {Widget} w
   * @param {any} body
   */
  kpi(w, body) {
    const { show } = this.chartOf(w);
    const shape = chartShape(w);
    const k = kpiValue(body, w, this.readDays.get(w.key) ?? localToday(zoneOf(w)));
    const bucket = shape.groups[0]?.bucket ?? null;
    const field = bucket ? this.fieldOf(/** @type {string | undefined} */ (w.body.type), shape.groups[0]?.field) : null;
    const href = bucket && k.period ? this.pointHref(w, field, k.period, bucket) : gridHref(w, this.projectId, { notesType: this.notesType });
    const number = h("span", { class: "ct-num ct-kpi__value" }, show(k.value));
    /** @type {HTMLElement | null} */
    let change = null;
    // Over a date bucket the number is compared with the previous period (`compare: "previous"`, the only kind).
    if (bucket && k.change !== null) {
      const sign = k.change > 0 ? "+" : k.change < 0 ? "−" : "±";
      const pct = k.ratio !== null ? ` (${sign}${Math.round(Math.abs(k.ratio) * 100)}%)` : "";
      const text = t("kpi.change", { change: `${sign}${show(Math.abs(k.change))}${pct}`, previous: show(k.previous) });
      change = h("p", { class: `ct-kpi__change ct-num ct-kpi__change--${k.change > 0 ? "up" : k.change < 0 ? "down" : "flat"}` }, h("span", { "aria-hidden": "true" }, k.change > 0 ? "▲ " : k.change < 0 ? "▼ " : "■ "), text);
    }
    return [
      this.header(w),
      h(
        "div",
        { class: "ct-kpi" },
        href ? h("a", { href, class: "ct-kpi__link" }, number) : number,
        bucket ? h("p", { class: "ct-muted ct-kpi__period" }, t(`kpi.period.${bucket}`)) : null,
        change,
      ),
    ];
  }

  /**
   * A pivot table: rows by the first grouping, columns by the second, the measure in each cell, with totals. Each
   * cell opens the grid filtered to its row and column. Wide tables scroll inside the card.
   * @param {Widget} w
   * @param {any} body
   */
  pivot(w, body) {
    const shape = chartShape(w);
    const { spec, show } = this.chartOf(w);
    const type = /** @type {string | undefined} */ (w.body.type);
    const [g1, g2] = shape.groups;
    const f1 = this.fieldOf(type, g1?.field);
    const f2 = this.fieldOf(type, g2?.field);
    // Rows and columns read like a table: choices in their order, dates by date, other values as the server orders
    // them (by value), unless the widget asks for a sort.
    const tableOrder = (/** @type {import("../lib/schema.js").Field | null} */ f, /** @type {string | null | undefined} */ b) => {
      const x = this.orderFor(w, f, b ?? null);
      return { ...x, sort: this.optionsOf(w).sort ?? (x.order ? "order" : b ? "label" : undefined) };
    };
    const p = pivotTable(body, w, { rows: tableOrder(f1, g1?.bucket), columns: tableOrder(f2, g2?.bucket) });
    if (!p.rows.length) return this.empty(w);
    const { rows, columns } = p;
    const text = (/** @type {import("../lib/schema.js").Field | null} */ f, /** @type {unknown} */ v, /** @type {string | null | undefined} */ b) => (b && typeof v === "string" ? formatDay(v) : this.label(f, v).text);
    const cellLink = (/** @type {string} */ label, /** @type {string | null} */ href) => (href ? h("a", { href, class: "ct-pivot__link" }, label) : label);
    return [
      this.header(w, this.recordCount(spec, body)),
      h(
        "div",
        { class: "ct-pivot" },
        h(
          "table",
          { class: "ct-pivot__table" },
          h("caption", { class: "ct-visually-hidden" }, this.titleOf(w)),
          h(
            "thead",
            {},
            h("tr", {}, h("td"), columns.map((c) => h("th", { scope: "col" }, text(f2, c.value, g2?.bucket))), h("th", { scope: "col", class: "ct-pivot__total" }, t("pivot.total"))),
          ),
          h(
            "tbody",
            {},
            rows.map((r) =>
              h(
                "tr",
                {},
                h("th", { scope: "row" }, text(f1, r.value, g1?.bucket)),
                columns.map((c) => {
                  const cell = r.cells.get(valueKey(c.value));
                  if (!cell || cell.n === null) return h("td", { class: "ct-num ct-muted" }, "–");
                  return h("td", { class: "ct-num" }, cellLink(show(cell.n), this.partsHref(w, [{ field: f1, value: r.value, bucket: g1?.bucket }, { field: f2, value: c.value, bucket: g2?.bucket }])));
                }),
                h("td", { class: "ct-num ct-pivot__total" }, cellLink(show(r.n), this.partsHref(w, [{ field: f1, value: r.value, bucket: g1?.bucket }]))),
              ),
            ),
          ),
          h(
            "tfoot",
            {},
            h(
              "tr",
              {},
              h("th", { scope: "row" }, t("pivot.total")),
              columns.map((c) => h("td", { class: "ct-num" }, cellLink(show(c.n), this.partsHref(w, [{ field: f2, value: c.value, bucket: g2?.bucket }])))),
              h("td", { class: "ct-num ct-pivot__total" }, show(p.grand)),
            ),
          ),
        ),
      ),
      p.cut ? h("p", { class: "ct-muted ct-chart__note" }, t("pivot.truncated")) : null,
    ];
  }

  /**
   * Where a grid widget's title and "Open view" lead: the view opened in its type's grid.
   * @param {Widget} w
   * @param {any} [answer] the widget's `view` answer (the page's own, unless given: the editor's preview)
   */
  viewLink(w, answer = this.results.get(w.key)?.body) {
    const view = answer?.view ?? (typeof w.type === "string" && typeof w.body.view === "number" ? { id: w.body.view, entityType: w.type, project: null, name: "" } : null);
    if (!view || !this.schema) return null;
    return viewHref(view, this.projectId, entityType(this.schema, view.entityType));
  }

  /**
   * A saved view's rows (ADR-0074): its columns as the reader may see them, up to the widget's row count; a row opens
   * its record, the title and "Open view" open the view in its grid. Wide tables scroll inside the card.
   * @param {Widget} w
   * @param {any} body the `view` read's answer
   */
  viewGrid(w, body) {
    const records = Array.isArray(body?.records) ? body.records : [];
    const view = body?.view;
    const type = this.schema && view ? entityType(this.schema, view.entityType) : null;
    if (!type || !this.schema) return this.empty(w);
    const schema = this.schema;
    /** @type {{ column: { key: string, path?: string }, field: import("../lib/schema.js").Field, label: string }[]} */
    const columns = (Array.isArray(body.columns) ? body.columns : [])
      .map((/** @type {{ key: string, path?: string }} */ c) => {
        const field = c.path !== undefined ? (resolvePath(schema, type.key, c.path)?.field ?? null) : (type.fields.find((f) => f.key === c.key) ?? null);
        const label = c.path !== undefined ? (resolvePath(schema, type.key, c.path)?.label ?? c.key) : (field?.label ?? c.key);
        return { column: c, field, label };
      })
      .filter((/** @type {{ field: unknown }} */ c) => c.field !== null);
    // No column the reader can see: the record's name, so every row still opens its record.
    const nameField = type.displayField ? type.fields.find((f) => f.key === type.displayField) : undefined;
    if (!columns.length && nameField) columns.push({ column: { key: nameField.key }, field: nameField, label: nameField.label });
    /** @param {import("../lib/schema.js").Field} f @param {unknown} v @returns {(string | HTMLElement)[]} */
    const cell = (f, v) => {
      if (v === null || v === undefined || v === "") return [h("span", { class: "ct-muted" }, "–")];
      if (f.type === "status" || f.type === "enum" || f.type === "multi_enum") return (Array.isArray(v) ? v : [v]).map((x) => this.chip(f, x));
      if (f.type === "entity") return [(Array.isArray(v) ? v : [v]).map((x) => this.label(f, x).text).join(", ")];
      return [formatValue(f, v, { linkName: (ref) => this.label(null, ref).text })];
    };
    const open = this.viewLink(w, body);
    const more = body.nextCursor ? `${records.length}+` : records.length;
    if (!records.length) return [this.header(w, 0), h("p", { class: "ct-muted ct-overview__state" }, t("viewWidget.empty")), open ? h("a", { class: "ct-overview__more", href: open }, t("viewWidget.open")) : null];
    /** @param {any} r */
    const href = (r) => recordHref({ type: type.key, id: r.id }, this.projectId, type, this.notesType);
    const name = (/** @type {any} */ r) => (type.displayField ? String(r.fields[type.displayField] ?? "") : "") || `#${r.id}`;
    // A source (ADR-0103): a row is chosen for the widgets following it (its button, or a tap on the row); its first
    // cell still opens the record.
    const source = !this.previewing && isPageSource(w, this.widgets);
    /** @param {any} r */
    const pickCell = (r) => {
      const on = this.picked(w, r.id);
      return h(
        "td",
        { class: "ct-viewgrid__pick" },
        h("button", { type: "button", class: "ct-viewgrid__pick-button", "aria-pressed": String(on), "aria-label": t("linked.choose", { name: name(r) }), title: t("linked.choose", { name: name(r) }), onclick: () => this.select(w, r.id) }),
      );
    };
    return [
      this.header(w, more),
      h(
        "div",
        { class: "ct-viewgrid" },
        h(
          "table",
          { class: "ct-viewgrid__table" },
          h("caption", { class: "ct-visually-hidden" }, this.titleOf(w)),
          h("thead", {}, h("tr", {}, source ? h("th", { scope: "col", class: "ct-viewgrid__pick" }, h("span", { class: "ct-visually-hidden" }, t("linked.chosen"))) : null, columns.map((c) => h("th", { scope: "col", class: NUMERIC.has(c.field.type) ? "ct-num" : "" }, c.label)))),
          h(
            "tbody",
            {},
            records.map((/** @type {any} */ r) => {
              const first = columns[0];
              const link = h("a", { href: href(r), class: "ct-viewgrid__link" }, first ? cell(first.field, cellValue(r, first.column)) : name(r));
              // Without any column the row is its name alone.
              const on = source && this.picked(w, r.id);
              const rowClass = `ct-viewgrid__row${on ? " ct-viewgrid__row--picked" : ""}`;
              if (!first) return h("tr", { class: rowClass }, source ? pickCell(r) : null, h("td", {}, link));
              return h(
                "tr",
                {
                  class: rowClass,
                  // The whole row opens the record (or, in a source, chooses it); the link in its first cell and the
                  // row's button are what keys and screen readers use.
                  onclick: /** @type {EventListener} */ (
                    (e) => {
                      if (this.previewing || /** @type {Element} */ (e.target).closest("a, button")) return;
                      if (source) this.select(w, r.id);
                      else link.click();
                    }
                  ),
                },
                source ? pickCell(r) : null,
                columns.map((c, i) => h("td", { class: NUMERIC.has(c.field.type) ? "ct-num" : "" }, i === 0 ? link : cell(c.field, cellValue(r, c.column)))),
              );
            }),
          ),
        ),
      ),
      open ? h("a", { class: "ct-overview__more", href: open }, body.nextCursor ? t("viewWidget.openMore") : t("viewWidget.open")) : null,
    ];
  }

  /**
   * A grid set up in place (ADR-0103 slice 2): its columns, rows grouped by its group key, "Show more" by cursor up to
   * what a card holds, and cells the reader may edit, saved through the main grid's path (`saveField`: versioned batch,
   * Undo). A row's first cell opens its record; in a source, a row is chosen with its button or a tap.
   * @param {Widget} w
   * @param {any} body the query's answer, every row held
   */
  inPlaceGrid(w, body) {
    const records = /** @type {import("../lib/grid-widget.js").GridRow[]} */ (Array.isArray(body?.records) ? body.records : []);
    const type = this.schema && typeof w.type === "string" ? entityType(this.schema, w.type) : null;
    if (!type || !this.schema) return this.empty(w);
    const schema = this.schema;
    const preview = this.previewing;
    const columns = gridColumns(schema, type.key, w.body.columns, (f) => !preview && isEditable(f));
    const nameField = type.displayField ? type.fields.find((f) => f.key === type.displayField) : undefined;
    if (!columns.length && nameField) columns.push({ column: { key: nameField.key }, field: nameField, label: nameField.label, editable: false });
    const group = Array.isArray(w.body.groupBy) && typeof w.body.groupBy[0]?.field === "string" ? /** @type {string} */ (w.body.groupBy[0].field) : null;
    const groupColumn = group ? (columns.find((c) => c.column.key === group) ?? null) : null;
    const paging = this.paging.get(w.key);
    const more = body?.nextCursor ? `${records.length}+` : records.length;
    if (!records.length) return [this.header(w, 0), h("p", { class: "ct-muted ct-overview__state" }, t("gridWidget.empty"))];
    /** @param {any} r */
    const href = (r) => recordHref({ type: type.key, id: r.id }, this.projectId, type, this.notesType);
    const name = (/** @type {any} */ r) => (type.displayField ? String(r.fields[type.displayField] ?? "") : "") || `#${r.id}`;
    const source = !preview && isPageSource(w, this.widgets);
    /** A saved row shown at once (the delta follows). @param {any} saved */
    const onSaved = (saved) => {
      const res = this.results.get(w.key);
      if (res?.status !== 200) return;
      const next = applyRowChanges(res.body, [{ op: "upsert", id: saved.id, record: saved }]);
      if (next.changed) this.results.set(w.key, { status: 200, body: next.answer });
    };
    /** @type {import("../ui/fields.js").FieldContext} */
    const ctx = {
      schema,
      projectId: this.projectId,
      // While a value is saved the cell keeps what was typed; the card is drawn again when the save answers.
      save: async (record, field, value) => {
        this.cellSaving.add(w.key);
        try {
          return await saveField(record, field, value, onSaved);
        } finally {
          this.cellSaving.delete(w.key);
          this.editDone(w);
        }
      },
      editStart: () => (this.cellEditing = w.key),
      // An input that commits calls this just before it saves: the save, if one follows, draws when it answers.
      editEnd: () => queueMicrotask(() => !this.cellSaving.has(w.key) && this.editDone(w)),
    };
    const readCtx = { schema, projectId: this.projectId };
    /** @param {import("../lib/grid-widget.js").GridColumn} c @param {any} r @param {boolean} first */
    const cell = (c, r, first) => {
      const value = gridCell(r, c.column);
      const cls = NUMERIC.has(c.field.type) ? "ct-num" : "";
      if (first) return h("td", { class: cls }, h("a", { href: href(r), class: "ct-viewgrid__link" }, value === null || value === "" ? name(r) : this.cellText(c.field, value)));
      if (!c.editable) {
        if (c.column.path !== undefined) return h("td", { class: cls }, this.cellText(c.field, value));
        return h("td", { class: cls }, value === null || value === undefined || value === "" ? h("span", { class: "ct-muted" }, "–") : fieldView(c.field, r, readCtx));
      }
      // Chips and checkboxes edit with a click or a tap, as on the main grid; other fields with a double click, Enter
      // or F2 on the focused cell (desktop), in the main grid's inputs and pickers.
      const inline = c.field.type === "status" || c.field.type === "enum" || c.field.type === "checkbox";
      const view = fieldView(c.field, r, ctx);
      if (inline) return h("td", { class: `${cls} ct-gridwidget__cell` }, view === "" ? h("span", { class: "ct-muted" }, "–") : view);
      const td = h(
        "td",
        {
          class: `${cls} ct-gridwidget__cell ct-gridwidget__cell--edit`,
          tabindex: "0",
          title: t("gridWidget.editHint", { field: c.label }),
          ondblclick: () => this.editCell(td, w, c.field, r, ctx),
          onkeydown: /** @type {EventListener} */ (
            (e) => {
              const k = /** @type {KeyboardEvent} */ (e);
              if (k.target !== td || (k.key !== "Enter" && k.key !== "F2")) return;
              k.preventDefault();
              this.editCell(td, w, c.field, r, ctx);
            }
          ),
        },
        view === "" || value === null || value === undefined ? h("span", { class: "ct-muted" }, "–") : view,
      );
      return td;
    };
    /** @param {any} r */
    const pickCell = (r) => {
      const on = this.picked(w, r.id);
      return h(
        "td",
        { class: "ct-viewgrid__pick" },
        h("button", { type: "button", class: "ct-viewgrid__pick-button", "aria-pressed": String(on), "aria-label": t("linked.choose", { name: name(r) }), title: t("linked.choose", { name: name(r) }), onclick: () => this.select(w, r.id) }),
      );
    };
    const span = columns.length + (source ? 1 : 0);
    const lines = groupLines(records, groupColumn?.column ?? null, Boolean(body.nextCursor));
    const rows = lines.map((line) => {
      if (line.kind === "group") {
        const c = /** @type {import("../lib/grid-widget.js").GridColumn} */ (groupColumn);
        const text = line.value === null || line.value === "" ? t("gridWidget.noValue") : this.cellText(c.field, line.value);
        return h(
          "tr",
          { class: "ct-gridwidget__group" },
          h("th", { scope: "colgroup", colspan: String(span) }, h("span", { class: "ct-gridwidget__group-label" }, `${c.label}: `), text, " ", h("span", { class: "ct-count ct-num" }, line.more ? `${line.count}+` : String(line.count))),
        );
      }
      const r = line.record;
      const on = source && this.picked(w, r.id);
      return h(
        "tr",
        {
          class: `ct-viewgrid__row${on ? " ct-viewgrid__row--picked" : ""}`,
          "data-id": String(r.id),
          // In a source, a tap on the row chooses it; elsewhere the row stays still (its cells may be edited).
          onclick: source
            ? /** @type {EventListener} */ (
                (e) => {
                  if (/** @type {Element} */ (e.target).closest("a, button, input, textarea, select, .ct-gridwidget__cell--edit")) return;
                  this.select(w, r.id);
                }
              )
            : null,
        },
        source ? pickCell(r) : null,
        columns.map((c, i) => cell(c, r, i === 0)),
      );
    });
    const href0 = preview ? null : gridHref(w, this.projectId, { notesType: this.notesType });
    /** @type {(HTMLElement | null)[]} */
    const foot = [];
    if (!preview && paging?.full) foot.push(h("p", { class: "ct-muted ct-gridwidget__note" }, t("gridWidget.full", { count: records.length }), href0 ? " " : null, href0 ? h("a", { href: href0 }, t("gridWidget.openGrid")) : null));
    else if (!preview && body.nextCursor) {
      if (paging?.loading) foot.push(h("p", { class: "ct-muted ct-gridwidget__note", role: "status" }, t("gridWidget.loadingMore")));
      else
        foot.push(
          h(
            "p",
            { class: "ct-gridwidget__note" },
            paging?.error ? h("span", { class: "ct-form__error", role: "alert" }, paging.error, " ") : null,
            h("button", { type: "button", class: "ct-button ct-button--quiet", onclick: () => void this.showMore(w) }, paging?.error ? t("overview.retry") : t("gridWidget.more")),
          ),
        );
    }
    return [
      this.header(w, more),
      h(
        "div",
        { class: "ct-viewgrid" },
        h(
          "table",
          { class: "ct-viewgrid__table ct-gridwidget" },
          h("caption", { class: "ct-visually-hidden" }, this.titleOf(w)),
          h(
            "thead",
            {},
            h("tr", {}, source ? h("th", { scope: "col", class: "ct-viewgrid__pick" }, h("span", { class: "ct-visually-hidden" }, t("linked.chosen"))) : null, columns.map((c) => h("th", { scope: "col", class: NUMERIC.has(c.field.type) ? "ct-num" : "" }, c.label))),
          ),
          h("tbody", {}, rows),
        ),
      ),
      ...foot,
    ];
  }

  /**
   * A value as text, as a grid cell shows one read-only: choices as chips, links by name.
   * @param {import("../lib/schema.js").Field} f
   * @param {unknown} v
   * @returns {(string | HTMLElement)[]}
   */
  cellText(f, v) {
    if (v === null || v === undefined || v === "") return [h("span", { class: "ct-muted" }, "–")];
    if (f.type === "status" || f.type === "enum" || f.type === "multi_enum") return (Array.isArray(v) ? v : [v]).map((x) => this.chip(f, x));
    if (f.type === "entity" || f.type === "multi_entity") return [(Array.isArray(v) ? v : [v]).map((x) => this.label(f, x).text).join(", ")];
    return [formatValue(f, v, { linkName: (ref) => this.label(null, ref).text })];
  }

  /**
   * Opens a cell's editor (an input in place, or a picker for links); the card is not redrawn until it closes.
   * @param {HTMLElement} td
   * @param {Widget} w
   * @param {import("../lib/schema.js").Field} field
   * @param {any} record
   * @param {import("../ui/fields.js").FieldContext} ctx
   */
  editCell(td, w, field, record, ctx) {
    if (this.previewing || td.querySelector("input, textarea")) return;
    editField(td, field, record, ctx);
  }

  /**
   * A cell editor closed (saved or not): the redraw that waited for it runs now.
   * @param {Widget} w
   */
  editDone(w) {
    if (this.cellEditing === w.key) this.cellEditing = null;
    this.pendingDraws.delete(w.key);
    this.draw(w);
  }

  /**
   * Reads an in-place grid's next page (its last answer's cursor, the same composed read) and appends it; a card holds
   * at most 500 rows. The rows stay drawn while it reads; a failure is said under them with Retry.
   * @param {Widget} w
   */
  async showMore(w) {
    const held = this.results.get(w.key);
    const r = this.readOf(w);
    if (held?.status !== 200 || !held.body?.nextCursor || !r.ok || this.paging.get(w.key)?.loading) return;
    const answer = held.body;
    this.paging.set(w.key, { loading: true, error: null, full: false });
    this.draw(w);
    const generation = this.generation;
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const body = { ...r.body, cursor: answer.nextCursor };
      const { results } = await api("POST", "/read-many", readManyBody([w], this.projectId, zone, new Map([[w.key, body]])));
      if (!this.isConnected || generation !== this.generation) return;
      const page = results?.[w.key];
      // Read again meanwhile (a refresh, a selection): this page belongs to the old answer.
      if (this.results.get(w.key)?.body !== answer) {
        this.paging.delete(w.key);
        this.draw(w);
        return;
      }
      if (page?.status !== 200) this.paging.set(w.key, { loading: false, error: t(page?.status === 403 ? "overview.forbidden" : "overview.failed"), full: false });
      else {
        const next = appendPage(answer, page.body);
        this.results.set(w.key, { status: 200, body: { ...answer, records: next.records, nextCursor: next.nextCursor } });
        this.paging.set(w.key, { loading: false, error: null, full: next.full });
      }
    } catch (e) {
      if (!this.isConnected || generation !== this.generation) return;
      this.paging.set(w.key, { loading: false, error: t(errorMessageKey(e)), full: false });
    }
    this.draw(w);
  }

  /**
   * People × weeks of the workload grid (ADR-0064, ADR-0074): each cell coloured by how full the week is (light,
   * normal, full, over; leave hatched), a click opens the week's tasks and bookings. At most 100 people are drawn;
   * the workload page shows them all.
   * @param {Widget} w
   * @param {any} body the workload grid's answer
   */
  heatmap(w, body) {
    const weeks = /** @type {string[]} */ (Array.isArray(body?.weeks) ? body.weeks : []);
    const people = /** @type {{ id: number, name: string, weeks: import("./workload-cell.js").Cell[] }[]} */ (Array.isArray(body?.people) ? body.people : []);
    if (!weeks.length || !people.length) return [this.header(w, 0), h("p", { class: "ct-muted ct-overview__state" }, t("heatWidget.empty"))];
    const shown = people.slice(0, HEAT_PEOPLE);
    const fmt = new Intl.DateTimeFormat(locale(), { day: "numeric", month: "short", timeZone: "UTC" });
    const open = workloadHref(this.projectId, readBodyOf(w));
    const preview = this.previewing;
    /** @param {{ id: number, name: string }} person @param {import("./workload-cell.js").Cell} cell @param {string} week */
    const cellButton = (person, cell, week) => {
      const level = cellLevel(cell);
      const pct = cell.load === null ? "∞" : `${Math.round(cell.load * 100)}%`;
      const hint = t("workload.cellHint", { tasks: cell.taskDays, booked: cell.booked, leave: cell.leave, capacity: cell.capacity });
      return h(
        "td",
        { class: "ct-heat__td" },
        h(
          "button",
          {
            type: "button",
            class: `ct-heat__cell ct-heat__cell--${level}${cell.leave > 0 ? " ct-heat__cell--leave" : ""}`,
            title: hint,
            "aria-label": `${person.name}, ${fmt.format(new Date(`${week}T00:00:00Z`))}: ${pct}. ${hint}`,
            disabled: preview,
            onclick: (/** @type {Event} */ e) => {
              const models = this.workloadModels;
              if (!models || !this.schema) return;
              openWorkloadCell({ anchor: /** @type {HTMLElement} */ (e.currentTarget), schema: this.schema, model: models.model, tasks: models.tasks, person, cell, week, projectId: this.projectId });
            },
          },
          level === "empty" && cell.leave === 0 ? "" : cell.leave >= 5 ? t("workload.onLeave") : pct,
        ),
      );
    };
    return [
      this.header(w, people.length),
      h(
        "div",
        { class: "ct-heat" },
        h(
          "table",
          { class: "ct-heat__table" },
          h("caption", { class: "ct-visually-hidden" }, this.titleOf(w)),
          h("thead", {}, h("tr", {}, h("td"), weeks.map((wk) => h("th", { scope: "col", class: "ct-num" }, fmt.format(new Date(`${wk}T00:00:00Z`)))))),
          h(
            "tbody",
            {},
            shown.map((p) =>
              h(
                "tr",
                {},
                h("th", { scope: "row", class: "ct-heat__name", title: p.name }, p.name),
                weeks.map((wk, i) => {
                  const cell = p.weeks?.[i];
                  return cell ? cellButton(p, cell, wk) : h("td", { class: "ct-heat__td" });
                }),
              ),
            ),
          ),
        ),
      ),
      people.length > shown.length ? h("p", { class: "ct-muted ct-chart__note" }, t("heatWidget.cut", { shown: shown.length, count: people.length })) : null,
      body.truncated ? h("p", { class: "ct-muted ct-chart__note" }, t("workload.truncated")) : null,
      h("a", { class: "ct-overview__more", href: open }, t("heatWidget.open")),
    ];
  }

  /**
   * A note (ADR-0074): its text as a small markdown subset, built from text nodes only (never as HTML).
   * @param {Widget} w
   */
  note(w) {
    const blocks = noteBlocks(w.options?.text);
    /** @param {import("../lib/note-markdown.js").Inline[]} parts @returns {(Node | string)[]} */
    const inline = (parts) =>
      parts.map((p) => {
        if (p.t === "text") return p.v;
        if (p.t === "b") return h("strong", {}, inline(p.c));
        if (p.t === "i") return h("em", {}, inline(p.c));
        const external = !p.href.startsWith("/");
        return h("a", { href: p.href, ...(external ? { target: "_blank", rel: "noopener noreferrer" } : {}) }, inline(p.c));
      });
    const tags = /** @type {const} */ ({ 1: "h3", 2: "h4", 3: "h5" });
    return [
      this.header(w),
      blocks.length
        ? h(
            "div",
            { class: "ct-note-widget" },
            blocks.map((b) =>
              b.t === "h" ? h(tags[b.level], {}, inline(b.c)) : b.t === "p" ? h("p", {}, inline(b.c)) : h(b.t, {}, b.items.map((item) => h("li", {}, inline(item)))),
            ),
          )
        : h("p", { class: "ct-muted ct-overview__state" }, t("noteWidget.empty")),
    ];
  }

  /**
   * Burn-up (scope and cumulative done) or burn-down (what remains), from the records as they are now (ADR-0074).
   * @param {Widget} w
   * @param {any} body
   */
  burnChart(w, body) {
    const shape = chartShape(w);
    const field = this.fieldOf(/** @type {string | undefined} */ (w.body.type), shape.groups[0]?.field);
    const b = burnSeries(body, w);
    if (!b.dates.length) return [this.header(w, b.scope), h("p", { class: "ct-muted ct-overview__state" }, t(b.scope ? "burn.nothingDone" : "overview.empty"))];
    const show = (/** @type {number | null} */ n) => (n === null ? "–" : String(n));
    const up = w.display === "burnup";
    const lines = up
      ? [
          { text: t("burn.scope"), color: "var(--ct-text-muted)", ns: b.dates.map(() => b.scope), dashed: true },
          { text: t("burn.done"), color: colorOf(null, 0, null, undefined), ns: b.done },
        ]
      : [{ text: t("burn.remaining"), color: colorOf(null, 0, null, undefined), ns: b.remaining }];
    const doneIn = (/** @type {number} */ i) => (b.done[i] ?? 0) - (i > 0 ? (b.done[i - 1] ?? 0) : 0);
    return [
      this.header(w, b.scope),
      ...this.linesBox(w, b.dates, lines, show, { legend: true, href: (d, i) => (doneIn(i) > 0 ? this.pointHref(w, field, d, shape.groups[0]?.bucket ?? null) : null) }),
      h("p", { class: "ct-muted ct-chart__note" }, t(up ? "burn.upSummary" : "burn.downSummary", { done: String(b.done[b.done.length - 1] ?? 0), scope: String(b.scope), remaining: String(b.remaining[b.remaining.length - 1] ?? b.scope) })),
      b.truncated ? h("p", { class: "ct-muted ct-chart__note" }, t("burn.truncated")) : null,
    ];
  }
}

/** @param {string} name */
function initials(name) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");
}

/**
 * One slice of a pie (or of a ring, `inner` > 0) between two angles (radians, clockwise from the top).
 * @param {string} ns
 * @param {number} from
 * @param {number} to
 * @param {number} [inner] the hole's radius, 0 for a full pie
 */
function slicePath(ns, from, to, inner = 0.6) {
  const path = document.createElementNS(ns, "path");
  const p = (/** @type {number} */ r, /** @type {number} */ a) => `${(r * Math.cos(a)).toFixed(4)} ${(r * Math.sin(a)).toFixed(4)}`;
  if (to - from >= 2 * Math.PI - 1e-6) {
    const hole = inner > 0 ? `M0 -${inner}A${inner} ${inner} 0 1 0 0 ${inner}A${inner} ${inner} 0 1 0 0 -${inner}Z` : "";
    path.setAttribute("d", `M0 -1A1 1 0 1 1 0 1A1 1 0 1 1 0 -1Z${hole}`);
    path.setAttribute("fill-rule", "evenodd");
    return path;
  }
  const big = to - from > Math.PI ? 1 : 0;
  path.setAttribute("d", inner > 0 ? `M${p(1, from)}A1 1 0 ${big} 1 ${p(1, to)}L${p(inner, to)}A${inner} ${inner} 0 ${big} 0 ${p(inner, from)}Z` : `M0 0L${p(1, from)}A1 1 0 ${big} 1 ${p(1, to)}Z`);
  return path;
}

/**
 * Today as `YYYY-MM-DD` in a time zone (a widget's own `timeZone`), else in the viewer's: the zone the server counts
 * the widget's date buckets and relative dates in.
 * @param {string} [zone]
 */
function localToday(zone) {
  const d = new Date();
  if (zone) {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
    } catch {
      // A zone this browser does not know: the server refuses it too, and the card shows that error.
    }
  }
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A widget's own time zone, when its read names one. @param {Widget} w */
function zoneOf(w) {
  return typeof w.body.timeZone === "string" ? w.body.timeZone : undefined;
}

/** @param {string} day `YYYY-MM-DD` */
function formatDay(day) {
  return new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
}
