// The page of an entity type, on a realtime view (ADR-0026, ADR-0034): /projects/:project/:type, /data/:type, and the
// projects directory. It holds the state; the table, cards, list, inspector and bars are parts in components/entity.

import { locale, t } from "../i18n/index.js";
import { ApiError, api, errorMessageKey } from "../lib/api.js";
import { h, render } from "../lib/dom.js";
import { refuseStrayDrop } from "../lib/file-drop.js";
import { GROUP_LIMIT, groupRows } from "../lib/grouping.js";
import { fieldLabelForGroup } from "../lib/group-label.js";
import { nextSort, readGridState, viewFilter, writeGridState } from "../lib/grid-state.js";
import { NAMES_EVENT, links } from "../lib/links.js";
import { PATH_SEPARATOR, followPath, pathChoices, pathStarts, resolvePath } from "../lib/field-paths.js";
import { CHANGE_EVENT } from "../lib/live-view.js";
import { DENSITIES, VIEW_MODES, choiceWidth, defaultWidth, hasStoredConfig, loadConfig, normalizeConfig, saveConfig } from "../lib/page-config.js";
import { fromDefinition, toDefinition } from "../lib/saved-views.js";
import { usedFields } from "../lib/project-settings.js";
import { STATE_EVENT, SCHEMA_EVENT, realtime } from "../lib/realtime.js";
import { recordHref } from "../lib/record-paths.js";
import { keepScroll, navigate, replaceAddress, restoredScroll } from "../lib/router.js";
import { markFirstRows } from "../lib/timing.js";
import { saveField } from "../lib/save.js";
import { choicesOf, entityType, loadSchema, rereadFields, volatileFields } from "../lib/schema.js";
import { clickSelection } from "../lib/selection.js";
import { currentUser } from "../lib/session.js";
import { THUMBNAIL_COLUMN, THUMBNAIL_KEY, isLatestRecord, linkPicture, linkThumbnailColumn } from "../lib/thumbnails.js";
import { createStaleWatch } from "../lib/stale-watch.js";
import { MAX_SUMMARIES, MAX_SUMMARY_LEVELS, aggregateSpecs, groupPath, groupsComparable, summaryOps } from "../lib/summaries.js";
import { filterSectionsOf, holidaysOf, loadUiSettings, tasksModelOf, workloadModelOf } from "../lib/ui-settings.js";
import { sameValue, storedThenFresh } from "../lib/local-store.js";
import { MAX_TEMPLATES, templateTypeFor, templatesHere } from "../lib/task-templates.js";
import { applyTemplates, loadTemplates } from "./entity/templates.js";
import { GanttPane } from "./entity/gantt-pane.js";
import { importPath } from "./ct-import.js";
import { ganttModelOf } from "../lib/gantt.js";
import { ROLLUP_PREFIX, doneCount, doneValues, rollupAt, rollupField, rollupFieldOf, rollupsOf } from "../lib/rollups.js";
import { STEP_PREFIX, cellFields, orderSteps, stepField, stepIdOf, stepModelOf, stepTasksSpec, tasksAt } from "../lib/step-columns.js";
import { views } from "../lib/views.js";
import { iconButton } from "../ui/controls.js";
import { fieldText, fieldView, isEditable } from "../ui/fields.js";
import { icon } from "../ui/icons.js";
import { openMenu } from "../ui/popover.js";
import { openSheet } from "../ui/sheet.js";
import { splitResizer } from "../ui/split.js";
import { showError, showMessage, showUndo } from "../ui/toast.js";
import { addField, editField as editFieldForm, typeLabel } from "./admin-schema.js";
import { canAddToList, openAddToList } from "./entity/add-to-list.js";
import { openCreateRecord } from "./entity/create-record.js";
import { canCreateHere } from "../lib/create-form.js";
import { BatchBar } from "./entity/batch-bar.js";
import { exportCsv } from "./entity/export-csv.js";
import { BoardView } from "./entity/board-view.js";
import { CardsView } from "./entity/cards-view.js";
import { activeFilterCount, createFacets, filterButtonMenu, listKeys, openFacets } from "./entity/facets.js";
import { ViewsMenu } from "./entity/views-menu.js";
import { RecordList } from "./entity/record-list.js";
import { openRowMenu, selectedInOrder } from "./entity/row-menu.js";
import { openedByKey } from "../ui/long-press.js";
import { createRecordView } from "./entity/record-view.js";
import { QueryRecords, openDrillSheet, openLatest } from "./entity/query-records.js";
import { QUERY_DRILL_EVENT, drillKind, drillSource, sameDrill } from "../lib/query-drill.js";
import { editFormat, editRules } from "./entity/rules-dialog.js";
import { editHighlights } from "./entity/highlights-dialog.js";
import { NO_MARKS, RECOMPILE_MS, compileHighlights, marksOf, sharedSchema } from "../lib/highlights.js";
import { TableView } from "./entity/table-view.js";
import { Thumbnails, imageCache } from "./entity/thumbnail.js";

/** Decoded pictures shared by grid pages (one is on screen at a time), so a grid opened again shows them at once. */
const GRID_IMAGES = imageCache();

/**
 * @typedef {import("../lib/schema.js").Schema} Schema
 * @typedef {import("../lib/schema.js").EntityType} EntityType
 * @typedef {import("../lib/schema.js").Field} Field
 * @typedef {import("../lib/live-view.js").RecordData} RecordData
 * @typedef {import("../lib/page-config.js").PageConfig} PageConfig
 * @typedef {import("../lib/grouping.js").Row} Row
 * @typedef {import("./entity/record-view.js").CtRecordView} CtRecordView
 */

const PHONE = "(max-width: 40rem)";
/** A column or group key with a dot is a path through links (plan F2). @param {string} key */
const isPathKey = (key) => key.includes(".");
/**
 * A breakdown summary as a thin bar of the choices' colors, widths by count, each part titled with its label and count.
 * @param {Schema} schema
 * @param {Field} field
 * @param {{ value: unknown, count: number }[]} parts
 */
function breakdownBar(schema, field, parts) {
  const total = parts.reduce((n, p) => n + p.count, 0);
  const choices = choicesOf(schema, field);
  const bar = h("span", { class: "ct-breakdown", role: "img" });
  /** @type {string[]} */
  const names = [];
  for (const p of parts) {
    const choice = choices.find((c) => c.key === p.value);
    const label = p.value === null || p.value === undefined ? t("filter.noValue") : field.type === "checkbox" ? t(p.value ? "filter.yes" : "filter.no") : (choice?.label ?? String(p.value));
    const name = t("summary.part", { label, count: p.count });
    names.push(name);
    const seg = h("span", { class: "ct-breakdown__part", title: name });
    seg.style.flexGrow = String(p.count);
    if (choice?.color) seg.style.background = choice.color;
    bar.append(seg);
  }
  bar.setAttribute("aria-label", names.join(", "));
  bar.title = `${names.join("\n")}\n${t("summary.total", { count: total })}`;
  return bar;
}

/** How long new copies are waited for in the view before what arrived of them is selected (milliseconds). */
const SELECT_WAIT = 5000;
/** Linked columns one view may ask for (the server's limit, ADR-0020). */
const MAX_COLUMNS = 20;
/** Field types a column through links does not show (no value to read in a cell). */
const NOT_COLUMN = new Set(["longtext", "file", "image"]);

const MODE_ICONS = { table: "table", cards: "cards", list: "list", board: "board" };
const MODE_LABELS = { table: "grid.viewTable", cards: "grid.viewCards", list: "grid.viewList", board: "grid.viewBoard" };
const DENSITY_LABELS = { compact: "grid.densityCompact", comfortable: "grid.densityComfortable", media: "grid.densityMedia" };

export class CtGrid extends HTMLElement {
  /** @type {{ project?: string, type?: string }} */
  params = {};
  /** @type {Schema} */
  schema = /** @type {any} */ (null);
  /** @type {EntityType | null} */
  type = null;
  /** @type {number | null} */
  projectId = null;
  /** @type {import("../lib/live-view.js").LiveView | null} */
  view = null;
  /** @type {((keep?: boolean) => void) | null} */
  unsubscribe = null;
  state = readGridState(location.search);
  /** @type {PageConfig | null} */
  config = null;
  /** @type {Set<number>} */
  selected = new Set();
  /**
   * Rows to select once the view shows them (new copies arrive by realtime delta after the request returns), until a
   * time; the person's own selection replaces it.
   * @type {{ ids: number[], until: number } | null}
   */
  pendingSelection = null;
  /** @type {number | null} */
  anchor = null;
  /** The record shown in the inspector or the list's right pane. @type {number | null} */
  inspected = null;
  /** While a cell editor is open, redraws wait so the editor is not replaced. */
  editing = false;
  frame = 0;
  /** Group rows when grouping is on and every record has arrived. @type {Row[] | null} */
  groups = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  searchTimer = undefined;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  thumbnailTimer = undefined;
  phone = matchMedia(PHONE);
  /** The scroll position to give back once rows are drawn (Back, Forward, reload). @type {number | null} */
  pendingScroll = restoredScroll();
  /**
   * The scroll position a rebuild of the body gives back once the new rows are drawn; a new view (subscribe) drops it.
   * Cards keep their first card in sight (`index`), since a narrower page fits fewer of them on a line.
   * @type {{ top: number, left: number, index?: number } | null}
   */
  keptScroll = null;
  /** The cell cursor a rebuild carried over; a new view (subscribe) drops it. @type {{ active: unknown, anchor: unknown } | null} */
  carriedCursor = null;
  /** The view mode and layout the body was last built for; a rebuild for the same keeps its scroll position. */
  builtFor = "";
  /** Once the rows are drawn, scroll the open records list's source cell into sight (the pane narrowed the table). */
  revealDrill = false;

  thumbs = new Thumbnails({
    type: () => this.type,
    redraw: () => this.scheduleDraw(),
    setField: async (id, field, value) => {
      const record = this.view?.records.get(id);
      return record ? this.save(record, field, value) : false;
    },
  }, GRID_IMAGES);

  /** @type {import("../ui/fields.js").FieldContext} */
  fieldCtx = /** @type {any} */ (null);

  body = h("div", { class: "ct-page__body" });
  toolbarLeft = h("div", { class: "ct-toolbar__left" });
  toolbarRight = h("div", { class: "ct-toolbar__right" });
  /** The toolbar's buttons, redrawn apart from the search box, which must keep its focus while the person types. */
  toolbarTools = h("div", { class: "ct-toolbar__tools" });
  footer = h("div", { class: "ct-page__footer" });
  noticeEl = h("p", { class: "ct-page__notice", role: "status" });
  /** Resolved columns through links, per schema. @type {{ schema: unknown, fields: Map<string, Field | null>, targets: Map<string, Field | null> }} */
  pathCache = { schema: null, fields: new Map(), targets: new Map() };
  /** Path cells being saved, `row:key`, so a second pick waits for the first. */
  pathSaving = new Set();
  /** The column specs the live view was opened with (JSON). */
  subscribedColumns = "";
  /** The view whose missing column values were asked for, so grouping asks once per view. @type {unknown} */
  columnsAsked = null;
  /** Default width of a choice column, from the schema. @type {(f: Field) => number | undefined} */
  widthOf = () => undefined;
  /** The columns' summaries as the server last gave them (plan F3). @type {{ count: number, values: Record<string, unknown>, groups: Map<string, Record<string, unknown>>, error: string | null } | null} */
  summary = null;
  summaryTicket = 0;
  /** @type {ReturnType<typeof createStaleWatch> | null} */
  summaryWatch = null;
  /** The studio's default Filters panel sections per type (`ui.filterSections`). @type {Record<string, unknown[]> | null} */
  studioSections = null;
  /** @type {import("../lib/step-columns.js").StepModel | null} the task model when this type has step columns (ADR-0058) */
  stepModel = null;
  /** @type {import("../lib/step-columns.js").Step[]} the pipeline steps, in order */
  steps = [];
  /** @type {import("../lib/task-templates.js").TemplateChoice[] | null} this type's task templates; null: none or not read */
  templates = null;
  /** Whether more templates exist than were read. */
  templatesCut = false;
  /** @type {string | null} the template type, when this page's type has templates */
  templateType = null;
  /** @type {import("../lib/gantt.js").GanttModel | null} the task model's dates, on the task type's page (plan B4) */
  ganttModel = null;
  /** @type {GanttPane | null} */
  gantt = null;
  /** @type {import("../lib/ui-settings.js").TasksModel | null} */
  tasksModel = null;
  /** @type {string | null} the workload model's assignee field, shown in the Gantt's tooltip (ADR-0071) */
  assigneesKey = null;
  /** @type {import("/shared/calendar.ts").HolidaySet | undefined} the studio's holidays, which the Gantt's working days skip */
  holidays = undefined;
  /** Rows whose templates are being applied now. */
  applying = new Set();
  /** Step cells creating a task now, by `row:step`. */
  stepCreating = new Set();
  /** Rollup cells applying their suggestion now, by `row:key`. */
  rollupApplying = new Set();
  /** @type {{ schema: Schema | null, list: ReturnType<typeof rollupsOf> }} the type's rollups, read once per schema */
  rollupCache = { schema: null, list: [] };
  /** The docked Filters panel, when open. @type {ReturnType<typeof createFacets> | null} */
  facets = null;
  /**
   * Conditional formatting rules (ADR-0089) compiled for the rules, schema and minute they were compiled for.
   * @type {{ rules: import("../lib/highlights.js").HighlightRule[], schema: Schema, compiled: import("../lib/highlights.js").CompiledHighlights } | null}
   */
  highlightCache = null;
  /** Redraws the rows each minute while rules are on, so relative dates ("in the last 7 days") move on. */
  highlightTimer = 0;
  /** The reader's project ids, for rules with "my projects": loaded when such a rule is first compiled. @type {number[] | undefined} */
  myProjectIds = undefined;
  /** Whether the reader's projects are being loaded. */
  myProjectsLoading = false;
  searchInput = h("input", {
    class: "ct-input ct-toolbar__search",
    type: "search",
    oninput: () => {
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => this.update({ ...this.state, q: this.searchInput.value }), 300);
    },
  });
  batch = new BatchBar(this);
  /** The CSV export running from this page (ADR-0084), to stop it; null when none. @type {AbortController | null} */
  exporting = null;
  /** Saved views (ADR-0021, plan point 10). */
  viewsMenu = new ViewsMenu({
    typeKey: () => this.type?.key ?? this.params.type ?? null,
    projectId: () => this.projectId,
    viewId: () => this.state.view,
    definition: () => this.viewDefinition(),
    normalized: (definition) => {
      const read = this.readView(definition);
      if (!read || !this.type) return null;
      const normal = toDefinition(read.config, read.state, listKeys(this.schema, this.type));
      // As `viewDefinition` saves it on a phone.
      if (this.phone.matches && normal.layout) normal.layout.viewMode = definition.layout?.viewMode ?? "table";
      return normal;
    },
    apply: (view) => this.applyView(view),
    fieldLabel: (key) => (key.includes(".") ? this.pathField(key)?.label : this.type?.fields.find((f) => f.key === key)?.label) ?? key,
  });
  /**
   * Whether the person had a layout of their own for this type when the page opened; without one the page opens the
   * default view for their role (ADR-0065).
   */
  ownLayout = true;
  /** @type {TableView | null} */
  table = null;
  /** @type {CardsView | null} */
  cards = null;
  /** @type {BoardView | null} */
  board = null;
  /** @type {RecordList | null} */
  list = null;
  /** @type {CtRecordView | null} */
  detail = null;
  /** @type {{ close: () => void } | null} */
  sheet = null;
  /**
   * The records behind a query field's value (ADR-0104), shown in the right pane over whatever the page config puts
   * there; closing it gives that view back (the config never changes for it).
   * @type {import("./entity/query-records.js").DrillTarget | null}
   */
  drillTarget = null;
  /** @type {QueryRecords | null} */
  drillPane = null;

  /**
   * The row and cell whose value the open records list shows (ADR-0104), marked in the grid; null when no list is
   * docked or its source is not a record of this page's type.
   */
  get drillSource() {
    if (this.phone.matches) return null;
    return drillSource(this.drillPane?.target ?? this.drillTarget, this.type?.key);
  }

  onChange = () => this.scheduleDraw();
  /** A query field's value clicked in the inspector (a record view inside this page). */
  onDrill = (/** @type {Event} */ e) => {
    const detail = /** @type {CustomEvent<{ record: RecordData, field: Field }>} */ (e).detail;
    if (this.phone.matches || !detail) return;
    e.preventDefault();
    this.openDrill(detail.record, detail.field);
  };
  onNames = () => this.scheduleDraw();
  onLive = () => this.drawFooter();
  onLayout = () => {
    // A phone has no right pane: an open records list closes (a click opens it in the sheet there).
    if (this.phone.matches) this.closeDrill(false);
    this.buildBody();
  };
  onSchema = () => {
    loadSchema(this.projectId).then(
      (schema) => this.adoptSchema(schema),
      () => {},
    );
  };
  onKey = (/** @type {KeyboardEvent} */ e) => {
    // The ContextMenu key or Shift+F10 opens the row menu on the active row, when the focus is in this page's rows.
    // The active row must still be in the view (a search or a delete may have taken it out).
    const active = this.inspected;
    if ((e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) && active !== null && !document.querySelector("dialog[open]")) {
      const focus = document.activeElement;
      if (focus instanceof Element && this.body.contains(focus) && focus.closest(".ct-table, .ct-record-list") && !focus.closest("[role=columnheader], input, textarea, select")) {
        e.preventDefault();
        if (!this.order().includes(active)) return;
        openedByKey();
        this.openRowMenuAt(active, null);
        return;
      }
    }
    // Escape clears a selection; anything open on top has already taken the key.
    if (e.key === "Escape" && this.selected.size > 1 && !document.querySelector("dialog[open]")) {
      this.selected = new Set();
      this.selectionChanged();
    }
  };

  connectedCallback() {
    this.projectId = this.params.project ? Number(this.params.project) : null;
    // A file dropped beside a drop target (a thumbnail or a file cell) must not open in the tab instead of the app.
    this.addEventListener("dragover", refuseStrayDrop);
    this.addEventListener("drop", refuseStrayDrop);
    render(this, h("p", { class: "ct-page__loading ct-muted" }, t("app.loading")));
    // The studio's default filter sections come with the screen settings (ADR-0048); without them the panel ranks fields.
    // A page opened from a saved view (`?v=`) waits for it, so it draws the view, not the person's last layout; so does
    // a page whose person has no layout of their own, which opens their default view if there is one (ADR-0065).
    this.ownLayout = hasStoredConfig(this.params.type ?? "");
    const waitViews = this.state.view !== undefined || !this.ownLayout;
    Promise.all([loadSchema(this.projectId), loadUiSettings(), waitViews ? this.viewsMenu.load().catch(() => {}) : null]).then(
      ([schema, ui]) => {
        this.studioSections = filterSectionsOf(ui);
        this.loadSteps(schema, tasksModelOf(ui));
        this.loadTemplateList(schema, tasksModelOf(ui));
        this.tasksModel = tasksModelOf(ui);
        this.assigneesKey = workloadModelOf(ui)?.tasks.assignees ?? null;
        this.holidays = holidaysOf(ui);
        this.ganttModel = ganttModelOf(schema, this.tasksModel, this.params.type ?? "", this.assigneesKey, this.holidays);
        this.start(schema);
      },
      (e) => render(this, h("p", { class: "ct-form__error", role: "alert" }, t(errorMessageKey(e)))),
    );
  }

  disconnectedCallback() {
    // First: the panel must not apply pending ticks (and subscribe again) on a page that is going away.
    this.closeFacets(false);
    this.summaryWatch?.stop();
    this.summaryWatch = null;
    this.releaseView();
    this.gantt?.dispose();
    this.board?.dispose();
    cancelAnimationFrame(this.frame);
    clearTimeout(this.searchTimer);
    clearInterval(this.thumbnailTimer);
    clearInterval(this.highlightTimer);
    this.highlightTimer = 0;
    links.removeEventListener(NAMES_EVENT, this.onNames);
    realtime.removeEventListener(STATE_EVENT, this.onLive);
    realtime.removeEventListener(SCHEMA_EVENT, this.onSchema);
    this.phone.removeEventListener("change", this.onLayout);
    this.removeEventListener("dragover", refuseStrayDrop);
    this.removeEventListener("drop", refuseStrayDrop);
    window.removeEventListener("keydown", this.onKey);
    this.removeEventListener(QUERY_DRILL_EVENT, this.onDrill);
    this.drillPane?.dispose();
    this.drillPane = null;
    this.drillTarget = null;
    this.sheet?.close();
  }

  /** @param {Schema} schema */
  start(schema) {
    if (!this.isConnected) return;
    const type = entityType(schema, this.params.type ?? "");
    if (!type || (type.projectScoped && this.projectId === null) || type.enabled === false) {
      document.title = `${t("notFound.title")} · ${t("app.name")}`;
      render(this, h("h1", { class: "ct-page-title", tabindex: "-1" }, t("notFound.title")), h("p", {}, h("a", { href: "/" }, t("notFound.back"))));
      return;
    }
    this.adoptSchema(schema);
    this.openLinkedView();
    document.title = `${type.labelPlural} · ${t("app.name")}`;
    this.searchInput.value = this.state.q;
    this.searchInput.placeholder = t("grid.searchIn", { type: type.labelPlural });
    this.searchInput.setAttribute("aria-label", this.searchInput.placeholder);
    render(this.toolbarRight, this.searchInput, this.toolbarTools);
    render(this, h("div", { class: "ct-toolbar" }, this.toolbarLeft, this.toolbarRight), this.noticeEl, this.body, this.footer, this.batch.el);
    links.addEventListener(NAMES_EVENT, this.onNames);
    realtime.addEventListener(STATE_EVENT, this.onLive);
    realtime.addEventListener(SCHEMA_EVENT, this.onSchema);
    this.phone.addEventListener("change", this.onLayout);
    window.addEventListener("keydown", this.onKey);
    this.addEventListener(QUERY_DRILL_EVENT, this.onDrill);
    this.buildBody();
    this.subscribe();
    // The views, for the menu and the view's name.
    if (this.viewsMenu.views === null) {
      const named = this.state.view !== undefined;
      const waited = named || !this.ownLayout;
      void this.viewsMenu.load().then(
        () => {
          // The first try failed: the view the address names is opened now.
          if (waited && this.openLinkedView()) {
            this.buildBody();
            this.subscribe();
          }
        },
        (e) => {
          if (named) showError(e);
        },
      );
    }
  }

  /**
   * A page opened with `?v=`: the view's layout, unless this page's layout already came from it (then it keeps the
   * changes not saved yet), and the view's filter and sort unless the address carries its own. A view that is gone
   * (deleted, no longer shared, or it does not fit this reader) is left.
   * @returns {boolean} whether the page changed
   */
  openLinkedView() {
    const defaulted = this.takeDefaultView();
    const id = this.state.view;
    if (id === undefined || this.viewsMenu.views === null || !this.config) return false;
    const view = this.viewsMenu.active();
    if (!view || view.fits === false) {
      const { view: _gone, ...rest } = this.state;
      this.state = rest;
      replaceAddress(location.pathname + writeGridState(rest));
      this.viewsMenu.draw();
      return true;
    }
    const read = this.readView(view.definition);
    if (!read) return false;
    if (this.config.fromView !== id) {
      this.config = { ...read.config, fromView: id };
      this.saveConfig(defaulted);
    }
    const url = this.state;
    const own = url.filter !== null || (url.facets !== undefined && Object.keys(url.facets).length > 0);
    this.state = { ...(own ? { ...url } : { ...read.state, q: url.q }), sort: url.sort.length ? url.sort : read.state.sort, view: id };
    replaceAddress(location.pathname + writeGridState(this.state));
    this.viewsMenu.draw();
    return true;
  }

  /**
   * A page opened without `?v=` by a person with no layout of their own for the type takes their default view, once.
   * Their default is read on every open, per project, until they change the layout themselves (`fromDefault`).
   * @returns {boolean} whether it did
   */
  takeDefaultView() {
    const chosen = this.viewsMenu.defaultView;
    if (this.ownLayout || this.state.view !== undefined || !chosen || this.viewsMenu.views === null) return false;
    this.ownLayout = true;
    this.state = { ...this.state, view: chosen.view };
    return true;
  }

  /** The page as a saved view's definition. */
  viewDefinition() {
    if (!this.config || !this.type) return null;
    const definition = toDefinition(this.config, this.state, listKeys(this.schema, this.type));
    // A phone shows its own view mode; the view keeps the one it was saved with on a larger screen.
    if (this.phone.matches && definition.layout) definition.layout.viewMode = this.viewsMenu.active()?.definition.layout?.viewMode ?? "table";
    return definition;
  }

  /**
   * A view's definition as this page would load it: what the schema no longer has drops out, fields added since
   * are offered hidden.
   * @param {import("../lib/saved-views.js").ViewDefinition} definition
   */
  readView(definition) {
    const type = this.type;
    if (!type || !this.config) return null;
    const read = fromDefinition(definition, this.config, this.state.q, listKeys(this.schema, type));
    // A phone keeps its own view mode: a desktop view's table does not fit it.
    if (this.phone.matches) read.config.viewMode = this.config.viewMode;
    return {
      config: normalizeConfig(read.config, this.columnFields(), type.displayField, { pathField: (key) => this.pathField(key), phone: this.phone.matches, widthOf: this.widthOf }),
      state: read.state,
    };
  }

  /**
   * Opens a saved view: its filter, ticks, sort and layout replace the page's (the search text stays). With null the
   * page leaves its view and stays as it is.
   * @param {import("../lib/saved-views.js").SavedView | null} view
   */
  applyView(view) {
    if (!view) {
      const { view: _left, ...rest } = this.state;
      if (this.config) this.config.fromView = null;
      this.saveConfig();
      this.update(rest);
      return;
    }
    const read = this.readView(view.definition);
    if (!read) return;
    this.config = { ...read.config, fromView: view.id };
    this.saveConfig();
    this.closeFacets(false);
    this.buildBody();
    this.update({ ...read.state, view: view.id });
  }

  /**
   * Takes a schema, first or changed: columns follow it.
   * @param {Schema} schema
   */
  adoptSchema(schema) {
    const type = entityType(schema, this.params.type ?? "");
    if (!type) return;
    const firstTime = !this.type;
    this.schema = schema;
    this.type = type;
    links.setTypes(schema.entityTypes);
    this.fieldCtx = {
      schema,
      projectId: this.projectId,
      save: (record, field, value) => this.save(record, field, value),
      editStart: () => {
        this.editing = true;
        cancelAnimationFrame(this.frame);
      },
      editEnd: () => {
        this.editing = false;
        this.scheduleDraw();
      },
      linkPicture: (record, field) => (record.type === type.key ? linkPicture(this.view?.columns, record.id, field.key) : undefined),
      drill: (record, field) => this.openDrill(record, field),
    };
    // Choice columns as wide as their longest label, hidden ones too (records may still hold them), so a status
    // pill is read whole; a column through links gets the same.
    const taskStatus = this.stepModel?.status ?? null;
    this.widthOf = (/** @type {Field} */ f) =>
      f.type === "status" || f.type === "enum"
        ? choiceWidth(choicesOf(schema, f).map((c) => c.label ?? c.key))
        : // A step column holds the task's status pill (plan B2).
          f.type === "step_tasks" && taskStatus
          ? choiceWidth(choicesOf(schema, taskStatus).map((c) => c.label ?? c.key))
          : // A rollup column: the bar and the count, then the suggested value.
            f.type === "rollup"
            ? this.rollupWidth(f.key)
            : undefined;
    this.config = loadConfig(type.key, this.columnFields(), type.displayField, {
      pathField: (key) => this.pathField(key),
      phone: this.phone.matches,
      widthOf: this.widthOf,
    });
    if (firstTime) return;
    // The Gantt follows the schema's date and dependency fields.
    this.ganttModel = ganttModelOf(schema, this.tasksModel, type.key, this.assigneesKey, this.holidays);
    this.buildBody();
    // Compared with what the live view was opened with: the schema may have made a path readable or not.
    if (this.subscribedColumns !== this.columnsKey()) this.subscribe();
    // A field's type or access may have changed what its summary can be.
    else this.loadSummaries();
  }

  /**
   * The pipeline steps, when this page's type has step columns (plan B2). The steps read before are used at once (so
   * the person's step columns are drawn with the page), then read again behind it; steps never read before arrive
   * after the first draw, and the page takes them like a schema change. Steps that cannot be read leave the page
   * without step columns (the person's choice stays stored), and say so unless the reader may not see steps.
   * @param {Schema} schema
   * @param {import("../lib/ui-settings.js").TasksModel | null} model
   */
  loadSteps(schema, model) {
    const sm = stepModelOf(schema, model, this.params.type ?? "");
    const stepType = sm ? entityType(schema, sm.stepType) : null;
    if (!sm || !stepType) return;
    const take = (/** @type {{ id: number, fields: Record<string, unknown> }[]} */ records) => {
      this.steps = orderSteps(stepType, records);
      this.stepModel = sm;
    };
    const { held, fresh } = storedThenFresh(`steps:${stepType.key}`, async () =>
      /** @type {{ id: number, fields: Record<string, unknown> }[]} */ ((await api("POST", "/query", { type: stepType.key, limit: 200 })).records).map((r) => ({ id: r.id, fields: r.fields })),
    );
    if (Array.isArray(held)) take(held);
    fresh.then(
      (records) => {
        if (!this.isConnected || (Array.isArray(held) && sameValue(records, held))) return;
        take(records);
        if (this.type) this.adoptSchema(this.schema);
      },
      (e) => {
        if (Array.isArray(held) || !this.isConnected) return;
        if (!(e instanceof ApiError && (e.status === 403 || e.status === 404))) showError(t("steps.unavailable"));
      },
    );
  }

  /**
   * The task templates of this page's type (plan B3), read behind the page: the batch bar and empty step cells offer
   * them. Templates that cannot be read are simply not offered.
   * @param {Schema} schema
   * @param {import("../lib/ui-settings.js").TasksModel | null} model
   */
  loadTemplateList(schema, model) {
    this.templateType = templateTypeFor(schema, model, this.params.type ?? "");
    this.refreshTemplates();
  }

  /** Reads the templates again (after the page opens, and whenever a menu offers them), for this project. */
  refreshTemplates() {
    const templateType = this.templateType;
    if (!templateType) return;
    loadTemplates(templateType, this.params.type ?? "").then(
      (list) => {
        if (!this.isConnected) return;
        this.templates = templatesHere(list, this.projectId);
        this.templatesCut = list.length >= MAX_TEMPLATES;
        this.batch.draw();
      },
      () => {},
    );
  }

  /**
   * Applies task templates to records (the named one, or each record's matching ones): only missing tasks are created,
   * as one transaction with undo. The rows are busy meanwhile; their step columns follow the new tasks live.
   * @param {number[]} ids
   * @param {number} [template]
   */
  async applyTemplatesTo(ids, template) {
    const type = this.type;
    // Records already being applied are left to that run; if all are, say so.
    const free = ids.filter((id) => !this.applying.has(id));
    if (!type || !ids.length) return;
    if (!free.length) {
      showMessage(t("templates.busy"));
      return;
    }
    for (const id of free) this.applying.add(id);
    this.batch.draw();
    this.drawFooter();
    this.scheduleDraw();
    try {
      await applyTemplates(type.key, free, template);
      // The rows shown read their tasks again before they are free (the others when they are shown).
      const view = this.view;
      if (view) {
        for (const id of free) view.staleColumns.add(id);
        await view.refreshShown().catch(() => {});
      }
    } catch (e) {
      showError(e);
    } finally {
      for (const id of free) this.applying.delete(id);
      this.batch.draw();
      this.drawFooter();
      this.scheduleDraw();
    }
  }

  /**
   * The template choices for records: each record's matching templates, then each template by name.
   * @param {number[]} ids
   * @returns {import("../ui/popover.js").MenuItem[]}
   */
  templateItems(ids) {
    const list = this.templates ?? [];
    // The list is read again for the next time (a template added or removed meanwhile).
    queueMicrotask(() => this.refreshTemplates());
    return [
      { label: t("templates.matching"), hint: t("templates.matchingHint"), onSelect: () => void this.applyTemplatesTo(ids) },
      ...(list.length ? [{ heading: t("templates.title") }] : []),
      ...list.map((tpl) => ({ label: tpl.name, ...(tpl.auto ? { hint: t("templates.auto") } : {}), onSelect: () => void this.applyTemplatesTo(ids, tpl.id) })),
      ...(this.templatesCut ? [{ label: t("templates.cut", { max: MAX_TEMPLATES }), disabled: true }] : []),
    ];
  }

  /**
   * The fields a column can show: the thumbnail when the type has sources, then the type's fields. In a project,
   * fields it switched off are left out (ADR-0031); a saved column choice that names them just skips them.
   * @returns {Field[]}
   */
  columnFields() {
    const type = /** @type {EntityType} */ (this.type);
    // Step columns after the type's own fields, hidden until chosen (plan B2).
    const fields = [
      ...usedFields(type.fields).filter((f) => !(f.key === "project" && this.projectId !== null)),
      ...(this.stepModel ? this.steps.map(stepField) : []),
      // A field's rollup suggestion beside it (plan B2), hidden until chosen.
      ...this.rollups().map((r) => rollupField(r.field, r.linked, t)),
    ];
    if (!type.thumbnailSources?.length) return fields;
    /** @type {Field} */
    const thumbnail = { key: THUMBNAIL_KEY, label: t("grid.thumbnail"), type: "thumbnail", required: false, filterable: false, unique: false, builtin: false, description: "" };
    return [thumbnail, ...fields];
  }

  /** @param {string} key */
  fieldOf(key) {
    if (key === THUMBNAIL_KEY) return this.columnFields().find((f) => f.key === key);
    if (key.startsWith(ROLLUP_PREFIX)) {
      const r = this.rollupOf(key);
      return r ? rollupField(r.field, r.linked, t) : undefined;
    }
    if (key.startsWith(STEP_PREFIX)) {
      const step = this.steps.find((s) => s.id === stepIdOf(key));
      return this.stepModel && step ? stepField(step) : undefined;
    }
    if (isPathKey(key)) return this.pathField(key);
    return this.type?.fields.find((f) => f.key === key);
  }

  /**
   * A column through links (plan F2, ADR-0020): the field at the end of the path, under the path's key and label.
   * Read-only here; its values come with the rows (`columns`).
   * @param {string} key
   * @returns {Field | undefined}
   */
  pathField(key) {
    const type = this.type;
    if (!type || !this.schema) return undefined;
    // Cells look their field up on every draw: resolved once per schema.
    if (this.pathCache.schema !== this.schema) this.pathCache = { schema: this.schema, fields: new Map(), targets: new Map() };
    const cached = this.pathCache.fields.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const p = resolvePath(this.schema, type.key, key);
    /** @type {Field | null} */
    const field = p && p.hops > 0 ? { ...p.field, key, label: p.label, builtin: false, editable: false, description: p.field.description || p.label } : null;
    this.pathCache.fields.set(key, field);
    return field ?? undefined;
  }

  /**
   * Editing a cell through links (plan F2): the field at the end of the path, a record holding the cell's value, and
   * a context whose save finds the linked record and saves it there. Null when the reader may not edit that field,
   * when the row's values are not loaded yet, or when the row's link does not lead where the path goes.
   * @param {RecordData} row
   * @param {string} key
   * @returns {{ field: Field, record: RecordData, ctx: import("../ui/fields.js").FieldContext } | null}
   */
  pathEdit(row, key) {
    const shown = this.pathField(key);
    const target = this.pathTarget(key);
    if (!shown || !target || !isEditable(target)) return null;
    const columns = this.view?.columns.get(row.id);
    if (!columns || !pathStarts(row, key)) return null;
    return {
      field: { ...shown, editable: true },
      // The linked record may be in another project: its links are offered as the server decides, not by this page.
      record: { ...row, projectId: null, fields: { [key]: columns[key] } },
      ctx: { ...this.fieldCtx, projectId: null, save: (_record, _field, next) => this.savePath(row, key, target, columns[key], next) },
    };
  }

  /**
   * The real field at the end of a path, with the owner type's settings (editability, choices), cached per schema.
   * @param {string} key
   * @returns {Field | undefined}
   */
  pathTarget(key) {
    if (!this.pathField(key)) return undefined;
    const cached = this.pathCache.targets.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const type = /** @type {EntityType} */ (this.type);
    const target = resolvePath(this.schema, type.key, key)?.field ?? null;
    this.pathCache.targets.set(key, target);
    return target ?? undefined;
  }

  /**
   * Saves a value on the record a path leads to. The path is followed hop by hop with the reader's permissions
   * (GET /api/records); a link that no longer leads to a live record saves nothing. The value shown must still be the
   * linked record's value, else someone changed it meanwhile and the save is refused as a conflict; then it is saved
   * with that record's version, so a change in between is refused too. Undo is offered as usual.
   * @param {RecordData} row
   * @param {string} key
   * @param {Field} field the field at the end of the path
   * @param {unknown} shown the value the cell showed
   * @param {unknown} value
   */
  async savePath(row, key, field, shown, value) {
    this.editing = false;
    const busy = `${row.id}:${key}`;
    if (this.pathSaving.has(busy)) return false;
    this.pathSaving.add(busy);
    try {
      /** @type {RecordData | null} */
      let owner;
      try {
        owner = /** @type {RecordData | null} */ (await followPath(row, key, (t, id) => api("GET", `/records/${t}/${id}`)));
      } catch (e) {
        showError(e instanceof ApiError && e.status === 404 ? t("grid.linkedMissing") : t(errorMessageKey(e)));
        return false;
      }
      if (!owner) {
        showError(t("grid.linkedMissing"));
        return false;
      }
      if (JSON.stringify(owner.fields[field.key] ?? null) !== JSON.stringify(shown ?? null)) {
        showError(t("grid.conflict"));
        void this.view?.refreshColumns([row.id]).catch(() => {});
        return false;
      }
      // The toast names the path ("Link ▸ Shot ▸ Status"), so it is clear another record changed.
      const label = this.pathField(key)?.label ?? field.label;
      const saved = await saveField(owner, { ...field, label }, value);
      if (saved) {
        const columns = this.view?.columns.get(row.id);
        if (columns) columns[key] = value;
        this.scheduleDraw();
        void this.view?.refreshColumns([row.id]).catch(() => {});
      }
      return saved;
    } finally {
      this.pathSaving.delete(busy);
    }
  }

  /**
   * What the view fetches besides the records: thumbnails when shown, and the values of the columns and groups
   * through links (ADR-0020 path columns).
   * @returns {object[]}
   */
  columnSpecs() {
    const config = this.config;
    if (!config) return [];
    /** @type {object[]} */
    const specs = this.hasThumbnail() ? [THUMBNAIL_COLUMN] : [];
    // Columns through links are drawn by the table only; groups too (other modes do not group).
    if (config.viewMode !== "table") return specs;
    const keys = new Set([...config.group.map((g) => g.field).filter(isPathKey), ...config.columns.filter((c) => c.visible && isPathKey(c.key)).map((c) => c.key)]);
    // Groups first: they must be fetched; columns past the server's limit are left empty rather than failing the view.
    for (const key of keys) if (specs.length < MAX_COLUMNS && this.pathField(key)) specs.push({ key, path: key });
    // Shown latest-record query fields (ADR-0097) with the linked record's thumbnail; past the limit, the name alone.
    for (const c of config.columns) {
      const field = c.visible && !isPathKey(c.key) ? this.type?.fields.find((f) => f.key === c.key) : undefined;
      const spec = field && isLatestRecord(field) && this.schema ? linkThumbnailColumn(this.schema, field) : null;
      if (spec && specs.length < MAX_COLUMNS) specs.push(spec);
    }
    // Every shown step column in one spec (ADR-0058).
    const sm = this.stepModel;
    if (sm && specs.length < MAX_COLUMNS) {
      const ids = config.columns.filter((c) => c.visible).map((c) => stepIdOf(c.key)).filter((id) => id !== null);
      const spec = stepTasksSpec(sm, ids, cellFields(sm, config.stepFields));
      if (spec) specs.push(spec);
    }
    // Rollup suggestions of the shown rollup columns (ADR-0058); past the limit they say so in their cells.
    for (const c of config.columns) {
      const field = rollupFieldOf(c.key);
      if (c.visible && field && specs.length < MAX_COLUMNS && this.fieldOf(c.key)) specs.push({ key: c.key, rollup: field });
    }
    return specs;
  }

  /** The column specs as one value, to tell whether the view must be subscribed again. */
  columnsKey() {
    return JSON.stringify(this.columnSpecs());
  }

  /**
   * Adds a column through links at the end, shown, or shows it again when it is there.
   * @param {string} path
   */
  addPathColumn(path) {
    const config = this.config;
    const field = this.pathField(path);
    if (!config || !field) return;
    const before = this.columnsKey();
    const existing = config.columns.find((c) => c.key === path);
    if (existing) existing.visible = true;
    else config.columns.push({ key: path, width: defaultWidth(field, false, { widthOf: this.widthOf }), pinned: false, visible: true });
    this.saveConfig();
    this.table?.drawHead();
    if (before !== this.columnsKey()) this.subscribe();
    else this.scheduleDraw();
  }

  /** Whether thumbnails are shown, so the view has to fetch them. */
  hasThumbnail() {
    const config = this.config;
    if (!config) return false;
    if (config.viewMode === "cards" || config.viewMode === "board") return Boolean(this.type?.thumbnailSources?.length);
    return config.columns.some((c) => c.key === THUMBNAIL_KEY && c.visible);
  }

  // --- Rows ------------------------------------------------------------------------------------

  rowCount() {
    return this.groups ? this.groups.length : (this.view?.ids.length ?? 0);
  }

  /**
   * @param {number} i
   * @returns {Row}
   */
  rowAt(i) {
    return this.groups ? /** @type {Row} */ (this.groups[i]) : { kind: "record", id: /** @type {number} */ (this.view?.ids[i]), index: i };
  }

  flatCount() {
    return this.view?.ids.length ?? 0;
  }

  /** @param {number} i */
  flatIdAt(i) {
    return /** @type {number} */ (this.view?.ids[i]);
  }

  /**
   * The rows just drawn: load their records, or all of them while grouping.
   * @param {number} first
   * @param {number} last
   */
  rowsDrawn(first, last) {
    const view = this.view;
    if (!view) return;
    const fail = (/** @type {unknown} */ e) => showError(t(errorMessageKey(e)));
    if (this.wantsGroups() && view.ids.length <= GROUP_LIMIT) {
      void view.ensure(0, view.ids.length).catch(fail);
      return;
    }
    // Prefetch one page beyond what is drawn so scrolling rarely shows placeholders.
    void view.ensure(first, last + 100).catch(fail);
  }

  wantsGroups() {
    return (this.config?.group.length ?? 0) > 0 && this.config?.viewMode === "table";
  }

  /** Rebuilds the group rows from the records held, when grouping is on. */
  computeGroups() {
    this.groups = null;
    const view = this.view;
    const config = this.config;
    if (!view || !config || !this.wantsGroups() || !view.ready) {
      this.noticeEl.textContent = "";
      return;
    }
    if (view.ids.length > GROUP_LIMIT) {
      this.noticeEl.textContent = t("grid.tooManyToGroup", { max: GROUP_LIMIT });
      return;
    }
    if (view.ids.some((id) => !view.records.has(id))) {
      this.noticeEl.textContent = t("grid.groupLoading");
      void view.ensure(0, view.ids.length).catch(() => {});
      return;
    }
    // Grouping by a query field needs every row's current value: rows marked stale are read again, shown or not
    // (ADR-0070). The groups stay drawn meanwhile and are drawn again as the rows arrive.
    if (view.unverified.size && config.group.some((g) => this.fieldOf(g.field)?.computed)) void view.ensure(0, view.ids.length).catch(() => {});
    // Grouping through links needs every row's column values (rows restored from storage may have none yet).
    if (config.group.some((g) => isPathKey(g.field))) {
      const missing = view.ids.filter((id) => !view.columns.has(id));
      if (missing.length) {
        this.noticeEl.textContent = t("grid.groupLoading");
        if (this.columnsAsked !== view) {
          this.columnsAsked = view;
          void view.refreshColumns(missing).catch(() => {});
        }
        return;
      }
    }
    this.noticeEl.textContent = "";
    this.groups = groupRows(
      view.ids,
      config.group,
      (id, key) => {
        const field = this.fieldOf(key);
        // A group through links reads the row's column value (fetched with the records, ADR-0020).
        const value = isPathKey(key) ? view.columns.get(id)?.[key] : view.records.get(id)?.fields[key];
        return field ? fieldLabelForGroup(value, fieldText(this.schema, field, value), t("filter.noValue")) : { key: "", label: "" };
      },
      config.collapsed,
    );
  }

  /**
   * Opens or closes a group; with Shift, all groups on the page.
   * @param {import("../lib/grouping.js").GroupRow} row
   * @param {boolean} all
   */
  toggleGroup(row, all) {
    const config = this.config;
    if (!config) return;
    if (all) {
      if (row.collapsed) config.collapsed = {};
      else for (const g of this.groups ?? []) if (g.kind === "group") config.collapsed[g.path] = true;
    } else if (row.collapsed) delete config.collapsed[row.path];
    else config.collapsed[row.path] = true;
    this.saveConfig();
    this.scheduleDraw();
  }

  // --- View ------------------------------------------------------------------------------------

  /**
   * Stops drawing the current view and hands it back to the cache, where it stays warm for a while.
   * @param {boolean} [keep] false for a view not worth keeping, such as a half-typed search
   */
  releaseView(keep = true) {
    this.view?.removeEventListener(CHANGE_EVENT, this.onChange);
    this.unsubscribe?.(keep);
    this.unsubscribe = null;
  }

  /**
   * (Re)subscribes the view for the current filter and sort.
   * @param {boolean} [keepPrevious] whether the view shown until now stays warm in the cache
   */
  subscribe(keepPrevious = true) {
    const type = /** @type {EntityType} */ (this.type);
    this.releaseView(keepPrevious);
    const columns = this.columnSpecs();
    this.subscribedColumns = JSON.stringify(columns);
    const filter = viewFilter(this.state, this.projectId, undefined, listKeys(this.schema, type));
    // A view this tab showed recently is still subscribed and current (ADR-0046): it draws at once, nothing refetched.
    const { view, release } = views.open(
      {
        type: type.key,
        ...(filter ? { filter } : {}),
        ...(this.state.sort.length ? { sort: this.state.sort } : {}),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        // With columns the server says when they are stale (ADR-0020).
        ...(columns.length ? { columns } : {}),
      },
      {
        fetchRecords: async (ids) => {
          const { records } = await api("POST", "/query", { type: type.key, filter: { field: "id", op: "in", value: ids }, limit: ids.length, ...(columns.length ? { columns } : {}) });
          const display = type.displayField;
          if (display) for (const r of records) if (r.fields[display]) links.remember(type.key, r.id, String(r.fields[display]));
          return records;
        },
        fetchColumns: columns.length ? async (ids) => (await api("POST", "/columns", { type: type.key, ids, columns })).values : null,
        computed: rereadFields(type.fields),
        volatile: volatileFields(type.fields),
      },
    );
    view.addEventListener(CHANGE_EVENT, this.onChange);
    this.view = view;
    this.unsubscribe = release;
    this.selected = new Set();
    this.pendingSelection = null;
    this.batch.draw();
    // Signed picture URLs last five hours or more; fetching them hourly keeps an open grid's pictures working.
    clearInterval(this.thumbnailTimer);
    if (this.hasThumbnail()) this.thumbnailTimer = setInterval(() => view.markColumnsStale([...view.columns.keys()]), 3600_000);
    const scroller = this.scrollerEl();
    if (scroller) scroller.scrollTop = 0;
    // Another view starts at the top, whatever a rebuild just kept, with no cursor or reveal from the last one.
    this.keptScroll = null;
    this.revealDrill = false;
    if (this.carriedCursor && this.table) {
      this.table.cells.active = null;
      this.table.cells.anchor = null;
    }
    this.carriedCursor = null;
    this.drawToolbar();
    this.scheduleDraw();
    // The filter may have changed: the summaries cover what it matches now.
    this.loadSummaries();
  }

  // --- Conditional formatting (ADR-0089) ---------------------------------------------------------------

  /**
   * The rules compiled for now: again when the rules or the schema changed, or a minute passed (relative dates).
   * @returns {import("../lib/highlights.js").CompiledHighlights | null}
   */
  compiledHighlights() {
    const rules = this.config?.highlights;
    const type = this.type;
    if (!rules?.length || !type || !this.schema) return null;
    const cache = this.highlightCache;
    if (cache && cache.rules === rules && cache.schema === this.schema && Date.now() - cache.compiled.at < RECOMPILE_MS) return cache.compiled;
    const user = currentUser();
    const compiled = compileHighlights(rules, sharedSchema(this.schema), type.key, {
      me: user?.person ?? null,
      now: Date.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(this.myProjectIds ? { myProjects: this.myProjectIds } : {}),
    });
    this.highlightCache = { rules, schema: this.schema, compiled };
    if (compiled.waiting) this.loadMyProjects();
    return compiled;
  }

  /** Loads the reader's projects for "my projects" rules, which are skipped until then (tried again on the next compile). */
  loadMyProjects() {
    if (this.myProjectsLoading) return;
    this.myProjectsLoading = true;
    api("GET", "/me/projects").then(
      (/** @type {{ projects: { id: number }[] }} */ data) => {
        this.myProjectsLoading = false;
        this.myProjectIds = data.projects.map((p) => p.id);
        this.highlightCache = null;
        this.scheduleDraw();
      },
      () => {
        this.myProjectsLoading = false;
      },
    );
  }

  /**
   * What a record's row and cells show: the first matching rule for each, evaluated with the shared evaluator on the
   * rows being drawn only. A delta redraws its row, which reads the rules again.
   * @param {import("../lib/live-view.js").RecordData} record
   */
  marksFor(record) {
    const compiled = this.compiledHighlights();
    return compiled ? marksOf(compiled, record) : NO_MARKS;
  }

  /** Keeps the minute redraw running while there are rules. */
  watchHighlights() {
    clearInterval(this.highlightTimer);
    this.highlightTimer = 0;
    if (this.config?.highlights.length) this.highlightTimer = window.setInterval(() => this.scheduleDraw(), RECOMPILE_MS);
  }

  /** Opens the rules editor; changes apply and are saved at once. */
  openHighlights() {
    const type = this.type;
    if (!type || !this.config) return;
    editHighlights({
      schema: this.schema,
      type,
      rules: this.config.highlights,
      columns: this.config.columns.filter((c) => c.visible).map((c) => ({ key: c.key, label: this.fieldOf(c.key)?.label ?? c.key })),
      broken: () => this.compiledHighlights()?.broken ?? new Set(),
      onChange: (rules) => {
        if (!this.config) return;
        this.config.highlights = rules;
        this.saveConfig();
        this.watchHighlights();
        this.drawToolbar();
        this.scheduleDraw();
      },
    });
  }

  // --- Summaries (plan F3) ------------------------------------------------------------------------------

  /**
   * Asks the server for the columns' summaries over every record the filter matches, and per group when the grid
   * is grouped in a way the server groups too. Keeps them live through `aggregates_stale`.
   */
  loadSummaries() {
    const config = this.config;
    const type = this.type;
    if (!config || !type) return;
    const aggregates = config.viewMode === "table" ? aggregateSpecs(config.summaries, (k) => this.fieldOf(k)) : [];
    if (!aggregates.length) {
      this.summaryTicket++;
      this.summary = null;
      this.summaryWatch?.stop();
      this.summaryWatch = null;
      this.table?.drawFoot();
      this.scheduleDraw();
      return;
    }
    const filter = viewFilter(this.state, this.projectId, undefined, listKeys(this.schema, type));
    const levels = config.group.map((g) => g.field);
    // Deeper groupings than the server takes get totals only.
    const grouped = levels.length > 0 && levels.length <= MAX_SUMMARY_LEVELS && groupsComparable(levels.map((k) => this.fieldOf(k)));
    this.summaryWatch ??= createStaleWatch(() => this.loadSummaries());
    this.summaryWatch.set(type.key, [...aggregates.map((a) => a.key), ...levels].filter(isPathKey), filter);
    const ticket = ++this.summaryTicket;
    const body = {
      type: type.key,
      ...(filter ? { filter } : {}),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      aggregates,
      ...(grouped ? { groupBy: levels, limit: 5000 } : {}),
    };
    api("POST", "/aggregate", body).then(
      (/** @type {{ count: number, values: Record<string, unknown>, groups?: { by: unknown[], count: number, values: Record<string, unknown> }[] }} */ res) => {
        if (ticket !== this.summaryTicket) return;
        /** @type {Map<string, Record<string, unknown>>} */
        const groups = new Map();
        for (const g of res.groups ?? []) groups.set(groupPath(levels, g.by), g.values);
        this.summary = { count: res.count, values: res.values, groups, error: null };
        this.table?.drawFoot();
        this.scheduleDraw();
      },
      (e) => {
        if (ticket !== this.summaryTicket) return;
        this.summary = { count: 0, values: {}, groups: new Map(), error: t(errorMessageKey(e)) };
        this.table?.drawFoot();
        this.scheduleDraw();
      },
    );
  }

  /**
   * A summary value as a cell shows it: a status breakdown as a bar of status colors (counts on hover), counts as
   * numbers, the rest in the field's own format.
   * @param {string} key the column key
   * @param {unknown} value
   * @returns {Node | string}
   */
  summaryNode(key, value) {
    const field = this.fieldOf(key);
    const op = this.config?.summaries[key]?.op;
    if (!field || !op || value === undefined) return "";
    if (op === "breakdown" && Array.isArray(value)) return breakdownBar(this.schema, field, /** @type {{ value: unknown, count: number }[]} */ (value));
    if (value === null) return h("span", { class: "ct-muted" }, "—");
    if (op === "count_value" || op === "count_empty" || op === "count_distinct") return h("span", { class: "ct-num" }, new Intl.NumberFormat(locale()).format(Number(value)));
    return h("span", { class: "ct-num" }, fieldText(this.schema, field, value));
  }

  /**
   * Sets or clears a column's summary.
   * @param {string} key
   * @param {string | null} op
   */
  setSummary(key, op) {
    const config = this.config;
    if (!config) return;
    if (op) config.summaries[key] = { op };
    else delete config.summaries[key];
    // The old value is not drawn in the new operation's format while the new one loads.
    if (this.summary) {
      delete this.summary.values[key];
      for (const values of this.summary.groups.values()) delete values[key];
      this.table?.drawFoot();
      this.scheduleDraw();
    }
    this.saveConfig();
    this.loadSummaries();
  }

  /**
   * The summary menu of a column: the operations its field allows, and none.
   * @param {string} key
   * @returns {import("../ui/popover.js").MenuItem[]}
   */
  summaryItems(key) {
    const field = this.fieldOf(key);
    if (!field) return [];
    const current = this.config?.summaries[key]?.op ?? null;
    // A new summary past what one request takes is not offered.
    const full = current === null && Object.keys(this.config?.summaries ?? {}).length >= MAX_SUMMARIES;
    return [
      { label: t("summary.none"), active: current === null, onSelect: () => this.setSummary(key, null) },
      ...summaryOps(field).map((op) => ({ label: t(`summary.op.${op}`), active: op === current, disabled: full, ...(full ? { hint: t("summary.full", { count: MAX_SUMMARIES }) } : {}), onSelect: () => this.setSummary(key, op) })),
    ];
  }

  scrollerEl() {
    return this.table?.el ?? this.cards?.win.scroller ?? this.list?.el ?? null;
  }

  /** @param {import("../lib/grid-state.js").GridState} state */
  update(state) {
    // Each pause in typing a search makes a view; the previous search text is not worth keeping subscribed.
    const keepPrevious = state.q === this.state.q || this.state.q === "";
    this.state = state;
    this.pendingScroll = null;
    replaceAddress(location.pathname + writeGridState(state));
    this.subscribe(keepPrevious);
    this.table?.drawHead();
    this.viewsMenu.draw();
  }

  /** @param {boolean} [apply] false when the page goes away: Ctrl-collected ticks are dropped */
  closeFacets(apply = true) {
    this.facets?.destroy(apply);
    this.facets = null;
  }

  /**
   * The filter changed outside the panel (the Filter button's menu): the panel's ticks and counts follow.
   * @param {import("../lib/grid-state.js").GridState} state
   */
  updateFromOutside(state) {
    this.update(state);
    this.facets?.refresh();
  }

  /** Whether the Filters panel is docked on this screen: a desktop page with a table or cards. */
  docksFacets() {
    return !this.phone.matches && this.config?.viewMode !== "list";
  }

  /**
   * Shows or hides the docked Filters panel; it takes the inspector's place on the right, one at a time.
   * @param {boolean} on
   */
  setFiltersPanel(on) {
    const config = this.config;
    if (!config) return;
    config.filters = on;
    if (on) {
      config.inspector = false;
      config.gantt = false;
    }
    this.closeDrill(false);
    this.saveConfig();
    this.buildBody();
  }

  /**
   * Stores the layout. Any save but the one applying a default view makes it the person's own (ADR-0065).
   * @param {boolean} [fromDefault]
   */
  saveConfig(fromDefault = false) {
    if (this.config) this.config.fromDefault = fromDefault;
    if (this.type && this.config) saveConfig(this.type.key, this.config);
    this.viewsMenu.draw();
  }

  /** @param {string} key */
  sortBy(key) {
    this.update({ ...this.state, sort: nextSort(this.state.sort, key) });
  }

  /**
   * @param {RecordData} record
   * @param {Field} field
   * @param {unknown} value
   */
  save(record, field, value) {
    this.editing = false;
    return saveField(record, field, value, (saved) => {
      this.view?.put(saved);
      this.scheduleDraw();
    });
  }

  /**
   * Opens a record from the row menu: on a phone over the page, as a tap does; elsewhere its page.
   * @param {number} id
   * @param {string} href
   */
  openRecord(id, href) {
    if (this.phone.matches) this.openInSheet(id);
    else navigate(href);
  }

  /**
   * The drawn table cell of a row's column, if it is on screen.
   * @param {number} id
   * @param {string} key
   * @returns {HTMLElement | null}
   */
  cellElement(id, key) {
    const row = this.table?.el.querySelector(`.ct-table__row[data-id="${id}"]`);
    return /** @type {HTMLElement | null} */ (row ? [...row.querySelectorAll("[data-field]")].find((c) => /** @type {HTMLElement} */ (c).dataset.field === key) ?? null : null);
  }

  /**
   * Opens the row menu from the keyboard or a row's "⋯" button: under the row (its cell of the column when given), or
   * at the button.
   * @param {number} id
   * @param {string | null} field
   * @param {Element} [button]
   */
  openRowMenuAt(id, field, button) {
    if (button) return openRowMenu(this, id, { field, anchor: button });
    const row = /** @type {HTMLElement | null} */ (this.body.querySelector(`[data-id="${id}"]`));
    const r = (field ? this.cellElement(id, field) : null)?.getBoundingClientRect() ?? row?.getBoundingClientRect() ?? this.body.getBoundingClientRect();
    return openRowMenu(this, id, { field, point: { x: r.left + 24, y: Math.min(r.bottom, window.innerHeight - 8) } });
  }

  /** "Add to…" a list (ADR-0043) with the selection in the order on screen; collapsed groups are left out of `shown`. */
  addToList() {
    const type = this.type;
    if (!type || !this.schema) return;
    const shown = this.view?.ready ? [...this.order()] : [];
    void openAddToList({ schema: /** @type {any} */ (this.schema), typeKey: type.key, projectId: this.projectId, selected: selectedInOrder(this), shown });
  }

  /** @param {RecordData} record */
  titleHref(record) {
    // The projects directory: a project's name goes into the project.
    if (record.type === "project") return `/projects/${record.id}`;
    return recordHref(this.schema, { type: record.type, id: record.id }, this.projectId ?? record.projectId);
  }

  /**
   * The second line under a record's name: its first long text the project uses (ADR-0031).
   * @param {RecordData} record
   */
  subtitle(record) {
    const field = usedFields(this.type?.fields ?? []).find((f) => f.type === "longtext" && !f.builtin);
    const value = field ? record.fields[field.key] : null;
    return typeof value === "string" ? value : "";
  }

  // --- Selection -------------------------------------------------------------------------------

  /** The rows in display order, for Shift ranges. */
  order() {
    // The board's order is column by column, so a Shift range stays within what is on screen.
    if (this.board) return this.board.order();
    if (!this.groups) return this.view?.ids ?? [];
    return this.groups.flatMap((r) => (r.kind === "record" ? [r.id] : []));
  }

  /**
   * @param {number} id
   * @param {MouseEvent | KeyboardEvent} e
   */
  onRowClick(id, e) {
    this.pendingSelection = null;
    const result = clickSelection(this.selected, this.order(), id, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }, this.anchor);
    this.selected = result.selected;
    this.anchor = result.anchor;
    this.inspect(id);
    if (this.phone.matches && !e.ctrlKey && !e.shiftKey) this.openInSheet(id);
    this.selectionChanged();
  }

  /**
   * Selects these rows, or adds them to the selection with `add` (ADR-0071: a marquee over the Gantt's bars).
   * @param {readonly number[]} ids
   * @param {boolean} add
   */
  selectRows(ids, add) {
    this.pendingSelection = null;
    this.selected = add ? new Set([...this.selected, ...ids]) : new Set(ids);
    if (ids.length) this.anchor = /** @type {number} */ (ids[0]);
    this.selectionChanged();
  }

  /**
   * Selects these rows as soon as the view shows them all (or what it shows of them after a few seconds: a copy the
   * view's filter leaves out never comes), and scrolls the first into sight.
   * @param {readonly number[]} ids
   */
  selectWhenShown(ids) {
    this.pendingSelection = ids.length ? { ids: [...ids], until: Date.now() + SELECT_WAIT } : null;
    this.scheduleDraw();
    // A last look when nothing else draws the grid meanwhile.
    setTimeout(() => this.pendingSelection && this.scheduleDraw(), SELECT_WAIT + 50);
  }

  /**
   * Applies the pending selection when its rows are in the view. Returns the first selected row, or null when the
   * selection did not change.
   * @param {import("../lib/live-view.js").LiveView} view
   */
  takePendingSelection(view) {
    const pending = this.pendingSelection;
    if (!pending || !view.ready) return null;
    const shown = pending.ids.filter((id) => view.has(id));
    if (shown.length < pending.ids.length && Date.now() < pending.until) return null;
    this.pendingSelection = null;
    if (!shown.length) return null;
    const first = /** @type {number} */ (shown[0]);
    this.selected = new Set(shown);
    this.anchor = first;
    this.inspect(first);
    return first;
  }

  /**
   * Scrolls a record's row into sight in the table, the list or the cards when it is out of it.
   * @param {number} id
   */
  reveal(id) {
    const flat = this.view?.position(id) ?? -1;
    // The table draws group rows among the records; the list and the cards draw the records alone.
    const index = this.table && this.groups ? this.groups.findIndex((r) => r.kind === "record" && r.id === id) : flat;
    if (index >= 0) (this.table ?? this.list ?? this.cards)?.win.reveal(index);
  }

  /** @param {number} id */
  inspect(id) {
    if (this.inspected === id) return;
    this.inspected = id;
    this.drawDetail();
  }

  selectionChanged() {
    // The person's own selection replaces copies still on their way (Escape, the batch bar's Clear, a marquee).
    this.pendingSelection = null;
    this.batch.draw();
    this.drawFooter();
    this.scheduleDraw();
  }

  /**
   * On a phone a record opens over the page; pull its handle down to return.
   * @param {number} id
   */
  openInSheet(id) {
    const type = this.type;
    if (!type) return;
    const content = createRecordView();
    content.setRecord({ schema: this.schema, type, id, projectId: this.projectId, chosen: true });
    this.sheet?.close();
    this.sheet = openSheet({ content, label: type.label, onClose: () => (this.sheet = null) });
  }

  // --- Drawing ---------------------------------------------------------------------------------

  /** Builds the parts for the current view mode. */
  buildBody() {
    const config = this.config;
    if (!config) return;
    // A rebuild for the same view (a right pane opened, switched or closed) keeps the scroll position and the cell
    // cursor; the new scroller takes them once its rows are drawn.
    const builtFor = `${config.viewMode}:${this.phone.matches ? "phone" : "wide"}`;
    // Only a drawn view's position is kept, and a Back/Forward position still waiting to be applied wins.
    const shown = builtFor === this.builtFor && this.view?.ready && this.view.ids.length && this.pendingScroll === null;
    const before = shown ? this.scrollerEl() : null;
    const cards = this.cards;
    this.keptScroll = before
      ? { top: before.scrollTop, left: before.scrollLeft, ...(cards ? { index: Math.floor(before.scrollTop / cards.win.o.height()) * Math.max(1, cards.win.o.perRow?.() ?? 1) } : {}) }
      : null;
    const cursor = builtFor === this.builtFor && this.table ? { active: this.table.cells.active, anchor: this.table.cells.anchor } : null;
    this.carriedCursor = cursor;
    this.builtFor = builtFor;
    this.table = null;
    this.cards = null;
    this.board?.dispose();
    this.board = null;
    this.list = null;
    this.detail = null;
    this.gantt?.dispose();
    this.gantt = null;
    const parts = [];
    if (config.viewMode === "table") {
      this.table = new TableView(this);
      if (cursor) Object.assign(this.table.cells, cursor);
      this.table.drawHead();
      parts.push(this.table.el);
    } else if (config.viewMode === "cards") {
      this.cards = new CardsView(this);
      this.cards.drawHead();
      parts.push(this.cards.el);
    } else if (config.viewMode === "board") {
      this.board = new BoardView(this);
      this.board.drawHead();
      parts.push(this.board.el);
    } else {
      this.list = new RecordList({
        count: () => this.flatCount(),
        idAt: (i) => this.flatIdAt(i),
        isActive: (id) => this.inspected === id,
        isDrill: (id) => this.drillSource?.id === id,
        ready: () => Boolean(this.view?.ready),
        drawn: (first, last) => this.rowsDrawn(first, last),
        draw: (id) => this.drawListRow(id),
        mark: (id) => {
          const record = this.view?.records.get(id);
          return record ? (this.marksFor(record).row?.color ?? null) : null;
        },
        onClick: (id, e) => this.onRowClick(id, e),
        onMenu: (id, at) => void openRowMenu(this, id, at),
      });
      const pane = h("div", { class: "ct-page__list-pane" }, this.list.el);
      pane.style.width = this.phone.matches ? "100%" : `${config.listWidth}px`;
      parts.push(pane);
      if (!this.phone.matches) {
        parts.push(
          splitResizer({
            label: t("grid.resizePanel"),
            get: () => config.listWidth,
            set: (w) => {
              config.listWidth = w;
              pane.style.width = `${w}px`;
            },
            done: () => this.saveConfig(),
            min: 240,
            max: 600,
          }),
        );
      }
    }
    this.closeFacets();
    if (this.drillTarget && !this.phone.matches) parts.push(...this.buildDrillPane(config));
    else if (this.hasGantt() && config.gantt) parts.push(...this.buildGanttPane(config));
    else if (this.docksFacets() && config.filters) parts.push(...this.buildFiltersPane(config));
    else if (!this.phone.matches && (config.viewMode === "list" || config.inspector)) parts.push(...this.buildDetailPane(config));
    render(this.body, parts);
    const scroller = this.scrollerEl();
    scroller?.addEventListener("scroll", () => keepScroll(scroller.scrollTop), { passive: true });
    // The Gantt's rows follow the table's scroll.
    if (this.gantt && this.table) this.table.el.addEventListener("scroll", () => this.gantt?.syncFrom(), { passive: true });
    this.drawToolbar();
    this.drawFooter();
    this.drawDetail();
    this.scheduleDraw();
  }

  /** Whether the Gantt panel can be shown: the task type's page, a table, a desktop screen. */
  hasGantt() {
    return this.ganttModel !== null && this.config?.viewMode === "table" && !this.phone.matches;
  }

  /**
   * Shows or hides the Gantt panel; like the Filters panel and the inspector, one on the right at a time.
   * @param {boolean} on
   */
  setGantt(on) {
    const config = this.config;
    if (!config) return;
    config.gantt = on;
    if (on) {
      config.filters = false;
      config.inspector = false;
    }
    this.closeDrill(false);
    this.saveConfig();
    this.buildBody();
  }

  /**
   * The Gantt panel (plan B4), on the right of the table, its rows scrolled with the table's.
   * @param {PageConfig} config
   */
  buildGanttPane(config) {
    const gantt = new GanttPane(this, /** @type {import("../lib/gantt.js").GanttModel} */ (this.ganttModel));
    this.gantt = gantt;
    gantt.el.style.width = `${config.ganttWidth}px`;
    return [
      splitResizer({
        label: t("grid.resizePanel"),
        invert: true,
        get: () => config.ganttWidth,
        set: (w) => {
          config.ganttWidth = w;
          gantt.el.style.width = `${w}px`;
        },
        done: () => this.saveConfig(),
        min: 320,
        max: 1600,
      }),
      gantt.el,
    ];
  }

  /**
   * The docked Filters panel (plan F1), in the inspector's slot and width.
   * @param {PageConfig} config
   */
  buildFiltersPane(config) {
    const type = /** @type {EntityType} */ (this.type);
    const facets = createFacets({
      schema: this.schema,
      type,
      projectId: this.projectId,
      docked: true,
      state: () => this.state,
      update: (state) => this.update(state),
      sections: () => config.filterSections,
      studio: () => this.studioSections,
      setSections: (keys) => {
        config.filterSections = keys;
        this.saveConfig();
      },
      onClose: () => this.setFiltersPanel(false),
    });
    this.facets = facets;
    const pane = h("aside", { class: "ct-page__filters", "aria-label": t("grid.filter") }, facets.el);
    pane.style.width = `${config.inspectorWidth}px`;
    return [
      splitResizer({
        label: t("grid.resizePanel"),
        invert: true,
        get: () => config.inspectorWidth,
        set: (w) => {
          config.inspectorWidth = w;
          pane.style.width = `${w}px`;
        },
        done: () => this.saveConfig(),
        min: 220,
        max: 680,
      }),
      pane,
    ];
  }

  /**
   * The right pane: the inspector, or the list's detail.
   * @param {PageConfig} config
   */
  buildDetailPane(config) {
    const inList = config.viewMode === "list";
    const detail = createRecordView();
    detail.classList.add(inList ? "ct-page__detail" : "ct-page__inspector");
    this.detail = detail;
    if (inList) return [detail];
    detail.style.width = `${config.inspectorWidth}px`;
    return [
      splitResizer({
        label: t("grid.resizePanel"),
        invert: true,
        get: () => config.inspectorWidth,
        set: (w) => {
          config.inspectorWidth = w;
          detail.style.width = `${w}px`;
        },
        done: () => this.saveConfig(),
        min: 260,
        max: 680,
      }),
      detail,
    ];
  }

  /**
   * Shows the records behind a query field's value (ADR-0104): in the right pane on a desktop (in place when it is
   * open), in the sheet on a phone; latest of a field opens its record.
   * @param {RecordData} record the source record
   * @param {Field} field
   */
  openDrill(record, field) {
    const target = { schema: this.schema, projectId: this.projectId, record, field };
    if (drillKind(field) === "record") return void openLatest(target);
    if (this.phone.matches) {
      this.sheet?.close();
      this.sheet = openDrillSheet(target);
      return;
    }
    // What the pane shows now: a list's own query field may have replaced the value first clicked.
    const shown = this.drillPane?.target ?? this.drillTarget;
    const same = sameDrill(shown ? { source: shown.record, field: shown.field.key } : null, { source: record, field: field.key });
    if (this.drillPane?.el.isConnected) {
      if (!same) {
        this.drillTarget = target;
        this.drillPane.show(target);
      }
      return;
    }
    this.drillTarget = target;
    this.revealDrill = true;
    this.buildBody();
  }

  /** Scrolls the open records list's source cell into sight in the table, when it is there. */
  revealDrillCell() {
    const table = this.table;
    const source = this.drillSource;
    if (!table || !source) return;
    const row = table.cells.rowOf(source.id);
    const col = table.drawn.findIndex((c) => c.key === source.field);
    if (row < 0 || col < 0) return;
    table.cells.reveal({ row, col });
    this.drawRows();
  }

  /**
   * Closes the records list; the pane shows again what the page config puts there.
   * @param {boolean} [rebuild] false when the caller rebuilds the body itself
   */
  closeDrill(rebuild = true) {
    if (!this.drillTarget && !this.drillPane) return;
    this.drillTarget = null;
    this.revealDrill = false;
    this.drillPane?.dispose();
    this.drillPane = null;
    if (rebuild) this.buildBody();
    // The source row's mark goes with the list.
    else this.scheduleDraw();
  }

  /**
   * The records list in the inspector's slot and width.
   * @param {PageConfig} config
   */
  buildDrillPane(config) {
    const target = /** @type {import("./entity/query-records.js").DrillTarget} */ (this.drillTarget);
    let pane = this.drillPane;
    if (!pane) {
      pane = new QueryRecords({ docked: true, onClose: () => this.closeDrill(), onShow: () => this.scheduleDraw() });
      this.drillPane = pane;
      pane.show(target);
    } else if (pane.target) this.drillTarget = pane.target;
    const el = pane.el;
    el.classList.add("ct-page__drill");
    el.style.width = `${config.inspectorWidth}px`;
    return [
      splitResizer({
        label: t("grid.resizePanel"),
        invert: true,
        get: () => config.inspectorWidth,
        set: (w) => {
          config.inspectorWidth = w;
          el.style.width = `${w}px`;
        },
        done: () => this.saveConfig(),
        min: 260,
        max: 680,
      }),
      el,
    ];
  }

  drawDetail() {
    const type = this.type;
    if (!this.detail || !type) return;
    const id = this.inspected ?? this.view?.ids[0] ?? null;
    if (id === null) {
      this.detail.clear();
      return;
    }
    // Only a row the person picked is a recent record (ADR-0090), not the first row shown by itself.
    this.detail.setRecord({ schema: this.schema, type, id, projectId: this.projectId, compact: this.config?.viewMode !== "list", chosen: this.inspected !== null && this.inspected !== undefined });
  }

  /** @param {number} id */
  drawListRow(id) {
    const record = this.view?.records.get(id);
    const type = /** @type {EntityType} */ (this.type);
    if (!record) return [h("span", { class: "ct-table__placeholder" })];
    const display = type.displayField ? type.fields.find((f) => f.key === type.displayField) : undefined;
    const status = usedFields(type.fields).find((f) => f.type === "status");
    const link = usedFields(type.fields).find((f) => f.type === "entity" && !f.builtin && record.fields[f.key]);
    return [
      h(
        "div",
        { class: "ct-record-row__top" },
        h("span", { class: "ct-table__title" }, display ? fieldText(this.schema, display, record.fields[display.key]) || `#${id}` : `#${id}`),
        h(
          "span",
          { class: "ct-record-row__end" },
          status && record.fields[status.key] ? fieldView(status, record, this.fieldCtx) : null,
          h("button", { type: "button", class: "ct-row-more ct-record-row__more", tabindex: "-1", title: t("rowMenu.label"), "aria-label": t("rowMenu.label"), "aria-haspopup": "menu", "data-row-menu": "" }, icon("more", { size: 16 })),
        ),
      ),
      // The description, or the first link when there is none: something that tells rows apart.
      h("p", { class: "ct-record-row__text" }, this.subtitle(record) || (link ? fieldText(this.schema, link, record.fields[link.key]) : "")),
    ];
  }

  drawToolbar() {
    const type = this.type;
    const config = this.config;
    if (!type || !config) return;
    const sortN = this.state.sort.length;
    render(
      this.toolbarLeft,
      iconButton({
        icon: MODE_ICONS[config.viewMode],
        label: t("grid.viewMode"),
        haspopup: true,
        class: "ct-tool--accent",
        onclick: (e) => {
          const anchor = /** @type {Element} */ (e.currentTarget);
          void openMenu({
            anchor,
            items: [
              ...VIEW_MODES.map((mode) => ({
                label: t(MODE_LABELS[mode]),
                icon: MODE_ICONS[mode],
                active: mode === config.viewMode,
                onSelect: () => this.setViewMode(mode),
              })),
              // Row density applies to the table; the cards are the media view already.
              ...(config.viewMode === "table"
                ? [
                    { separator: true },
                    { heading: t("grid.density") },
                    ...DENSITIES.map((d) => ({ label: t(DENSITY_LABELS[d]), active: d === config.density, onSelect: () => this.setDensity(d) })),
                  ]
                : []),
              { separator: true },
              { label: t("highlights.menu"), icon: "palette", hint: config.highlights.length ? String(config.highlights.length) : "", onSelect: () => this.openHighlights() },
              // A phone's toolbar keeps only search, New and Filter; the other tools are here, in the menu always on screen.
              ...(this.phone.matches ? [{ separator: true }, ...this.phoneToolItems(anchor)] : []),
            ],
          });
        },
      }),
      h("h1", { class: "ct-toolbar__title", tabindex: "-1" }, type.labelPlural),
      this.viewsMenu.button,
      h("span", { class: "ct-count ct-num" }, this.view?.ready ? this.view.ids.length : "…"),
      config.group.length
        ? h(
            "button",
            { type: "button", class: "ct-badge-button ct-badge-button--group", title: t("grid.clearGroup"), onclick: () => this.setGroup([]) },
            icon("layers", { size: 12 }),
            t("grid.grouped", { fields: config.group.map((g) => this.fieldOf(g.field)?.label ?? g.field).join(" > ") }),
            icon("x", { size: 11 }),
          )
        : null,
      sortN > 1
        ? h(
            "button",
            { type: "button", class: "ct-badge-button ct-badge-button--sort", title: t("grid.clearSort"), onclick: () => this.update({ ...this.state, sort: [] }) },
            icon("sort", { size: 12 }),
            t("grid.sorted", { count: sortN }),
            icon("x", { size: 11 }),
          )
        : null,
    );
    const filters = activeFilterCount(this.state);
    const filterButton = iconButton({
      icon: "filter",
      label: t("grid.filter"),
      text: filters ? t("grid.filterCount", { count: filters }) : t("grid.filter"),
      // Highlighted whenever a filter applies (the owner's choice: no chips over the grid; the panel shows what is ticked).
      active: filters > 0,
      haspopup: true,
      class: "ct-tool--text",
      onclick: (e) => {
        if (this.docksFacets()) {
          // Over the records list (ADR-0104), the button brings the panel back.
          this.setFiltersPanel(this.drillTarget ? true : !config.filters);
          return;
        }
        openFacets({
          anchor: /** @type {HTMLElement} */ (e.currentTarget),
          schema: this.schema,
          type,
          projectId: this.projectId,
          state: () => this.state,
          update: (state) => this.update(state),
          sections: () => config.filterSections,
          studio: () => this.studioSections,
          setSections: (keys) => {
            config.filterSections = keys;
            this.saveConfig();
          },
        });
      },
    });
    // On a desktop the button docks the panel on the right (plan F1): its pressed state is the panel's, while the
    // highlight still says a filter applies.
    if (this.docksFacets()) {
      filterButton.removeAttribute("aria-haspopup");
      filterButton.setAttribute("aria-pressed", String(config.filters && !this.drillTarget));
    }
    // Right-click, or a long press on a touch screen: "Clear all filters" and the advanced builder.
    filterButtonMenu(filterButton, { schema: this.schema, type, state: () => this.state, update: (state) => this.updateFromOutside(state) });
    render(
      this.toolbarTools,
      // A new record of the type, with the create form shared with the reader's role (ADR-0069).
      this.schema && canCreateHere(type, this.projectId)
        ? iconButton({
            icon: "plus",
            label: t("create.new", { type: type.label }),
            onclick: () => void openCreateRecord({ schema: /** @type {any} */ (this.schema), type, projectId: this.projectId }).catch((e) => showError(e)),
          })
        : null,
      filterButton,
      // Ordered lists that take this type's records (a playlist's versions; ADR-0043). On a phone it is in the view menu.
      !this.phone.matches && this.canAddToListHere()
        ? iconButton({
            icon: "list-plus",
            label: t("addToList.title"),
            haspopup: true,
            onclick: () => this.addToList(),
          })
        : null,
      // The columns menu; on a phone it is in the view menu.
      !this.phone.matches
        ? iconButton({
            icon: "columns",
            label: t("grid.fields"),
            haspopup: true,
            onclick: (e) =>
              void openMenu({
                anchor: /** @type {Element} */ (e.currentTarget),
                align: "end",
                items: this.fieldItems(),
              }),
          })
        : null,
      // The page as CSV: its filter, sort, visible columns and groups (ADR-0084). Busy while one runs. On a phone it is
      // in the view menu instead.
      !this.phone.matches ? (() => {
        const b = iconButton({ icon: "download", label: this.exporting ? t("exportCsv.running") : t("exportCsv.action"), onclick: () => void exportCsv(this) });
        if (this.exporting) {
          b.disabled = true;
          b.setAttribute("aria-busy", "true");
        }
        return b;
      })() : null,
      // Import records into this type from a CSV or an edit list (ADR-0063).
      !this.phone.matches
        ? h("a", { class: "ct-tool", href: importPath(type.key, this.projectId), title: t("grid.import"), "aria-label": t("grid.import") }, icon("list-plus"))
        : null,
      // The Gantt panel of the tasks page (plan B4).
      this.hasGantt()
        ? iconButton({
            icon: "gantt",
            label: t("gantt.title"),
            active: config.gantt && !this.drillTarget,
            onclick: () => this.setGantt(this.drillTarget ? true : !config.gantt),
          })
        : null,
      !this.phone.matches && config.viewMode !== "list"
        ? iconButton({
            icon: config.inspector && !this.drillTarget ? "panel-close" : "panel-open",
            label: t("grid.inspector"),
            active: config.inspector && !this.drillTarget,
            onclick: () => {
              // Over the records list (ADR-0104), the button brings the inspector back.
              config.inspector = this.drillTarget ? true : !config.inspector;
              this.closeDrill(false);
              // One panel on the right at a time: the inspector takes the Filters panel's place.
              if (config.inspector) {
                config.filters = false;
                config.gantt = false;
              }
              this.saveConfig();
              this.buildBody();
            },
          })
        : null,
    );
  }

  /** Whether this type's records can go into an ordered list here (a playlist's versions; ADR-0043). */
  canAddToListHere() {
    return Boolean(this.schema && this.type && canAddToList(this.schema, this.type.key, this.projectId));
  }

  /**
   * The toolbar tools a phone has no room for, as view menu items: Fields, Add to a list, Export CSV. The Fields menu
   * opens from the view button, as its own menu rather than a submenu, which would cover the menu on a narrow screen.
   * @param {Element} anchor the view button
   * @returns {import("../ui/popover.js").MenuItem[]}
   */
  phoneToolItems(anchor) {
    return [
      { label: t("grid.fields"), icon: "columns", onSelect: () => void openMenu({ anchor, items: this.fieldItems() }) },
      ...(this.canAddToListHere() ? [{ label: t("addToList.title"), icon: "list-plus", onSelect: () => this.addToList() }] : []),
      // ADR-0084: busy while an export runs.
      { label: this.exporting ? t("exportCsv.running") : t("exportCsv.action"), icon: "download", disabled: Boolean(this.exporting), onSelect: () => void exportCsv(this) },
    ];
  }

  /** @param {import("../lib/page-config.js").ViewMode} mode */
  setViewMode(mode) {
    const config = this.config;
    if (!config) return;
    const before = this.columnsKey();
    config.viewMode = mode;
    this.saveConfig();
    this.buildBody();
    if (before !== this.columnsKey()) this.subscribe();
    // Summaries are drawn by the table only.
    else this.loadSummaries();
  }

  /** @param {import("../lib/page-config.js").Density} density */
  setDensity(density) {
    const config = this.config;
    if (!config || config.density === density) return;
    config.density = density;
    this.saveConfig();
    // Only the row height and the thumbnail column change: the scroll position and the inspector stay.
    if (this.table && config.viewMode === "table") {
      this.table.drawHead();
      this.scheduleDraw();
    } else this.buildBody();
  }

  /** @param {{ field: string, dir: "asc" | "desc" }[]} group */
  setGroup(group) {
    const config = this.config;
    if (!config) return;
    const before = this.columnsKey();
    config.group = group;
    config.collapsed = {};
    this.saveConfig();
    // Grouping through a link needs that path's values with the rows.
    if (before !== this.columnsKey()) {
      this.subscribe();
      return;
    }
    this.drawToolbar();
    this.scheduleDraw();
    // Group headers show the summaries per group.
    this.loadSummaries();
  }

  drawFooter() {
    const view = this.view;
    const state = realtime.state;
    render(
      this.footer,
      h("span", {}, t("grid.records"), " ", h("strong", {}, view?.ready ? view.ids.length : "…")),
      h("span", {}, t("grid.selected"), " ", h("strong", { class: "ct-page__footer-accent" }, this.selected.size)),
      h("span", { class: "ct-page__live", "data-state": state, role: "status" }, t(state === "live" ? "grid.live" : state === "connecting" ? "grid.connecting" : "grid.offline")),
      view?.error ? h("span", { class: "ct-page__footer-error", role: "alert" }, t("grid.viewError")) : null,
      // Templates being applied stay visible to the end, whatever is selected meanwhile.
      this.applying.size ? h("span", { role: "status" }, t("templates.applyingCount", { count: this.applying.size })) : null,
    );
  }

  scheduleDraw() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  }

  draw() {
    const view = this.view;
    if (!view || !this.type || this.editing) return;
    // The server's message is English and for diagnosis; the person sees a translated one.
    if (view.error) console.warn(`view refused: ${view.error}`);
    // Records that left the view leave the selection, so a bulk edit never counts them.
    const taken = this.takePendingSelection(view);
    const selectedBefore = this.selected.size;
    for (const id of this.selected) if (view.ready && !view.has(id)) this.selected.delete(id);
    if (taken !== null || this.selected.size !== selectedBefore) {
      this.batch.draw();
      this.drawFooter();
    }
    this.computeGroups();
    // The minute redraw follows the rules however they changed (the editor, a saved view, another tab's layout).
    if (Boolean(this.highlightTimer) !== Boolean(this.config?.highlights.length)) this.watchHighlights();
    this.table?.drawHead();
    this.drawRows();
    // Scrolled to once the rows (and the scroller's height) include the copies.
    if (taken !== null) this.reveal(taken);
    if (view.ready && view.ids.length) {
      markFirstRows(view.hydrated ? "cache" : "network", view.ids.slice(0, 20).every((id) => view.records.has(id)));
      const scroller = this.scrollerEl();
      if (this.pendingScroll !== null && scroller) {
        scroller.scrollTop = this.pendingScroll;
        this.pendingScroll = null;
        this.drawRows();
      }
      // The rebuild is settled: a later new view (a search) leaves the cursor where the person has it.
      this.carriedCursor = null;
      const kept = this.keptScroll;
      if (kept && scroller) {
        this.keptScroll = null;
        if (kept.index !== undefined && this.cards) this.cards.win.reveal(kept.index, true);
        else scroller.scrollTop = kept.top;
        scroller.scrollLeft = kept.left;
        this.drawRows();
      }
      if (this.revealDrill) {
        this.revealDrill = false;
        this.revealDrillCell();
      }
    }
    const count = this.toolbarLeft.querySelector(".ct-count");
    if (count) count.textContent = view.ready ? String(view.ids.length) : "…";
    this.drawFooter();
    if (this.detail && this.inspected === null && view.ids.length) this.drawDetail();
  }

  drawRows() {
    this.table?.win.draw();
    this.gantt?.draw();
    this.cards?.win.draw();
    this.board?.draw();
    this.list?.win.draw();
  }

  // --- Column menu -----------------------------------------------------------------------------

  /**
   * The fields as a check list, plus adding one for administrators.
   * @returns {import("../ui/popover.js").MenuItem[]}
   */
  fieldItems() {
    const config = /** @type {PageConfig} */ (this.config);
    const type = /** @type {EntityType} */ (this.type);
    return [
      ...(currentUser()?.isAdmin
        ? [
            {
              label: t("grid.addField"),
              icon: "plus",
              onSelect: () => void addField(this.schema, type),
            },
            { separator: true },
          ]
        : []),
      // Fields of linked records as columns (plan F2): the same nested picker as the filter sections.
      { label: t("grid.addLinkedField"), icon: "plus", submenu: () => this.linkedFieldItems(type, "", 0) },
      ...(this.stepModel ? [{ label: t("steps.menu"), icon: "layers", hint: `${config.columns.filter((c) => c.visible && stepIdOf(c.key) !== null).length}/${this.steps.length}`, submenu: () => this.stepItems() }] : []),
      { heading: t("grid.toggleColumns") },
      ...config.columns.filter((c) => stepIdOf(c.key) === null).map((c) => {
        const field = this.fieldOf(c.key);
        return {
          label: field?.label ?? c.key,
          hint: !field || field.type === "thumbnail" ? "" : field.type === "rollup" ? t("rollup.columnType") : typeLabel(field.type),
          checked: c.visible,
          keepOpen: true,
          onSelect: () => {
            const before = this.columnsKey();
            c.visible = !c.visible;
            this.saveConfig();
            this.table?.drawHead();
            if (before !== this.columnsKey()) this.subscribe();
            else this.scheduleDraw();
          },
        };
      }),
    ];
  }

  /**
   * The step columns menu (plan B2): each step as a column to show or hide, and the task fields its cells show.
   * @returns {import("../ui/popover.js").MenuItem[]}
   */
  stepItems() {
    const config = /** @type {PageConfig} */ (this.config);
    const sm = this.stepModel;
    if (!sm) return [];
    const shown = () => cellFields(sm, config.stepFields).map((f) => f.key);
    const change = (/** @type {() => void} */ apply) => {
      const before = this.columnsKey();
      apply();
      this.saveConfig();
      this.table?.drawHead();
      if (before !== this.columnsKey()) this.subscribe();
      else this.scheduleDraw();
    };
    const stepColumns = () => config.columns.filter((c) => stepIdOf(c.key) !== null);
    const all = stepColumns().every((c) => c.visible);
    return [
      // Closes the menu: the step boxes below would show the state from before.
      {
        label: all ? t("steps.hideAll") : t("steps.showAll"),
        onSelect: () =>
          change(() => {
            const show = !stepColumns().every((c) => c.visible);
            for (const c of stepColumns()) c.visible = show;
          }),
      },
      { heading: t("steps.title") },
      ...this.steps.map((step) => {
        const c = config.columns.find((x) => x.key === `${STEP_PREFIX}${step.id}`);
        return { label: step.label, checked: Boolean(c?.visible), keepOpen: true, onSelect: () => change(() => c && (c.visible = !c.visible)) };
      }),
      { heading: t("steps.cellFields") },
      ...sm.type.fields
        .filter((f) => f.enabled !== false && !f.builtin && ![sm.link.key, sm.step.key, sm.name?.key].includes(f.key) && !["longtext", "file", "image", "thumbnail"].includes(f.type))
        .map((f) => ({
          label: f.label,
          checked: shown().includes(f.key),
          keepOpen: true,
          onSelect: () =>
            change(() => {
              // Read at the click: several boxes are ticked with the menu open.
              const now = shown();
              const next = now.includes(f.key) ? now.filter((k) => k !== f.key) : [...now, f.key];
              config.stepFields = next.length ? next : null;
            }),
        })),
    ];
  }

  /**
   * A step cell (plan B2): the row's tasks of that step, each with the cell fields, editable on the task with its
   * version; an empty cell offers to create the task. A placeholder while the row's tasks are not loaded.
   * @param {RecordData} row
   * @param {string} key
   * @returns {Node}
   */
  stepCell(row, key) {
    const sm = this.stepModel;
    const stepId = stepIdOf(key);
    const step = this.steps.find((s) => s.id === stepId);
    if (!sm || !step || stepId === null) return h("span");
    const columns = this.view?.columns.get(row.id);
    const tasks = tasksAt(columns, stepId);
    // The row's columns came without the steps: past the limit of columns per page.
    if (tasks === null && columns) return h("span", { class: "ct-muted", title: t("grid.notFetchedHint") }, t("grid.notFetched"));
    if (tasks === null) return h("span", { class: "ct-table__placeholder" });
    if (!tasks.length) {
      // Busy while this task is created, or while templates are applied to the row.
      const busy = this.stepCreating.has(`${row.id}:${stepId}`) || this.applying.has(row.id);
      return h(
        "button",
        {
          type: "button",
          class: "ct-step-cell__add",
          title: t("steps.create", { step: step.label }),
          "aria-label": t("steps.create", { step: step.label }),
          disabled: busy,
          "aria-busy": String(busy),
          onclick: (/** @type {Event} */ e) => {
            // With templates, the cell offers them beside a single task (plan B3).
            if (!this.templates?.length) {
              void this.createStepTask(row, step);
              return;
            }
            void openMenu({
              anchor: /** @type {Element} */ (e.currentTarget),
              items: [
                { label: t("steps.create", { step: step.label }), icon: "plus", onSelect: () => void this.createStepTask(row, step) },
                { separator: true },
                { heading: t("templates.applyTo", { record: this.type?.label ?? "" }) },
                ...this.templateItems([row.id]),
              ],
            });
          },
        },
        busy ? t("steps.creating") : icon("plus", { size: 12 }),
      );
    }
    const fields = cellFields(sm, this.config?.stepFields ?? null);
    return h(
      "div",
      { class: "ct-step-cell" },
      tasks.map((task) => {
        // The task is in the row's project: its links and pickers are of that project.
        const record = { type: sm.type.key, id: task.id, version: task.version, projectId: row.projectId, fields: task.fields };
        const ctx = {
          ...this.fieldCtx,
          projectId: row.projectId,
          save: async (/** @type {any} */ _r, /** @type {Field} */ field, /** @type {unknown} */ value) => {
            this.editing = false;
            // The saved version (and undo's) is kept, so the next edit before the refresh is not refused.
            const keep = (/** @type {{ version: number }} */ saved) => {
              task.version = saved.version;
              record.version = saved.version;
            };
            const ok = await saveField(record, { ...field, label: `${step.label} ▸ ${field.label}` }, value, keep);
            if (ok) {
              task.fields = { ...task.fields, [field.key]: value };
              this.scheduleDraw();
              void this.view?.refreshColumns([row.id]).catch(() => {});
            }
            return ok;
          },
        };
        const name = sm.name ? task.fields[sm.name.key] : null;
        return h(
          "div",
          { class: "ct-step-cell__task", title: typeof name === "string" && name ? name : step.label },
          fields.map((f) => h("span", { class: "ct-step-cell__field" }, fieldView(f, record, ctx))),
        );
      }),
    );
  }

  /** The type's fields with a rollup the reader can follow, read once per schema. */
  rollups() {
    if (!this.type) return [];
    if (this.rollupCache.schema !== this.schema) this.rollupCache = { schema: this.schema, list: rollupsOf(this.schema, this.type) };
    return this.rollupCache.list;
  }

  /** @param {string} key a rollup column's key */
  rollupOf(key) {
    const field = rollupFieldOf(key);
    return this.rollups().find((x) => x.field.key === field);
  }

  /**
   * A rollup column's default width: the bar and the count, then the field's longest value.
   * @param {string} key
   */
  rollupWidth(key) {
    const field = this.type?.fields.find((f) => f.key === rollupFieldOf(key));
    return field ? choiceWidth(choicesOf(this.schema, field).map((c) => c.label ?? c.key)) + 100 : undefined;
  }

  /**
   * A rollup cell (plan B2): the linked records' values as a bar, how many have the suggested value, and the value
   * the rule suggests; when it differs from the field's value and the reader may edit the field, a button applies
   * it (saved with the row's version, undo as usual). Nothing is written otherwise.
   * @param {RecordData} row
   * @param {string} key
   * @returns {Node}
   */
  rollupCell(row, key) {
    const r = this.rollupOf(key);
    if (!r) return h("span");
    const columns = this.view?.columns.get(row.id);
    // The row's columns came without this one: past the limit of columns per page.
    if (columns && !(key in columns)) return h("span", { class: "ct-muted", title: t("grid.notFetchedHint") }, t("grid.notFetched"));
    const value = rollupAt(columns, key);
    if (value === undefined) return h("span", { class: "ct-table__placeholder" });
    // The server gives nothing when the rule no longer fits the schema (a value or field removed since).
    if (value === null) return h("span", { class: "ct-muted", title: t("rollup.unavailableHint") }, t("rollup.unavailable"));
    if (value.total === 0) return h("span", { class: "ct-muted" }, t("rollup.none", { type: r.linked.labelPlural.toLowerCase() }));
    const suggested = value.value;
    const choice = suggested === null ? undefined : choicesOf(this.schema, r.field).find((c) => c.key === suggested);
    const label = suggested === null ? "" : (choice?.label ?? suggested);
    const differs = suggested !== null && row.fields[r.field.key] !== suggested;
    const canApply = differs && isEditable(r.field);
    const busy = this.rollupApplying.has(`${row.id}:${key}`);
    const done = doneCount(value, r.rule);
    const doneLabels = doneValues(r.rule).map((k) => choicesOf(this.schema, r.source).find((c) => c.key === k)?.label ?? k);
    return h(
      "div",
      { class: "ct-rollup-cell" },
      breakdownBar(this.schema, r.source, value.breakdown),
      h("span", { class: "ct-num ct-muted", title: t("rollup.countHint", { done, total: value.total, values: doneLabels.join(", "), type: r.linked.labelPlural.toLowerCase() }) }, `${done}/${value.total}`),
      suggested === null
        ? null
        : canApply
          ? h(
              "button",
              {
                type: "button",
                class: "ct-rollup-cell__apply",
                title: t("rollup.apply", { field: r.field.label, value: label }),
                disabled: busy,
                "aria-busy": String(busy),
                onclick: () => void this.applyRollup(row, key, r.field, suggested),
              },
              icon("check", { size: 12 }),
              busy ? t("rollup.applying") : label,
            )
          : h("span", { class: differs ? "ct-rollup-cell__value" : "ct-rollup-cell__value ct-muted", title: differs ? t("rollup.differs", { field: r.field.label }) : t("rollup.same", { field: r.field.label }) }, label),
    );
  }

  /**
   * Writes a rollup's suggestion into its field, once at a time per cell; the row takes the saved version, so a
   * next edit is not refused as a conflict.
   * @param {RecordData} row
   * @param {string} key
   * @param {Field} field
   * @param {string} value
   */
  async applyRollup(row, key, field, value) {
    const busy = `${row.id}:${key}`;
    if (this.rollupApplying.has(busy)) return;
    this.rollupApplying.add(busy);
    this.scheduleDraw();
    try {
      await saveField(row, field, value, (saved) => {
        row.version = saved.version;
        row.fields = { ...row.fields, ...saved.fields };
      });
    } finally {
      this.rollupApplying.delete(busy);
      this.scheduleDraw();
    }
  }

  /**
   * Creates the task of a row and step: linked to the row, of the step, named after the step, in the row's project.
   * Undo is offered; the cell shows it is busy until the row's tasks are read again.
   * @param {RecordData} row
   * @param {import("../lib/step-columns.js").Step} step
   */
  async createStepTask(row, step) {
    const sm = this.stepModel;
    const type = this.type;
    if (!sm || !type) return;
    const busy = `${row.id}:${step.id}`;
    if (this.stepCreating.has(busy)) return;
    this.stepCreating.add(busy);
    this.scheduleDraw();
    try {
      /** @type {Record<string, unknown>} */
      const fields = { [sm.link.key]: { type: type.key, id: row.id }, [sm.step.key]: { type: sm.stepType, id: step.id } };
      if (sm.name) fields[sm.name.key] = step.label;
      if (sm.type.projectScoped && row.projectId !== null) fields.project = { type: "project", id: row.projectId };
      const res = /** @type {{ records: { id: number, version: number }[] }} */ (await api("POST", "/batch", { ops: [{ op: "create", type: sm.type.key, fields }] }));
      const made = res.records[0];
      // Undone by deleting the new task with its version (a change made to it since is not deleted; journaled, so
      // it can be restored).
      if (made) showUndo(t("steps.created", { step: step.label }), () => api("POST", "/batch", { ops: [{ op: "delete", type: sm.type.key, id: made.id, version: made.version }] }));
      await this.view?.refreshColumns([row.id]).catch(() => {});
    } catch (e) {
      showError(e);
    } finally {
      this.stepCreating.delete(busy);
      this.scheduleDraw();
    }
  }

  /**
   * The nested picker for a column through links: at each level the fields of the linked type (only through a link:
   * the type's own fields are in the list below), and the way further into its links, up to MAX_HOPS.
   * @param {EntityType} type
   * @param {string} prefix
   * @param {number} hops
   * @returns {import("../ui/popover.js").MenuItem[]}
   */
  linkedFieldItems(type, prefix, hops) {
    // The server fetches at most MAX_COLUMNS linked columns per view (thumbnails included).
    if (this.columnSpecs().length >= MAX_COLUMNS) return [{ label: t("grid.linkedFieldsFull", { max: MAX_COLUMNS }), disabled: true }];
    const shown = new Set((this.config?.columns ?? []).filter((c) => c.visible).map((c) => c.key));
    /** @type {import("../ui/popover.js").MenuItem[]} */
    const items = [];
    for (const c of pathChoices(this.schema, type, prefix, hops)) {
      if (hops > 0 && !NOT_COLUMN.has(c.field.type) && !shown.has(c.path)) items.push({ label: c.label, hint: typeLabel(c.field.type), onSelect: () => this.addPathColumn(c.path) });
      for (const n of c.next ?? []) {
        const name = (c.next?.length ?? 0) > 1 ? `${c.label}${PATH_SEPARATOR}${n.type.label}` : c.label;
        items.push({ label: `${name}${PATH_SEPARATOR}…`, submenu: () => this.linkedFieldItems(n.type, n.path, hops + 1) });
      }
    }
    return items.length ? items : [{ label: t("grid.noLinkedFields"), disabled: true }];
  }

  /**
   * The menu on a column header.
   * @param {string} key
   * @param {{ x: number, y: number }} point
   */
  openColumnMenu(key, point) {
    const config = this.config;
    const type = this.type;
    const field = this.fieldOf(key);
    const col = config?.columns.find((c) => c.key === key);
    if (!config || !type || !field || !col) return;
    // Columns through links sort on the server (ADR-0048 path sort) and group from their fetched values.
    // Visible ones, and any a sort or a group names (it may be hidden), so the dialogs show the rule as it is.
    const pathKeys = new Set([...config.columns.filter((c) => c.visible && isPathKey(c.key)).map((c) => c.key), ...this.state.sort.map((r) => r.field).filter(isPathKey), ...config.group.map((g) => g.field).filter(isPathKey)]);
    const pathColumns = [...pathKeys].map((k) => this.pathField(k)).filter((f) => f !== undefined);
    const sortable = [...this.columnFields(), ...pathColumns].filter((f) => f.type !== "thumbnail" && !["multi_entity", "tags", "multi_enum", "file", "image", "date_ranges", "link_terms", "step_tasks", "rollup"].includes(f.type));
    const groupable = [...this.columnFields(), ...pathColumns].filter((f) => f.type !== "thumbnail" && !["longtext", "file", "image", "date_ranges", "link_terms", "step_tasks", "rollup"].includes(f.type));
    const admin = currentUser()?.isAdmin;
    openMenu({
      point,
      items: [
        { heading: `${field.label}${field.type === "thumbnail" ? "" : ` (${field.type === "step_tasks" ? t("steps.column") : field.type === "rollup" ? t("rollup.columnType") : typeLabel(field.type)})`}` },
        ...(field.type !== "thumbnail" && summaryOps(field).length ? [{ label: t("summary.title"), icon: "sum", hint: config.summaries[key] ? t(`summary.op.${config.summaries[key].op}`) : "", submenu: () => this.summaryItems(key) }] : []),
        { label: t("grid.fields"), icon: "columns", hint: `${config.columns.filter((c) => c.visible).length}/${config.columns.length}`, submenu: () => this.fieldItems() },
        {
          label: t("grid.togglePin"),
          icon: "pin",
          hint: col.pinned ? t("grid.pinned") : t("grid.free"),
          onSelect: () => {
            col.pinned = !col.pinned;
            this.saveConfig();
            this.table?.drawHead();
            this.scheduleDraw();
          },
        },
        ...(admin && !field.builtin && field.type !== "thumbnail" && field.type !== "step_tasks" && field.type !== "rollup" && !isPathKey(key) ? [{ label: t("grid.configureField"), icon: "sliders", onSelect: () => void editFieldForm(this.schema, type, field) }] : []),
        {
          label: t("grid.advancedSort"),
          icon: "sort",
          onSelect: () =>
            editRules({
              title: t("grid.advancedSort"),
              addLabel: t("rules.addSort"),
              clearLabel: t("rules.reset"),
              fields: sortable,
              rules: this.state.sort,
              onChange: (sort) => this.update({ ...this.state, sort }),
            }),
        },
        {
          label: t("grid.advancedGroup"),
          icon: "layers",
          onSelect: () =>
            editRules({
              title: t("grid.advancedGroup"),
              addLabel: t("rules.addGroup"),
              clearLabel: t("rules.clearGroups"),
              empty: t("rules.noGroups"),
              levels: true,
              fields: groupable,
              rules: config.group,
              onChange: (group) => this.setGroup(group),
            }),
        },
        {
          label: t("grid.fieldFormat"),
          icon: "palette",
          onSelect: () =>
            editFormat({
              title: t("format.title", { field: field.label }),
              format: config.formats[key] ?? {},
              onChange: (format) => {
                if (format) config.formats[key] = format;
                else delete config.formats[key];
                this.saveConfig();
                this.scheduleDraw();
              },
            }),
        },
      ],
    });
  }
}

