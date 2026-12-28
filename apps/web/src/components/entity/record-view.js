// A record, live: the whole page (header, configurable views, tabs) or, compact, the inspector beside a grid. The same
// element serves the record page, the inspector, the list's right pane, the inbox, My Tasks, and the phone's sheet.

import { byLabel } from "../../lib/automation.js";
import { hasHistory, historyButton } from "../field-history.js";
import { isScreenable, itemsOf, screenHref } from "../../lib/playlists.js";
import { openListOrder } from "./list-order.js";
import { cellLinks, visibleCountQueries } from "../../lib/screen-context.js";
import { locale, t } from "../../i18n/index.js";
import { ApiError, api, errorMessageKey } from "../../lib/api.js";
import { h, render } from "../../lib/dom.js";
import { errorText } from "../../lib/form.js";
import { NAMES_EVENT, links } from "../../lib/links.js";
import { CHANGE_EVENT, LiveView } from "../../lib/live-view.js";
import { NEW_STATUS, NOTE, noteAnchor, notesOf } from "../../lib/notes.js";
import { pipelineOf, tasksOf } from "../../lib/pipeline.js";
import { DECKS_EVENT, realtime } from "../../lib/realtime.js";
import { deckButton } from "./deck-actions.js";
import { usedFields } from "../../lib/project-settings.js";
import { store } from "../../lib/local-store.js";
import { views } from "../../lib/views.js";
import { TAB_ACTIVITY, TAB_FIELDS, fieldGroups, followShared, hasOwnLayout, headerCandidates, linkTab, loadLayouts, moveItem, saveLayouts, withShared } from "../../lib/record-layout.js";
import { sharedLayouts } from "../../lib/shared-layouts.js";
import { openSharedLayout } from "./record-layout-editor.js";
import { linkedColumns, linkFilter, linkingFields, needsProjectSchema, recordHref } from "../../lib/record-paths.js";
import { QUERY_DRILL_EVENT } from "../../lib/query-drill.js";
import { openDrillSheet } from "./query-records.js";
import { saveField } from "../../lib/save.js";
import { isRolledUp, noteRollupFilter, SIDE_PANEL_MIN } from "../../lib/record-rollup.js";
import { entityType, loadSchema, rereadFields, volatileFields } from "../../lib/schema.js";
import { keepScroll, navigate, restoredScroll } from "../../lib/router.js";
import { canDuplicate, hasRelated } from "../../lib/duplicate.js";
import { duplicateRecords, duplicateWithRelated } from "./duplicate.js";
import { currentUser } from "../../lib/session.js";
import { THUMBNAIL_COLUMN, THUMBNAIL_KEY, isLatestRecord, linkPicture, linkThumbnailColumn } from "../../lib/thumbnails.js";
import { checkItem, chip, iconButton } from "../../ui/controls.js";
import { editField, fieldText, fieldView, formulaMarker, isEditable } from "../../ui/fields.js";
import { icon } from "../../ui/icons.js";
import { openMenu } from "../../ui/popover.js";
import { showError, showUndo } from "../../ui/toast.js";
import { openCreateRecord } from "./create-record.js";
import { canCreateLinked, linkValue } from "../../lib/create-form.js";
import { Thumbnails } from "./thumbnail.js";
import { canRegenerate, FileStates, isMediaValue } from "../../lib/regenerate.js";
import { confirmRegenerate } from "../regenerate-dialog.js";
import { mergeFirstPage, readShow, SHOW_KINDS, showParam, writeShow } from "../../lib/feed-rules.js";
import { canTrash } from "../../lib/trash.js";
import { moveToTrash, trashErrorText } from "./trash-actions.js";
import { cancelOpen, recordOpen } from "../../lib/personal-marks.js";
import { starButton } from "../star-button.js";
import { CtClientFeedbackPanel } from "../client-feedback-panel.js";
import { recordDashboards } from "../record-dashboard.js";

/**
 * @typedef {import("../../lib/schema.js").Schema} Schema
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 * @typedef {{ schema: Schema, type: EntityType, id: number, projectId: number | null, compact?: boolean, chosen?: boolean }} RecordProps
 *   `chosen`: the person opened this record (a page, a row they picked), so it goes to their recent records (ADR-0090);
 *   not for a record a list shows by itself
 */

const LINKED_SHOWN = 100;
/** Events per page of the activity feed. */
const ACTIVITY_PAGE = 40;

/** How many links a list field shows on the record page before "+N more" (ADR-0113). */
const LIST_CELL_MAX = 12;

export class CtRecordView extends HTMLElement {
  /** @type {RecordProps | null} */
  props = null;
  /** How many of a list field's links past the shown ones the reader may see, by those links (ADR-0113). @type {Map<string, number | null>} */
  listCounts = new Map();
  /** @type {LiveView | null} */
  view = null;
  /** @type {LiveView | null} */
  tasks = null;
  /** @type {LiveView | null} */
  notes = null;
  /** @type {LiveView | null} */
  linked = null;
  /** @type {(() => void) | null} */
  linkedSub = null;
  /** @type {(() => void)[]} */
  subs = [];
  /** @type {import("../../lib/record-layout.js").RecordLayouts | null} */
  layouts = null;
  /** The layouts shared for this type, project and the reader's roles (ADR-0069); null until read. @type {import("../../lib/record-layout.js").SharedLayouts | null} */
  shared = null;
  /** The project the shared layouts were read for. @type {number | null} */
  sharedProject = null;
  /** Dashboards about this record's type (ADR-0103): a tab each, `dashboard:<id>`. @type {{ tab: string, id: number, name: string }[]} */
  dashTabs = [];
  /** The project the dashboard tabs were read for (undefined: not read). @type {number | null | undefined} */
  dashProject = undefined;
  /** The open dashboard tab's element, kept across redraws, and what it was made for. @type {HTMLElement | null} */
  dashEl = null;
  dashElKey = "";
  /** The type the dashboard tabs are for. @type {string | null} */
  dashType = null;
  tab = TAB_ACTIVITY;
  /** The person picked a tab: it stays while records change. Until then the layout's first tab is open (ADR-0095). */
  tabChosen = false;
  editMode = false;
  /** While a field editor is open, redraws wait. */
  editing = false;
  frame = 0;
  /** Whether this view is a page of its own, whose scroll position Back and Forward give back. */
  keepsScroll = false;
  /** The scroll position to give back on the first draw; undefined until asked. @type {number | null | undefined} */
  pendingScroll = undefined;
  loadedVersion = -1;
  /** @type {any[]} */
  events = [];
  /** The feed's cursor for older events (ADR-0079): null when everything is shown. @type {number | null} */
  nextBefore = null;
  /** Whether the notes list shows, as the server says from the feed rule and the reader's quick filter. */
  feedNotes = true;
  /** The feed's state: nothing yet, shown, or the last read failed with nothing to show. @type {"loading" | "ready" | "failed"} */
  activityState = "loading";
  /** Older events are being read. */
  loadingOlder = false;
  /** Counts the feed reads, so an answer overtaken by a newer read is dropped. */
  activityRead = 0;
  /** The reader's quick filter, one choice for every feed (ADR-0079), kept per person. */
  show = readShow();
  /** @type {Record<string, number>} */
  counts = {};
  /** @type {string | null} */
  failure = null;
  thumbs = new Thumbnails({
    type: () => this.props?.type ?? null,
    redraw: () => this.schedule(),
    setField: async (_id, field, value) => {
      const record = this.record();
      return record ? this.save(record, field, value) : false;
    },
  });
  /** Processing state of the files shown (ADR-0072 amendment): "Making previews…" until the worker is done. */
  fileStates = new FileStates({ onChange: () => this.schedule() });
  /** @type {import("../../ui/fields.js").FieldContext | null} */
  ctx = null;
  composer = h("textarea", { class: "ct-input ct-record__composer-input", rows: 2 });
  layoutName = h("input", { class: "ct-input ct-record__editor-name", type: "text", placeholder: t("record.saveViewAs"), "aria-label": t("record.saveViewAs") });

  onChange = () => {
    // A record opened outside its project's pages learns its project when it loads: its layouts are that project's.
    if (this.props && this.sharedProject !== this.layoutProject()) void this.loadShared();
    this.schedule();
  };
  /**
   * The records that link to this one (ADR-0062 `related`, one level: a shot's tasks and versions); their notes show
   * here too. @type {{ type: string, id: number }[]}
   */
  related = [];
  /** @type {CtClientFeedbackPanel | null} the client feedback on this record (ADR-0099), kept across redraws */
  clientPanel = null;
  /** @type {(() => void) | null} */
  notesStop = null;
  /** The page is wide enough for the fields beside the tabs (plan A3); follows the element's own width. */
  wide = false;
  resize = new ResizeObserver(() => {
    const wide = this.clientWidth >= SIDE_PANEL_MIN;
    if (wide !== this.wide) {
      this.wide = wide;
      this.schedule();
    }
  });
  /**
   * What the page knows about a record its live view does not hold (ADR-0077): "checking" while the single-record read
   * runs, "trash" when it is in the Trash, "restored" once a Restore here succeeded (until the record comes back by
   * delta), "missing" when the server says it does not exist or is hidden, "failed" when asking failed, null before.
   * @type {"checking" | "trash" | "restored" | "missing" | "purged" | "failed" | null}
   */
  absence = null;
  /** When a record deleted for good was purged, and its name when the reader may see it (ADR-0081). @type {{ at: string, name: unknown } | null} */
  purged = null;
  /** A Restore from the "In the Trash" state is running. */
  restoring = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  rollupTimer = undefined;
  /**
   * Changes under the record count only once its first feed is in: the views' own first loads are not news, and the
   * page makes one walk, not three, when it opens.
   */
  rollupArmed = false;
  /** Whether the records under this one may have changed too (a new version): `related` is asked again. */
  relatedStale = false;
  /** Something under the record changed (its tasks, the notes): the rolled-up feed loads again, at most every 2 s. */
  onRollupChange = () => {
    if (!this.rollupArmed || this.rollupTimer !== undefined || this.props?.compact) return;
    this.rollupTimer = setTimeout(() => {
      this.rollupTimer = undefined;
      if (this.relatedStale) {
        this.relatedStale = false;
        void this.loadRelated();
      }
      void this.loadActivity();
    }, 2000);
  };
  /** A record of a type linking to this one changed in the project (a version made): its list may have grown. */
  onLinkedStale = () => {
    this.relatedStale = true;
    this.onRollupChange();
  };
  /** The notes view that replaces the shown one once it has loaded, so the notes on screen never blink away. */
  /** @type {{ view: LiveView, stop: () => void } | null} */
  notesNext = null;

  connectedCallback() {
    if (this.fileStates.stopped) this.fileStates = new FileStates({ onChange: () => this.schedule() });
    this.resize.observe(this);
    links.addEventListener(NAMES_EVENT, this.onChange);
    // "Open in" follows the person's Coreline Decks coming and going (ADR-0050).
    realtime.addEventListener(DECKS_EVENT, this.onChange);
    // A project schema still loading opens the record itself (setRecord).
    if (this.props && !this.view && !needsProjectSchema(this.props.schema, this.props.projectId)) this.open();
  }

  disconnectedCallback() {
    // Closed before it counted as opened: not a recent record.
    if (this.props) cancelOpen(this.props.type.key, this.props.id);
    this.resize.disconnect();
    clearTimeout(this.rollupTimer);
    this.rollupTimer = undefined;
    links.removeEventListener(NAMES_EVENT, this.onChange);
    realtime.removeEventListener(DECKS_EVENT, this.onChange);
    this.closeSubs();
    this.fileStates.stop();
    cancelAnimationFrame(this.frame);
  }

  closeSubs() {
    for (const u of this.subs) u();
    this.subs = [];
    this.linkedSub?.();
    this.linkedSub = null;
    this.notesStop?.();
    this.notesStop = null;
    this.notesNext?.stop();
    this.notesNext = null;
    this.rollupArmed = false;
    for (const v of [this.view, this.tasks, this.notes, this.linked]) {
      v?.removeEventListener(CHANGE_EVENT, this.onChange);
      v?.removeEventListener(CHANGE_EVENT, this.onRollupChange);
    }
    this.view = null;
    this.tasks = null;
    this.notes = null;
    this.linked = null;
  }

  /** Shows nothing, when there is no record to show. */
  clear() {
    if (this.props) cancelOpen(this.props.type.key, this.props.id);
    this.closeSubs();
    this.props = null;
    render(this, h("p", { class: "ct-record__empty ct-muted" }, t("record.nothingSelected")));
  }

  /** @param {RecordProps} props */
  setRecord(props) {
    // Chosen by the person: it goes to their recent records once it stays open a moment (ADR-0090).
    if (props.chosen) recordOpen(props.type.key, props.id);
    else if (this.props && (this.props.id !== props.id || this.props.type.key !== props.type.key)) cancelOpen(this.props.type.key, this.props.id);
    // The record already open with its project's schema, asked for again with a studio-wide one (the inbox, My Tasks):
    // nothing to reload, so scroll and an unsent note stay. A newer project schema from the caller still reopens it.
    const open = this.props;
    if (
      open &&
      this.view &&
      open.id === props.id &&
      open.type.key === props.type.key &&
      open.compact === props.compact &&
      needsProjectSchema(props.schema, props.projectId) &&
      open.schema.project === props.projectId
    )
      return;
    // A project's record is shown with that project's schema, so fields it switched off are neither shown nor
    // offered for editing (ADR-0031); callers such as the inbox only have the studio-wide one.
    if (needsProjectSchema(props.schema, props.projectId)) {
      const projectId = /** @type {number} */ (props.projectId);
      this.closeSubs();
      if (this.isConnected) render(this, h("p", { class: "ct-muted" }, t("app.loading")));
      this.props = props;
      // Without it (or without the type in it) the studio-wide schema still shows the record; the server refuses what
      // the project does not use.
      const fallback = () => {
        if (this.props === props) this.setRecord({ ...props, schema: { ...props.schema, project: projectId } });
      };
      loadSchema(projectId).then((schema) => {
        const type = entityType(schema, props.type.key);
        if (!type) fallback();
        else if (this.props === props) this.setRecord({ ...props, schema, type });
      }, fallback);
      return;
    }
    const same = this.props && this.props.id === props.id && this.props.type.key === props.type.key && this.props.compact === props.compact && this.props.schema === props.schema;
    this.props = props;
    if (same && this.view) return;
    this.closeSubs();
    if (this.isConnected) this.open();
  }

  /** Subscribes to the record and what the tabs show. */
  open() {
    const props = /** @type {RecordProps} */ (this.props);
    const { schema, type, id } = props;
    links.setTypes(schema.entityTypes);
    this.ctx = {
      schema,
      projectId: props.projectId,
      save: (record, field, value) => this.save(record, field, value),
      editStart: () => {
        this.editing = true;
        cancelAnimationFrame(this.frame);
      },
      editEnd: () => {
        this.editing = false;
        this.schedule();
      },
      // Only for the page's own record: rows of other types in its tabs share this context, not its columns.
      linkPicture: (record, field) => (record.type === type.key ? linkPicture(this.view?.columns, record.id, field.key) : undefined),
      // A query field's value (ADR-0104): the page around shows its records in its right pane; else the phone sheet.
      drill: (record, field) => {
        const event = new CustomEvent(QUERY_DRILL_EVENT, { bubbles: true, cancelable: true, detail: { record, field } });
        if (this.dispatchEvent(event)) openDrillSheet({ schema, projectId: props.projectId, record, field });
      },
    };
    this.failure = null;
    this.absence = null;
    this.events = [];
    this.nextBefore = null;
    this.feedNotes = true;
    this.activityState = "loading";
    this.loadingOlder = false;
    this.show = readShow();
    this.loadedVersion = -1;
    this.counts = {};
    // The activity and tab counts seen last time show at once; fresh ones replace them (ADR-0057).
    if (!props.compact) this.restoreExtras();
    this.thumbs.clear();
    // Dashboard tabs (ADR-0103) are the type's: kept while records of the same type open, read again for the project.
    if (this.dashType !== type.key) this.dashTabs = [];
    this.dashType = type.key;
    this.dashProject = undefined;
    this.layouts = loadLayouts(type, this.pageTabs());
    this.shared = null;
    void this.loadShared();
    // The record's thumbnail, and those of the records its latest-record query fields link to (ADR-0097).
    /** @type {object[]} */
    const columns = type.thumbnailSources?.length ? [THUMBNAIL_COLUMN] : [];
    for (const f of usedFields(type.fields)) {
      const spec = isLatestRecord(f) ? linkThumbnailColumn(schema, f) : null;
      if (spec && columns.length < 10) columns.push(spec);
    }
    // Records opened recently are still live in the view cache (ADR-0046): going back to one shows it at once.
    const { view, release } = views.open(
      { type: type.key, filter: { field: "id", op: "is", value: id }, ...(columns.length ? { columns } : {}) },
      {
        fetchRecords: async (ids) => (await api("POST", "/query", { type: type.key, filter: { field: "id", op: "in", value: ids }, limit: ids.length, ...(columns.length ? { columns } : {}) })).records,
        fetchColumns: columns.length ? async (ids) => (await api("POST", "/columns", { type: type.key, ids, columns })).values : null,
        pool: "record",
        computed: rereadFields(type.fields),
        volatile: volatileFields(type.fields),
      },
    );
    view.addEventListener(CHANGE_EVENT, this.onChange);
    this.view = view;
    this.subs.push(release);
    const pipeline = pipelineOf(schema, type.key);
    if (pipeline) {
      const watched = this.watch(pipeline.type.key, { field: pipeline.entity.key, op: "is", value: { type: type.key, id } });
      this.tasks = watched.view;
      this.subs.push(watched.stop);
      if (!props.compact) watched.view.addEventListener(CHANGE_EVENT, this.onRollupChange);
    }
    this.related = [];
    if (!props.compact) {
      this.watchNotes();
      void this.loadRelated();
      this.watchLinked();
    }
    if (!props.compact) void this.loadCounts();
    this.openTab(this.visibleTab());
    this.schedule();
  }

  /**
   * The notes shown with the record, live: those about it and, once known, those about the records linking to it (a
   * note on a version shows on its shot and task; ADR-0062, plan A3). A query, not a copy.
   */
  watchNotes() {
    const props = /** @type {RecordProps} */ (this.props);
    const notes = notesOf(props.schema);
    const anchor = notes && noteAnchor(notes, props.type.key);
    if (!notes || !anchor) return;
    const watched = this.watch(notes.type.key, noteRollupFilter(anchor, { type: props.type.key, id: props.id }, this.related));
    watched.view.addEventListener(CHANGE_EVENT, this.onRollupChange);
    if (!this.notes) {
      this.notes = watched.view;
      this.notesStop = watched.stop;
      return;
    }
    // A wider filter: the notes shown stay until the new view has loaded, then it takes their place.
    this.notesNext?.stop();
    this.notesNext = watched;
    const swap = () => {
      if (this.notesNext !== watched) return watched.view.removeEventListener(CHANGE_EVENT, swap);
      if (!watched.view.ready) return;
      watched.view.removeEventListener(CHANGE_EVENT, swap);
      this.notesStop?.();
      this.notes?.removeEventListener(CHANGE_EVENT, this.onChange);
      this.notes?.removeEventListener(CHANGE_EVENT, this.onRollupChange);
      this.notes = watched.view;
      this.notesStop = watched.stop;
      this.notesNext = null;
      this.schedule();
    };
    watched.view.addEventListener(CHANGE_EVENT, swap);
    swap();
  }

  /**
   * The types linking to this record (versions, time logs), watched in its project for changes: a new one is not yet
   * in `related`, so the list and the notes widen when one appears (rule 5).
   */
  watchLinked() {
    const props = /** @type {RecordProps} */ (this.props);
    const project = props.projectId ?? this.record()?.projectId ?? null;
    const types = [...new Set(this.linkTabs().map((x) => x.type.key))];
    for (const type of types) {
      let first = true;
      const stop = realtime.subscribe({ type, filter: { field: "id", op: "is", value: 0 }, aggregates: project !== null ? { project } : {} }, (msg) => {
        if (msg.t === "aggregates_stale") this.onLinkedStale();
        else if (msg.t === "view") {
          if (!first) this.onLinkedStale();
          first = false;
        }
      });
      this.subs.push(stop);
    }
  }

  /** The records linking to this one; with them the notes widen to theirs. */
  async loadRelated() {
    const props = this.props;
    if (!props) return;
    try {
      const { records } = await api("POST", "/related", { type: props.type.key, id: props.id, depth: 1 });
      // Left meanwhile (closeSubs drops the view): no new subscription for a page that is gone.
      if (this.props !== props || !this.view || !this.isConnected || !Array.isArray(records)) return;
      const before = JSON.stringify(this.related);
      this.related = records;
      if (JSON.stringify(records) !== before) {
        this.watchNotes();
        this.schedule();
      }
    } catch {
      // Without them the page shows the record's own notes; the feed still rolls up on the server.
    }
  }

  /**
   * A live view of records of a type, all loaded up to what is shown.
   * @param {string} typeKey
   * @param {unknown} filter
   */
  watch(typeKey, filter) {
    // The linked type's query fields (ADR-0070) and "read" formulas (ADR-0093): kept through deltas, read again after
    // `columns_stale`. Row-local formulas come with every delta.
    const fields = (/** @type {RecordProps} */ (this.props).schema.entityTypes.find((t) => t.key === typeKey)?.fields ?? []);
    const computed = rereadFields(fields);
    const { view, release } = views.open(
      { type: typeKey, filter, sort: [{ field: "id", dir: "asc" }] },
      {
        fetchRecords: async (ids) => (await api("POST", "/query", { type: typeKey, filter: { field: "id", op: "in", value: ids }, limit: ids.length })).records,
        eager: LINKED_SHOWN,
        pool: "record",
        computed,
        volatile: volatileFields(fields),
      },
    );
    view.addEventListener(CHANGE_EVENT, this.onChange);
    return { view, stop: release };
  }

  /** Every tab key the page may have besides Activity and Fields: linking types' tabs, then dashboards about the type. */
  pageTabs() {
    return [...this.linkTabs().map((x) => x.tab), ...this.dashTabs.map((d) => d.tab)];
  }

  /** The project a dashboard tab reads in: a project type's record's project; none for a studio-wide type. */
  dashboardProject() {
    const props = /** @type {RecordProps} */ (this.props);
    return props.type.projectScoped ? this.layoutProject() : null;
  }

  /**
   * Reads the dashboards about this record's type (ADR-0103) and puts their tabs on the page: at the end of the default
   * layout, or where a shared or personal layout names them. Without them the page is as before.
   */
  async loadDashTabs() {
    const props = this.props;
    if (!props || props.compact) return;
    const project = this.dashboardProject();
    // A project type's record whose project is not known yet: read once it is (`onChange`).
    if (this.dashProject === project || (props.type.projectScoped && project === null)) return;
    this.dashProject = project;
    try {
      const list = await recordDashboards(props.type.key, project);
      if (this.props !== props || this.dashProject !== project) return;
      const before = this.dashTabs.map((d) => d.tab).join();
      this.dashTabs = list.map((d) => ({ tab: `dashboard:${d.id}`, id: d.id, name: d.name }));
      if (before === this.dashTabs.map((d) => d.tab).join()) return this.schedule();
      const tabs = this.pageTabs();
      this.layouts = hasOwnLayout(props.type.key) ? loadLayouts(props.type, tabs) : withShared(loadLayouts(props.type, tabs), this.shared?.page?.layout, props.type, tabs);
      this.openTab(this.visibleTab());
    } catch {
      // Without the list the page has its usual tabs.
    }
  }

  /**
   * A dashboard tab: the dashboard drawn about this record, the same element while the record is redrawn.
   * @param {string} tab
   * @param {RecordData} record
   */
  drawDashboard(tab, record) {
    const props = /** @type {RecordProps} */ (this.props);
    const d = this.dashTabs.find((x) => x.tab === tab);
    if (!d) return h("p", { class: "ct-muted" }, t("app.loading"));
    const projectId = props.type.projectScoped ? (props.projectId ?? record.projectId ?? null) : null;
    const key = `${tab}|${props.type.key}|${record.id}|${projectId ?? ""}`;
    if (!this.dashEl || this.dashElKey !== key) {
      const el = /** @type {import("../record-dashboard.js").CtRecordDashboard} */ (document.createElement("ct-record-dashboard"));
      el.className = "ct-record__dashboard";
      el.config = { id: d.id, record: { type: props.type.key, id: record.id }, projectId };
      this.dashEl = el;
      this.dashElKey = key;
    }
    return this.dashEl;
  }

  /** The tabs for types that link to this one. */
  linkTabs() {
    const { schema, type } = /** @type {RecordProps} */ (this.props);
    return linkingFields(schema, type.key).map((x) => ({ ...x, tab: linkTab(x.type.key, x.field.key) }));
  }

  /**
   * Reads the shared layouts. Their sections group the fields; their header and tabs fill the default view while the
   * person has no layout of their own. A failed read leaves the page as the person's own layout draws it.
   */
  async loadShared() {
    const props = this.props;
    if (!props) return;
    const project = this.layoutProject();
    this.sharedProject = project;
    void this.loadDashTabs();
    try {
      const shared = await sharedLayouts(props.type.key, project);
      if (this.props !== props || this.sharedProject !== project) return;
      this.shared = shared;
      if (!hasOwnLayout(props.type.key)) {
        const tabs = this.pageTabs();
        this.layouts = withShared(loadLayouts(props.type, tabs), shared.page?.layout, props.type, tabs);
        this.openTab(this.visibleTab());
      }
      this.schedule();
    } catch {
      // A shared layout only arranges the page: without it every field still shows.
    }
  }

  /** The project whose layouts apply: the page's, else the record's own (a project record is its own project). */
  layoutProject() {
    const props = /** @type {RecordProps} */ (this.props);
    if (props.projectId !== null) return props.projectId;
    if (props.type.key === "project") return props.id;
    return this.record()?.projectId ?? null;
  }

  currentLayout() {
    const layouts = /** @type {import("../../lib/record-layout.js").RecordLayouts} */ (this.layouts);
    return /** @type {import("../../lib/record-layout.js").RecordView} */ (layouts.views.find((v) => v.id === layouts.active) ?? layouts.views[0]);
  }

  visibleTab() {
    const tabs = this.currentLayout().tabs;
    return this.tabChosen && tabs.includes(this.tab) ? this.tab : (tabs[0] ?? TAB_ACTIVITY);
  }

  /** @param {string} tab */
  openTab(tab) {
    this.tab = tab;
    const props = /** @type {RecordProps} */ (this.props);
    if (props.compact) return;
    this.linkedSub?.();
    this.linkedSub = null;
    this.linked?.removeEventListener(CHANGE_EVENT, this.onChange);
    this.linked = null;
    const link = this.linkTabs().find((x) => x.tab === tab);
    if (link) {
      const watched = this.watch(link.type.key, linkFilter(link.field, { type: props.type.key, id: props.id }));
      this.linked = watched.view;
      this.linkedSub = watched.stop;
    }
    this.schedule();
  }

  /** The store key of this record's activity and counts. */
  extrasKey() {
    const { type, id } = /** @type {RecordProps} */ (this.props);
    return `record:${type.key}:${id}`;
  }

  restoreExtras() {
    const key = this.extrasKey();
    const props = this.props;
    store.opened("docs", key);
    /** @param {{ feed?: { events?: any[], nextBefore?: number | null, notes?: boolean, show?: string } | null, counts?: Record<string, number> } | undefined} kept */
    const apply = (kept) => {
      if (!kept || this.props !== props) return;
      // A feed kept under another quick filter is not this one: the fresh read fills it.
      const feed = kept.feed;
      if (this.activityState === "loading" && feed && Array.isArray(feed.events) && feed.show === showParam(this.show)) {
        this.events = feed.events;
        this.nextBefore = feed.nextBefore ?? null;
        this.feedNotes = feed.notes ?? true;
        this.activityState = "ready";
      }
      if (kept.counts) this.counts = { ...kept.counts, ...this.counts };
      this.schedule();
    };
    const held = store.doc(key);
    if (held) apply(held);
    else void store.readDoc(key).then(apply, () => {});
  }

  /**
   * Keeps the activity and counts shown, as received, for the next time this record is opened.
   * @param {number} generation `store.generation` when the requests started
   */
  keepExtras(generation) {
    // The feed is kept only once it has been read: a copy saved before (counts arriving first) would later pass for an
    // empty feed. Until then the feed kept last time stays.
    const key = this.extrasKey();
    const feed = this.activityState === "ready" ? { events: this.events, nextBefore: this.nextBefore, notes: this.feedNotes, show: showParam(this.show) } : (store.doc(key)?.feed ?? null);
    store.putDoc(key, { feed, counts: this.counts }, generation);
  }

  async loadCounts() {
    const generation = store.generation;
    const { type, id } = /** @type {RecordProps} */ (this.props);
    await Promise.all(
      this.linkTabs().map(async (x) => {
        try {
          const { count } = await api("POST", "/count", { type: x.type.key, filter: linkFilter(x.field, { type: type.key, id }) });
          this.counts[x.tab] = count;
        } catch {
          // A type this reader may not count just shows no number.
        }
      }),
    );
    if (this.props?.type.key === type.key && this.props.id === id) this.keepExtras(generation);
    this.schedule();
  }

  /**
   * The feed's address: the record's own events and those of its tasks, versions and notes (ADR-0062), as the feed
   * rules and the reader's quick filter show them (ADR-0079).
   * @param {RecordProps} props
   * @param {number | null} before
   */
  activityPath(props, before) {
    const show = showParam(this.show);
    return `/activity?type=${encodeURIComponent(props.type.key)}&id=${props.id}&related=true&feed=true&limit=${ACTIVITY_PAGE}${show === SHOW_KINDS.join(",") ? "" : `&show=${show}`}${before !== null ? `&before=${before}` : ""}`;
  }

  /**
   * Reads the newest page again. Older pages already shown stay when the new page reaches them.
   * @param {{ reset?: boolean }} [o] `reset`: the quick filter changed, what is shown no longer applies
   */
  async loadActivity(o = {}) {
    const props = this.props;
    if (!props) return;
    const generation = store.generation;
    const read = ++this.activityRead;
    if (o.reset) {
      this.events = [];
      this.nextBefore = null;
      this.loadingOlder = false;
      this.activityState = "loading";
      this.schedule();
    }
    try {
      const page = await api("GET", this.activityPath(props, null));
      if (this.props !== props || read !== this.activityRead) return;
      const merged = mergeFirstPage({ events: page.events, nextBefore: page.nextBefore ?? null }, { events: this.events, nextBefore: this.nextBefore });
      this.events = merged.events;
      this.nextBefore = merged.nextBefore;
      this.feedNotes = page.notes ?? true;
      this.activityState = "ready";
      this.keepExtras(generation);
      this.schedule();
    } catch {
      // The rest of the page stands without the feed; a feed already shown stays, otherwise it says it failed.
      if (this.props === props && read === this.activityRead && this.activityState === "loading") {
        this.activityState = "failed";
        this.schedule();
      }
    } finally {
      // From here, changes under the record reload the feed.
      if (this.props === props) this.rollupArmed = true;
    }
  }

  /** Reads the next page of older events. */
  async loadOlder() {
    const props = this.props;
    const before = this.nextBefore;
    if (!props || before === null || this.loadingOlder) return;
    const read = this.activityRead;
    this.loadingOlder = true;
    this.schedule();
    try {
      const page = await api("GET", this.activityPath(props, before));
      // A newer first page or another quick filter replaced the list meanwhile: this page may not continue it.
      if (this.props !== props || read !== this.activityRead || this.nextBefore !== before) return;
      const known = new Set(this.events.map((e) => e.seq));
      this.events = [...this.events, ...page.events.filter((/** @type {{ seq: number }} */ e) => !known.has(e.seq))];
      this.nextBefore = page.nextBefore ?? null;
    } catch (e) {
      if (this.props === props) showError(t(errorMessageKey(e)));
    } finally {
      if (this.props === props) {
        this.loadingOlder = false;
        this.schedule();
      }
    }
  }

  /**
   * The "Show" menu of the feed (ADR-0079): notes, status changes, other changes; kept per person.
   * @param {HTMLElement} anchor
   */
  openShowMenu(anchor) {
    const labels = { notes: "record.showNotes", statuses: "record.showStatuses", changes: "record.showChanges" };
    openMenu({
      anchor,
      align: "end",
      items: [
        { heading: t("record.show") },
        ...SHOW_KINDS.map((kind) => ({
          label: t(labels[kind]),
          checked: this.show.has(kind),
          keepOpen: true,
          onSelect: () => {
            const next = new Set(this.show);
            if (next.has(kind)) next.delete(kind);
            else next.add(kind);
            this.show = next;
            writeShow(next);
            void this.loadActivity({ reset: true });
          },
        })),
      ],
    });
  }

  /** The feed's events as shown: a note listed with the notes is not listed again as "created a note". */
  shownEvents() {
    const notesInfo = this.props ? notesOf(this.props.schema) : null;
    return this.events.filter((e) => !(e.op === "create" && notesInfo && e.type === notesInfo.type.key && this.notes?.records.has(e.id)));
  }

  record() {
    const props = this.props;
    return props ? this.view?.records.get(props.id) : undefined;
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
      this.schedule();
    });
  }

  /**
   * Points the client feedback panel (ADR-0099) at the record, and tells it when the record or the notes about it
   * changed, so a client's decision or note shows without a reload.
   * @param {RecordData} record
   */
  syncClientPanel(record) {
    const props = /** @type {RecordProps} */ (this.props);
    if (!this.clientPanel) this.clientPanel = /** @type {CtClientFeedbackPanel} */ (document.createElement("ct-client-feedback-panel"));
    this.clientPanel.setItem({ type: props.type.key, id: props.id });
    const notes = this.notes ? this.notes.ids.map((id) => `${id}:${this.notes?.records.get(id)?.version ?? ""}`).join(",") : "";
    this.clientPanel.changed(`${record.version}|${notes}`);
  }

  schedule() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  }

  draw() {
    const props = this.props;
    const view = this.view;
    if (!props || !view || this.editing) return;
    if (view.ready && view.ids.length === 0) {
      // Not in the live view: in the Trash (a link, a notification, Back after Move to Trash) or gone. The single-record
      // read says which; until it answers the page says it is checking, not "not found" (docs/ui-states.md).
      if (this.absence === null) void this.checkAbsence();
      if (this.absence === "trash" || this.absence === "restored") render(this, this.drawTrashed());
      else if (this.absence === "purged") render(this, this.drawPurged());
      else if (this.absence === "failed")
        render(
          this,
          h(
            "p",
            { class: "ct-form__error", role: "alert" },
            t("record.checkFailed"),
            " ",
            h("button", { type: "button", class: "ct-link-button", onclick: () => ((this.absence = null), this.schedule()) }, t("trash.retry")),
          ),
        );
      else render(this, h("p", { class: "ct-record__empty ct-muted" }, t(this.absence === "missing" ? "record.notFound" : "app.loading")));
      return;
    }
    this.absence = null;
    if (view.ready && !this.record()) {
      view.ensure(0, 1).catch((e) => {
        this.failure = errorMessageKey(e);
        this.schedule();
      });
    }
    const record = this.record();
    if (this.failure) {
      render(this, h("p", { class: "ct-form__error", role: "alert" }, t(this.failure)));
      return;
    }
    if (!record) {
      render(this, h("p", { class: "ct-record__empty ct-muted" }, t("app.loading")));
      return;
    }
    if (record.version !== this.loadedVersion && !props.compact) {
      this.loadedVersion = record.version;
      void this.loadActivity();
    }
    const scroller = this.querySelector(".ct-record__scroll");
    const top = scroller?.scrollTop ?? 0;
    // Text being typed survives redraws: these inputs are kept and get their focus back.
    const typing = [this.composer, this.layoutName].find((x) => x === document.activeElement);
    const caret = typing?.selectionStart ?? 0;
    // The client feedback panel is kept across redraws; a box being typed in there keeps its focus too.
    const panelFocus = this.clientPanel?.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
    if (!props.compact) this.syncClientPanel(record);
    render(this, props.compact ? this.drawCompact(record) : this.drawFull(record));
    if (panelFocus?.isConnected) panelFocus.focus();
    const after = this.querySelector(".ct-record__scroll");
    if (after) after.scrollTop = top;
    if (after && this.keepsScroll) {
      // Back, Forward or a reload: the position this page had, once the record is drawn.
      if (this.pendingScroll === undefined) this.pendingScroll = restoredScroll();
      if (this.pendingScroll !== null) after.scrollTop = this.pendingScroll;
      this.pendingScroll = null;
      after.addEventListener("scroll", () => keepScroll(after.scrollTop), { passive: true });
    }
    if (typing) {
      typing.focus();
      typing.setSelectionRange(caret, caret);
    }
  }

  /** Asks the single-record read whether a record the live view does not hold is in the Trash (ADR-0076). */
  async checkAbsence() {
    const props = this.props;
    if (!props) return;
    this.absence = "checking";
    try {
      const rec = await api("GET", `/records/${encodeURIComponent(props.type.key)}/${props.id}`);
      if (this.props !== props || this.absence !== "checking") return;
      this.absence = rec?.deleted ? "trash" : "missing";
      const display = props.type.fields.find((f) => f.key === props.type.displayField);
      const name = rec?.deleted && display ? fieldText(props.schema, display, rec.fields?.[display.key]) : "";
      if (name) links.remember(props.type.key, props.id, name);
    } catch (e) {
      if (this.props !== props || this.absence !== "checking") return;
      // Only the server's answer makes it "not found"; a failed request says so, with Retry (docs/ui-states.md rule 1).
      this.purged = e instanceof ApiError && e.status === 404 ? (e.details?.purged ?? null) : null;
      this.absence = e instanceof ApiError && e.status === 404 ? (this.purged ? "purged" : "missing") : "failed";
    }
    this.schedule();
  }

  /** The page of a record in the Trash: what happened, Restore when the reader may, and the way to the Trash. */
  drawTrashed() {
    const { type, projectId } = /** @type {RecordProps} */ (this.props);
    const name = links.name({ type: type.key, id: /** @type {RecordProps} */ (this.props).id });
    const trashHref = projectId !== null ? `/projects/${projectId}/trash` : "/trash";
    return h(
      "div",
      { class: "ct-record__trashed", role: "status" },
      icon("trash", { size: 24, class: "ct-record__trashed-icon" }),
      h("h1", { class: "ct-record__title", tabindex: "-1" }, name ?? `${type.label} #${/** @type {RecordProps} */ (this.props).id}`),
      h("p", {}, t("trash.recordInTrash", { type: type.label })),
      h(
        "div",
        { class: "ct-record__trashed-actions" },
        canTrash(type)
          ? h(
              "button",
              { type: "button", class: "ct-button ct-button--primary", disabled: this.restoring || this.absence === "restored", onclick: () => void this.restoreHere() },
              this.absence === "restored" ? t("trash.opening") : this.restoring ? t("trash.restoring") : t("trash.restore"),
            )
          : null,
        h("a", { class: "ct-link", href: trashHref }, t("trash.open")),
      ),
    );
  }

  /** The page of a record deleted for good: its name and when, from the journal's `purge` event (ADR-0081). */
  drawPurged() {
    const { type, id } = /** @type {RecordProps} */ (this.props);
    const info = /** @type {{ at: string, name: unknown }} */ (this.purged);
    const when = new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(info.at));
    return h(
      "div",
      { class: "ct-record__trashed", role: "status" },
      icon("trash", { size: 24, class: "ct-record__trashed-icon" }),
      h("h1", { class: "ct-record__title", tabindex: "-1" }, typeof info.name === "string" && info.name ? info.name : `${type.label} #${id}`),
      h("p", {}, t("trash.recordPurged", { type: type.label, when })),
    );
  }

  /** Restores the record shown; it comes back into the live view by delta, and the page draws it. */
  async restoreHere() {
    const props = this.props;
    if (!props || this.restoring) return;
    this.restoring = true;
    this.schedule();
    try {
      const res = await api("POST", "/bulk/restore", { type: props.type.key, ids: [props.id], expectedCount: 1 });
      const tx = res.tx;
      // Restored: the button stays off until the record arrives by delta and the page draws it.
      if (this.props === props) this.absence = "restored";
      if (tx !== null && tx !== undefined) showUndo(t("trash.restoredOne", { name: links.name({ type: props.type.key, id: props.id }) ?? `#${props.id}` }), async () => {
          await api("POST", "/undo", { tx });
          // Back in the Trash: asked again, whether or not the record was drawn meanwhile.
          if (this.props === props) {
            this.absence = null;
            this.schedule();
          }
        });
    } catch (e) {
      showError(trashErrorText(e));
    } finally {
      this.restoring = false;
      this.schedule();
    }
  }

  /**
   * @param {RecordData} record
   * @param {string} [className]
   */
  drawThumbnail(record, className) {
    if (!this.props?.type.thumbnailSources?.length) return null;
    return this.thumbs.draw(record.id, this.view?.columns.get(record.id)?.[THUMBNAIL_KEY], className);
  }

  /** @param {RecordData} record */
  titleOf(record) {
    const { schema, type } = /** @type {RecordProps} */ (this.props);
    const field = type.displayField ? type.fields.find((f) => f.key === type.displayField) : undefined;
    const text = field ? fieldText(schema, field, record.fields[field.key]) : "";
    if (text) links.remember(type.key, record.id, text);
    return text || `#${record.id}`;
  }

  /** The record's star, kept across redraws so it is one element. @type {{ key: string, el: HTMLElement } | null} */
  star = null;

  /**
   * The star that adds the record to the person's favourites (ADR-0090).
   * @param {RecordData} record
   */
  starOf(record) {
    const { type, projectId } = /** @type {RecordProps} */ (this.props);
    const key = `${type.key}:${record.id}`;
    if (this.star?.key !== key) {
      const view = this;
      this.star = { key, el: starButton({ type: type.key, id: record.id, project: projectId ?? record.projectId, display: () => (view.record() ? view.titleOf(/** @type {RecordData} */ (view.record())) : null) }) };
    }
    return this.star.el;
  }

  /** @param {RecordData} record */
  fullHref(record) {
    const { schema, type, projectId } = /** @type {RecordProps} */ (this.props);
    return recordHref(schema, { type: type.key, id: record.id }, projectId ?? record.projectId);
  }

  /**
   * The inspector beside a grid: the picture, the status, the pipeline, every field.
   * @param {RecordData} record
   */
  drawCompact(record) {
    const { type } = /** @type {RecordProps} */ (this.props);
    return h(
      "div",
      { class: "ct-record ct-record--compact ct-record__scroll" },
      h(
        "div",
        { class: "ct-record__compact-head" },
        h("div", {}, h("a", { class: "ct-record__compact-title", href: this.fullHref(record) }, this.titleOf(record)), h("div", { class: "ct-record__type" }, type.label)),
        h("div", { class: "ct-record__compact-actions" }, this.drawStatuses(record), this.starOf(record)),
      ),
      this.drawThumbnail(record, "ct-record__picture"),
      this.drawDescription(record),
      this.drawPipeline(),
      this.drawFields(record, true),
    );
  }

  /** @param {RecordData} record */
  drawFull(record) {
    const props = /** @type {RecordProps} */ (this.props);
    const { type, schema } = props;
    const layout = this.currentLayout();
    const projectId = props.projectId ?? record.projectId;
    const deckProject = type.key === "project" ? record.id : projectId;
    // Wide: the fields sit in a panel beside the tabs (plan A3), so "All fields" is not a tab of its own there.
    const tabs = this.wide ? layout.tabs.filter((key) => key !== TAB_FIELDS) : layout.tabs;
    const visible = this.visibleTab();
    const tab = tabs.includes(visible) ? visible : (tabs[0] ?? TAB_ACTIVITY);
    // The tab shown instead (wide, "All fields" is the side panel) is opened for real, so a linked one loads its list.
    if (tab !== this.tab) queueMicrotask(() => this.props === props && this.tab !== tab && this.openTab(tab));
    const body = h("div", { class: "ct-record__scroll ct-record__body", role: "tabpanel" }, this.drawTab(record, tab, schema));
    return h(
      "div",
      { class: "ct-record" },
      this.editMode ? this.drawLayoutEditor() : null,
      h(
        "header",
        { class: "ct-record__head" },
        h(
          "div",
          { class: "ct-record__crumbs" },
          projectId !== null
            ? [
                h("a", { class: "ct-link ct-record__crumb-project", href: `/projects/${projectId}` }, links.name({ type: "project", id: projectId }) ?? t("grid.project")),
                h("span", { class: "ct-muted" }, "/"),
              ]
            : null,
          h("a", { class: "ct-record__type ct-record__type--badge", href: projectId !== null && type.projectScoped ? `/projects/${projectId}/${type.key}` : `/data/${type.key}` }, type.label),
          layout.name ? h("span", { class: "ct-record__view-name" }, `[${layout.name}]`) : null,
          h("span", { class: "ct-record__spacer" }),
          this.starOf(record),
          // Every record of a project can be opened in its software (ADR-0052); only a task becomes the program's task.
          deckProject !== null ? deckButton({ record: { type: type.key, id: record.id }, isTask: tasksOf(schema)?.type.key === type.key, projectId: deckProject }) : null,
          iconButton({ icon: "more", label: t("record.pageSettings"), haspopup: true, onclick: (e) => this.openPageMenu(/** @type {Element} */ (e.currentTarget)) }),
        ),
        h(
          "div",
          { class: "ct-record__title-row" },
          this.drawThumbnail(record, "ct-record__head-picture"),
          h("div", { class: "ct-record__title-box" }, h("div", { class: "ct-record__title-line" }, h("h1", { class: "ct-record__title", tabindex: "-1" }, this.titleOf(record)), this.drawStatuses(record)), this.drawDescription(record)),
          layout.headerFields.length ? this.drawHeaderFields(record, layout.headerFields) : null,
        ),
        h(
          "div",
          { class: "ct-record__tabs-row" },
          h(
            "div",
            { class: "ct-record__tabs", role: "tablist", "data-pan": "" },
            tabs.map((key) =>
              h(
                "button",
                {
                  type: "button",
                  role: "tab",
                  class: `ct-record__tab${key === tab ? " ct-record__tab--active" : ""}`,
                  "aria-selected": String(key === tab),
                  onclick: () => {
                    this.tabChosen = true;
                    this.openTab(key);
                  },
                },
                this.tabLabel(key),
                this.tabBadge(key),
              ),
            ),
          ),
          this.drawPipeline(),
        ),
      ),
      this.wide
        ? h(
            "div",
            { class: "ct-record__main" },
            body,
            h("aside", { class: "ct-record__aside", "aria-label": t("record.fields") }, this.clientPanel, h("h2", { class: "ct-record__panel-title" }, t("record.fields")), this.drawFields(record, false)),
          )
        : [this.clientPanel, body],
    );
  }

  /** @param {string} key */
  tabLabel(key) {
    if (key === TAB_ACTIVITY) return t("record.activity");
    if (key === TAB_FIELDS) return t("record.fields");
    const dash = this.dashTabs.find((x) => x.tab === key);
    if (dash) return dash.name;
    const link = this.linkTabs().find((x) => x.tab === key);
    if (!link) return key;
    // A type linking through two fields needs the field's name to tell the tabs apart.
    const twice = this.linkTabs().filter((x) => x.type.key === link.type.key).length > 1;
    return twice ? `${link.type.labelPlural} (${link.field.label})` : link.type.labelPlural;
  }

  /** @param {string} key */
  tabBadge(key) {
    // The open linked tab has a live view: its size is the count, kept for when another tab is chosen.
    if (key === this.tab && this.linked?.ready) this.counts[key] = this.linked.ids.length;
    const count = key === TAB_ACTIVITY ? (this.feedNotes ? (this.notes?.ids.length ?? 0) : 0) + this.shownEvents().length : this.counts[key];
    return count === undefined ? null : h("span", { class: "ct-record__tab-count ct-num" }, count);
  }

  /**
   * @param {RecordData} record
   * @param {string} tab
   * @param {Schema} schema
   * @returns {Node | Node[]}
   */
  drawTab(record, tab, schema) {
    if (tab === TAB_ACTIVITY) return this.drawActivity(record, schema);
    if (tab === TAB_FIELDS) return this.drawFields(record, false);
    if (tab.startsWith("dashboard:")) return this.drawDashboard(tab, record);
    return this.drawLinked(tab);
  }

  /** @param {RecordData} record */
  drawStatuses(record) {
    const { type } = /** @type {RecordProps} */ (this.props);
    return h(
      "span",
      { class: "ct-record__statuses" },
      // A query field's status (ADR-0070) is another record's, so it stays in the list, under its own label.
      usedFields(type.fields).filter((f) => f.type === "status" && !f.computed).map((f) => fieldView(f, record, /** @type {import("../../ui/fields.js").FieldContext} */ (this.ctx))),
    );
  }

  /** @param {RecordData} record */
  drawDescription(record) {
    const { type } = /** @type {RecordProps} */ (this.props);
    const field = usedFields(type.fields).find((f) => f.type === "longtext" && !f.builtin);
    const value = field ? record.fields[field.key] : null;
    return typeof value === "string" && value ? h("p", { class: "ct-record__description" }, value) : null;
  }

  /**
   * @param {RecordData} record
   * @param {string[]} keys
   */
  drawHeaderFields(record, keys) {
    const { type } = /** @type {RecordProps} */ (this.props);
    const ctx = /** @type {import("../../ui/fields.js").FieldContext} */ (this.ctx);
    return h(
      "dl",
      { class: "ct-record__strip", "data-pan": "" },
      keys.map((key) => {
        const field = type.fields.find((f) => f.key === key);
        // A field the project switched off (ADR-0031) stays in the layout for the projects that use it.
        if (!field || field.enabled === false) return null;
        return h("div", { class: "ct-record__strip-item" }, h("dt", {}, field.label), this.valueCell(field, record, ctx, "dd"));
      }),
    );
  }

  /**
   * A list of links on the record page (ADR-0113): every link the reader may see, the first LIST_CELL_MAX of them
   * here and "+N more" opening the order sheet with the whole list. A linked record the reader may not see is never
   * named or counted (its name comes back hidden, lib/links.js).
   * @param {Field} field
   * @param {RecordData} record
   * @param {import("../../ui/fields.js").FieldContext} ctx
   * @param {boolean} editable
   */
  listCell(field, record, ctx, editable) {
    const schema = /** @type {RecordProps} */ (this.props).schema;
    const items = itemsOf(record.fields[field.key]);
    if (!items.length) return "";
    // Asking for a name loads it; the server's answer says whether the reader may see the record.
    const { shown, rest } = cellLinks(items, (ref) => (links.name(ref), links.isHidden(ref)), LIST_CELL_MAX);
    if (!shown.length && !rest.length) return "";
    const more = rest.length ? this.visibleCount(rest) : 0;
    return h(
      "span",
      { class: "ct-record__list-cell" },
      h("span", { class: "ct-field__links ct-record__list-links" }, shown.map((ref) => h("a", { class: "ct-link", href: recordHref(schema, ref, ctx.projectId ?? record.projectId) }, links.name(ref) ?? "…"))),
      // Outside the scrolled links, so it is always on screen. While the rest is counted it says "More" without a
      // number, so a count of links the reader may not see is never shown.
      more !== 0
        ? h(
            "button",
            { type: "button", class: "ct-link-button ct-record__list-more", title: t("listOrder.title", { field: field.label }), onclick: () => openListOrder({ schema, record, field, editable }) },
            more === null ? t("listCell.moreCounting") : t("listCell.more", { count: more }),
          )
        : null,
    );
  }

  /**
   * How many of these links the reader may see, counted on the server (null while counting, or when it could not be
   * counted); the record page redraws when the count arrives.
   * @param {{ type: string, id: number }[]} refs
   * @returns {number | null}
   */
  visibleCount(refs) {
    const key = refs.map((r) => `${r.type}:${r.id}`).join(",");
    const known = this.listCounts.get(key);
    if (known !== undefined) return known;
    this.listCounts.set(key, null);
    void Promise.all(
      visibleCountQueries(refs).map((q) =>
        api("POST", "/count", q).then(
          (r) => Number(r?.count) || 0,
          // A type the reader may not see at all: none of its links count.
          (e) => (e instanceof ApiError && [400, 403, 404].includes(e.status) ? 0 : Promise.reject(e)),
        ),
      ),
    ).then(
      (counts) => {
        this.listCounts.set(key, counts.reduce((a, b) => a + b, 0));
        this.onChange();
      },
      // Not counted: the button stays "More", and opens the whole list.
      () => {},
    );
    return null;
  }

  /**
   * A field's value that starts editing when clicked.
   * @param {Field} field
   * @param {RecordData} record
   * @param {import("../../ui/fields.js").FieldContext} ctx
   * @param {"dd" | "div"} tag
   */
  valueCell(field, record, ctx, tag) {
    const editable = isEditable(field);
    const view = field.type === "multi_entity" && this.props?.schema ? this.listCell(field, record, ctx, editable) : fieldView(field, record, ctx);
    // Plain text gets its own box so a long value wraps in the field list (or, in the header strip, ends in an
    // ellipsis, with the whole value on hover and in the field list) instead of running past a phone screen's edge.
    const shown = typeof view === "string" && view ? h("span", { class: "ct-record__text", title: editable ? null : view }, view) : view;
    const cell = h(tag, { class: `ct-record__value${editable ? " ct-record__value--editable" : ""}`, title: editable ? t("grid.change", { field: field.label }) : null }, shown || (editable ? h("span", { class: "ct-muted" }, "—") : ""));
    // A file or image field opens its review (ADR-0038).
    if ((field.type === "file" || field.type === "image") && record.fields[field.key] != null) {
      cell.append(
        " ",
        h("a", { class: "ct-record__review", href: `/review/${encodeURIComponent(record.type)}/${record.id}/${encodeURIComponent(field.key)}`, title: t("review.openTitle", { field: field.label }) }, t("review.open")),
      );
      const value = record.fields[field.key];
      // File fields are not edited in place (isEditable), but the reader's edit right on them is what regenerating needs.
      if (isMediaValue(value)) cell.append(...this.fileActions(field, record, /** @type {{ id: number }} */ (value).id, canRegenerate(field)));
    }
    // An ordered list of records (ADR-0043): play it when its records have media, and change its order.
    if (field.type === "multi_entity" && this.props?.schema && itemsOf(record.fields[field.key]).length) {
      const schema = this.props.schema;
      if (isScreenable(schema, field))
        cell.append(" ", h("a", { class: "ct-record__review ct-record__list-action", href: screenHref({ type: record.type, id: record.id }, field.key), title: t("screen.playTitle", { field: field.label }) }, t("screen.play")));
      if (itemsOf(record.fields[field.key]).length > 1 || isScreenable(schema, field))
        cell.append(
          " ",
          h("button", { type: "button", class: "ct-link-button ct-record__review ct-record__list-action", title: t("listOrder.title", { field: field.label }), onclick: () => openListOrder({ schema, record, field, editable }) }, t("listOrder.open")),
        );
    }
    if (editable) {
      cell.addEventListener("click", (e) => {
        if (/** @type {Element} */ (e.target).closest("a, button, input, textarea")) return;
        editField(cell, field, record, ctx);
      });
    }
    return cell;
  }

  /**
   * A media file's previews: "Making previews…" while the worker runs, the reason when they failed, and Regenerate
   * for someone who may edit the field (the server checks again).
   * @param {Field} field
   * @param {RecordData} record
   * @param {number} fileId
   * @param {boolean} editable
   * @returns {(Node | string)[]}
   */
  fileActions(field, record, fileId, editable) {
    const state = this.fileStates.get(record.type, record.id, field.key, fileId);
    /** @type {(Node | string)[]} */
    const out = [];
    if (state.status === "processing") out.push(" ", h("span", { class: "ct-record__file-state", role: "status" }, h("span", { class: "ct-record__file-spinner", "aria-hidden": "true" }), t("regenerate.processing")));
    else if (state.done) out.push(" ", h("span", { class: "ct-record__file-state", role: "status" }, t("regenerate.done")));
    else if (state.status === "failed")
      out.push(" ", h("span", { class: "ct-record__file-state ct-record__file-state--failed", role: "status", title: state.error ?? "" }, t("regenerate.failed", { reason: (state.error ?? t("regenerate.noReason")).slice(0, 160) })));
    // Previews made without the colour conversion the file needed (ADR-0106): said, not hidden.
    if (state.status === "ready" && state.colorWarning)
      out.push(" ", h("span", { class: "ct-record__file-state ct-record__file-state--failed", role: "status", title: state.colorWarning }, t("regenerate.colorUnconverted")));
    if (editable && state.status !== "processing" && state.status !== "loading") {
      out.push(
        " ",
        h(
          "button",
          {
            type: "button",
            class: "ct-link-button ct-record__review ct-record__regenerate",
            title: t("regenerate.titleFor", { field: field.label }),
            onclick: async (/** @type {Event} */ e) => {
              const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
              b.disabled = true;
              try {
                const r = await confirmRegenerate({ records: { type: record.type, ids: [record.id], field: field.key } });
                if (r) this.fileStates.mark(record.type, record.id, field.key, fileId);
              } finally {
                b.disabled = false;
              }
            },
          },
          t("regenerate.action"),
        ),
      );
    }
    return out;
  }

  /**
   * Every field, as label and value.
   * @param {RecordData} record
   * @param {boolean} compact
   */
  drawFields(record, compact) {
    const { type } = /** @type {RecordProps} */ (this.props);
    const ctx = /** @type {import("../../ui/fields.js").FieldContext} */ (this.ctx);
    const fields = usedFields(type.fields).filter((f) => f.key !== type.displayField && !(compact && (f.builtin || (f.type === "status" && !f.computed) || f.type === "longtext")) && !(f.key === "project" && this.props?.projectId !== null));
    const list = (/** @type {Field[]} */ shown) =>
      h(
        "dl",
        { class: "ct-record__fields" },
        // Each label opens its field's history (ADR-0068).
        shown.map((f) => h("div", { class: "ct-record__field" }, h("dt", { class: "ct-record__label" }, h("span", { class: "ct-record__label-text" }, f.label), formulaMarker(f), hasHistory(f) ? historyButton(ctx.schema, record, f) : null), this.valueCell(f, record, ctx, "dd"))),
      );
    // The shared layout's sections (ADR-0069); fields no section names come last, folded, so none is hidden.
    const sections = this.shared?.page?.layout.sections;
    if (!sections?.length) return list(fields);
    const groups = fieldGroups(fields, sections);
    return h(
      "div",
      { class: "ct-record__sections" },
      groups.map((g) => {
        const title = g.other ? t("record.otherFields") : g.title;
        if (g.collapsed) return h("details", { class: "ct-record__section" }, h("summary", { class: "ct-record__section-title" }, title ?? t("record.untitledSection")), list(g.fields));
        return h("section", { class: "ct-record__section" }, title ? h("h3", { class: "ct-record__section-title" }, title) : null, list(g.fields));
      }),
    );
  }

  /** The tasks of this record per step, each with its status; a click changes the status. */
  drawPipeline() {
    const props = /** @type {RecordProps} */ (this.props);
    const pipeline = pipelineOf(props.schema, props.type.key);
    const tasks = this.tasks;
    if (!pipeline || !tasks || !tasks.ids.length) return null;
    const ctx = /** @type {import("../../ui/fields.js").FieldContext} */ (this.ctx);
    const rows = tasks.ids.map((id) => tasks.records.get(id)).filter((r) => r !== undefined);
    const name = (/** @type {RecordData} */ r) => {
      const ref = r.fields[pipeline.step.key];
      return ref ? (links.name(ref) ?? "…") : "—";
    };
    return h(
      "div",
      { class: "ct-record__pipeline", "data-pan": "", role: "group", "aria-label": t("record.pipeline") },
      rows
        .sort((a, b) => name(a).localeCompare(name(b), locale(), { numeric: true }))
        .map((r) => {
          const choice = pipeline.statuses.find((c) => c.key === r.fields[pipeline.status.key]);
          /** @type {HTMLElement} */
          const el = chip({
            label: `${name(r)}: ${choice?.key?.toUpperCase() ?? "—"}`,
            color: choice?.color,
            small: true,
            title: choice?.label,
            onclick: (e) => {
              e.stopPropagation();
              editField(el, pipeline.status, r, {
                ...ctx,
                save: (record, field, value) =>
                  saveField(record, field, value, (saved) => {
                    tasks.put(saved);
                    this.schedule();
                  }),
              });
            },
          });
          return el;
        }),
    );
  }

  /**
   * Notes about the record and its history, newest first.
   * @param {RecordData} record
   * @param {Schema} schema
   */
  drawActivity(record, schema) {
    const props = /** @type {RecordProps} */ (this.props);
    /** @type {{ at: string, node: Node }[]} */
    const items = [];
    const notesInfo = notesOf(schema);
    // The feed rule or the reader's quick filter can leave notes out (ADR-0079); the server says which.
    for (const id of this.feedNotes ? (this.notes?.ids ?? []) : []) {
      const note = this.notes?.records.get(id);
      if (!note || !notesInfo) continue;
      const author = note.fields[NOTE.author];
      const authorName = author ? (links.name(author) ?? "…") : t("record.unknownAuthor");
      const project = props.projectId ?? note.projectId;
      const subject = String(note.fields[NOTE.subject] ?? "");
      // A note about one of the records under this one says which.
      const anchor = noteAnchor(notesInfo, props.type.key);
      const target = anchor ? note.fields[anchor.key] : null;
      const targetType = target && isRolledUp({ type: props.type.key, id: props.id }, target) ? entityType(schema, target.type) : null;
      items.push({
        at: String(note.fields.created_at ?? ""),
        node: this.activityItem(authorName, String(note.fields.created_at ?? ""), [
          targetType ? this.aboutLine(targetType, target, null, note.projectId) : null,
          project !== null ? h("a", { class: "ct-record__note-subject", href: `/projects/${project}/notes/${note.id}` }, subject) : h("span", { class: "ct-record__note-subject" }, subject),
          h("p", { class: "ct-record__note-body" }, String(note.fields[NOTE.body] ?? "")),
        ]),
      });
    }
    for (const event of this.shownEvents()) {
      items.push({ at: String(event.at), node: this.activityItem(byLabel(event.actor?.name ?? t("record.unknownAuthor"), event.automation), String(event.at), this.describeEvent(event, schema)) });
    }
    items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    const canPost = !!notesInfo && !!noteAnchor(notesInfo, props.type.key) && this.projectOf(record) !== null;
    this.composer.placeholder = t("record.postNote", { name: this.titleOf(record) });
    this.composer.setAttribute("aria-label", this.composer.placeholder);
    return h(
      "section",
      { class: "ct-record__panel" },
      h(
        "h2",
        { class: "ct-record__panel-title" },
        icon("activity"),
        t("record.activityTitle"),
        h(
          "span",
          { class: "ct-record__panel-links" },
          h(
            "button",
            {
              type: "button",
              class: `ct-link-button ct-record__panel-link ct-record__show${this.show.size < SHOW_KINDS.length ? " ct-record__show--narrowed" : ""}`,
              "aria-haspopup": "menu",
              onclick: (/** @type {Event} */ e) => this.openShowMenu(/** @type {HTMLElement} */ (e.currentTarget)),
            },
            this.show.size < SHOW_KINDS.length ? t("record.showSome", { count: this.show.size, total: SHOW_KINDS.length }) : t("record.show"),
            icon("chevron-down", { size: 12 }),
          ),
        ),
      ),
      canPost
        ? h(
            "form",
            {
              class: "ct-record__composer",
              onsubmit: (e) => {
                e.preventDefault();
                void this.postNote(record);
              },
              onkeydown: (e) => {
                const k = /** @type {KeyboardEvent} */ (e);
                if (k.key === "Enter" && (k.ctrlKey || k.metaKey)) {
                  e.preventDefault();
                  void this.postNote(record);
                }
              },
            },
            this.composer,
            h("button", { type: "submit", class: "ct-button ct-button--primary" }, t("record.post")),
          )
        : null,
      // A failed read says so even when notes show: the changes are missing (partial).
      this.activityState === "failed"
        ? h(
            "p",
            { class: "ct-form__error", role: "alert" },
            t("record.activityFailed"),
            " ",
            h("button", { type: "button", class: "ct-link-button", onclick: () => void this.loadActivity({ reset: true }) }, t("record.retry")),
          )
        : null,
      items.length
        ? h("ul", { class: "ct-record__feed" }, items.map((x) => x.node))
        : this.activityState === "loading"
          ? h("p", { class: "ct-muted", role: "status" }, t("app.loading"))
          : this.activityState === "failed" || this.nextBefore !== null
            ? null
            : h("p", { class: "ct-muted" }, t(this.show.size < SHOW_KINDS.length ? "record.noActivityShown" : "record.noActivity")),
      // Rules that match rarely can answer a page with few events or none and a cursor (ADR-0079): older ones load on ask.
      this.activityState === "ready" && this.nextBefore !== null
        ? h(
            "p",
            { class: "ct-record__more" },
            h("button", { type: "button", class: "ct-link-button", disabled: this.loadingOlder, onclick: () => void this.loadOlder() }, this.loadingOlder ? t("app.loading") : t("record.showOlder")),
          )
        : null,
    );
  }

  /** @param {RecordData} record */
  projectOf(record) {
    return record.type === "project" ? record.id : (record.projectId ?? this.props?.projectId ?? null);
  }

  /**
   * @param {string} who
   * @param {string} at
   * @param {Node | (Node | null)[]} body
   */
  activityItem(who, at, body) {
    const initials = who
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0] ?? "")
      .join("")
      .toUpperCase();
    return h(
      "li",
      { class: "ct-record__item" },
      h("span", { class: "ct-avatar", "aria-hidden": "true" }, initials),
      h("div", { class: "ct-record__item-body" }, h("div", { class: "ct-record__item-head" }, h("span", { class: "ct-record__who" }, who), h("time", { class: "ct-muted ct-num", datetime: at }, formatWhen(at))), body),
    );
  }

  /**
   * @param {any} event
   * @param {Schema} schema
   * @returns {Node[]}
   */
  describeEvent(event, schema) {
    const props = /** @type {RecordProps} */ (this.props);
    // An event of a record under this one (its task, version, note; ADR-0062) says which record it is about.
    const own = !isRolledUp({ type: props.type.key, id: props.id }, { type: event.type, id: event.id });
    const type = own ? props.type : entityType(schema, event.type);
    if (!type) return [];
    const about = own ? null : this.aboutLine(type, { type: event.type, id: event.id }, event.display, event.project, event.op === "delete" || event.op === "purge");
    const lines = this.eventLines(event, schema, type);
    return about ? [about, ...lines] : lines;
  }

  /**
   * "Version sh010_anim_v002", linked to its page: what a rolled-up item is about.
   * @param {EntityType} type
   * @param {{ type: string, id: number }} ref
   * @param {string | null | undefined} name
   * @param {number | null | undefined} project
   * @param {boolean} [gone] deleted: no link
   */
  aboutLine(type, ref, name, project, gone = false) {
    const schema = /** @type {RecordProps} */ (this.props).schema;
    const label = name || links.name(ref) || `#${ref.id}`;
    return h(
      "p",
      { class: "ct-record__item-about ct-muted" },
      `${type.label} `,
      gone ? h("span", {}, label) : h("a", { class: "ct-link", href: recordHref(schema, ref, project ?? this.props?.projectId ?? null) }, label),
    );
  }

  /**
   * @param {any} event
   * @param {Schema} schema
   * @param {EntityType} type the type of the event's record
   * @returns {Node[]}
   */
  eventLines(event, schema, type) {
    if (event.op === "create") return [h("p", { class: "ct-record__item-text" }, t("record.created", { type: type.label }))];
    if (event.op === "delete") return [h("p", { class: "ct-record__item-text" }, t("record.deleted", { type: type.label }))];
    if (event.op === "purge") return [h("p", { class: "ct-record__item-text" }, t("record.purged", { type: type.label }))];
    if (event.op === "restore") return [h("p", { class: "ct-record__item-text" }, t("record.restored", { type: type.label }))];
    return Object.entries(event.changes ?? {}).map(([key, pair]) => {
      const field = type.fields.find((f) => f.key === key);
      const [from, to] = /** @type {[unknown, unknown]} */ (pair);
      const text = (/** @type {unknown} */ v) => (field ? fieldText(schema, field, v) : String(v ?? "")) || "—";
      return h("p", { class: "ct-record__item-text" }, h("span", { class: "ct-muted" }, `${field?.label ?? key}: `), text(from), " → ", h("strong", {}, text(to)));
    });
  }

  /** @param {RecordData} record */
  async postNote(record) {
    const props = /** @type {RecordProps} */ (this.props);
    const body = this.composer.value.trim();
    const project = this.projectOf(record);
    // Fields the project switched off (ADR-0031) are not written: without its anchor field a note cannot hang here.
    const notes = notesOf(props.schema);
    const anchor = notes && noteAnchor(notes, props.type.key);
    if (!body || project === null || !notes || !anchor) return;
    const user = currentUser();
    try {
      await api("POST", "/batch", {
        ops: [
          {
            op: "create",
            type: NOTE.type,
            fields: {
              project: { type: "project", id: project },
              [NOTE.subject]: body.split("\n")[0]?.slice(0, 80),
              [NOTE.body]: body,
              [anchor.key]: { type: props.type.key, id: props.id },
              [NOTE.status]: NEW_STATUS,
              ...(notes.author && user?.person ? { [NOTE.author]: user.person } : {}),
            },
          },
        ],
        // Where a "today" default counts the date (ADR-0030).
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      this.composer.value = "";
    } catch (e) {
      showError(errorText(e));
    }
  }

  /**
   * The records of a linking type, live.
   * @param {string} tab
   */
  drawLinked(tab) {
    const props = /** @type {RecordProps} */ (this.props);
    const link = this.linkTabs().find((x) => x.tab === tab);
    const view = this.linked;
    if (!link || !view) return h("p", { class: "ct-muted" }, t("app.loading"));
    const type = link.type;
    const ctx = /** @type {import("../../ui/fields.js").FieldContext} */ (this.ctx);
    const display = type.displayField ? type.fields.find((f) => f.key === type.displayField) : undefined;
    const columns = linkedColumns(type, link.field, { studioWide: this.layoutProject() === null });
    const saveCtx = {
      ...ctx,
      save: (/** @type {RecordData} */ record, /** @type {Field} */ field, /** @type {unknown} */ value) =>
        saveField(record, field, value, (saved) => {
          view.put(saved);
          this.schedule();
        }),
    };
    const rows = view.ids.slice(0, LINKED_SHOWN);
    const project = props.projectId;
    const more = project !== null && type.projectScoped ? `/projects/${project}/${type.key}?f=${encodeURIComponent(JSON.stringify(linkFilter(link.field, { type: props.type.key, id: props.id })))}` : null;
    const template = `minmax(11rem, 1.4fr) repeat(${columns.length}, minmax(7rem, 1fr))`;
    /** @param {HTMLElement} row */
    const sized = (row) => {
      row.style.gridTemplateColumns = template;
      return row;
    };
    return h(
      "section",
      { class: "ct-record__panel" },
      h(
        "h2",
        { class: "ct-record__panel-title" },
        this.tabLabel(tab),
        h("span", { class: "ct-count ct-num" }, view.ids.length),
        h(
          "span",
          { class: "ct-record__panel-links" },
          // A new record of the type, created already linked to this one (ADR-0069). Only with the schema of the record's
          // project: another project's (or the studio-wide) schema may offer fields this project does not use.
          (props.schema.project ?? null) === this.layoutProject() && canCreateLinked(type, link.field, this.layoutProject())
            ? h(
                "button",
                {
                  type: "button",
                  class: "ct-link-button ct-record__panel-link",
                  onclick: () =>
                    void openCreateRecord({
                      schema: props.schema,
                      type,
                      projectId: this.layoutProject(),
                      initial: { [link.field.key]: linkValue(link.field, { type: props.type.key, id: props.id }) },
                    }).catch((e) => showError(e)),
                },
                t("create.new", { type: type.label }),
              )
            : null,
          more ? h("a", { class: "ct-link ct-record__panel-link", href: more }, t("record.openInGrid")) : null,
        ),
      ),
      rows.length === 0 && view.ready ? h("p", { class: "ct-muted" }, t("record.noneLinked", { type: type.labelPlural })) : null,
      rows.length
        ? h(
            "div",
            { class: "ct-record__linked", role: "table", "data-pan": "" },
            sized(h("div", { class: "ct-record__linked-row ct-record__linked-row--head", role: "row" }, h("span", { role: "columnheader" }, display?.label ?? "#"), columns.map((f) => h("span", { role: "columnheader" }, f.builtin && f.key === "project" ? t("grid.project") : f.label)))),
            rows.map((id) => {
              const r = view.records.get(id);
              if (!r) return sized(h("div", { class: "ct-record__linked-row", role: "row" }, h("span", { class: "ct-table__placeholder" })));
              return sized(
                h(
                  "div",
                  { class: "ct-record__linked-row", role: "row" },
                  h("a", { class: "ct-table__title", role: "cell", href: recordHref(props.schema, { type: type.key, id }, props.projectId ?? r.projectId) }, display ? fieldText(props.schema, display, r.fields[display.key]) || `#${id}` : `#${id}`),
                  columns.map((f) => h("span", { role: "cell" }, fieldView(f, r, saveCtx))),
                ),
              );
            }),
          )
        : null,
      view.ids.length > LINKED_SHOWN ? h("p", { class: "ct-muted" }, t("record.moreLinked", { count: view.ids.length - LINKED_SHOWN })) : null,
    );
  }

  // --- Page views ------------------------------------------------------------------------------

  /** @param {Element} anchor */
  openPageMenu(anchor) {
    const layouts = /** @type {import("../../lib/record-layout.js").RecordLayouts} */ (this.layouts);
    const { type } = /** @type {RecordProps} */ (this.props);
    const record = this.record();
    const schema = /** @type {RecordProps} */ (this.props).schema;
    openMenu({
      anchor,
      align: "end",
      items: [
        // The record itself: a copy opens in its place, with Undo in the toast.
        ...(record && canDuplicate(type)
          ? [
              {
                label: t("duplicate.actionOne"),
                onSelect: () => void this.duplicate(record, schema, false),
              },
              ...(hasRelated(schema, type) ? [{ label: t("duplicate.withAction"), onSelect: () => void this.duplicate(record, schema, true) }] : []),
              { separator: true },
            ]
          : []),
        { heading: t("record.switchView") },
        ...layouts.views.map((v) => ({
          label: v.name ?? t("record.defaultView"),
          checked: v.id === layouts.active,
          onSelect: () => {
            if (hasOwnLayout(type.key)) {
              layouts.active = v.id;
              saveLayouts(type.key, layouts);
            } else {
              // Only the open view changes: the person keeps following the shared layout (ADR-0069).
              const tabs = this.pageTabs();
              const base = loadLayouts(type, tabs);
              base.active = v.id;
              saveLayouts(type.key, base, { follow: true });
              this.layouts = withShared(base, this.shared?.page?.layout, type, tabs);
            }
            this.openTab(this.visibleTab());
          },
        })),
        { separator: true },
        {
          label: this.editMode ? t("record.leaveEditor") : t("record.configure"),
          icon: "layout",
          onSelect: () => {
            this.editMode = !this.editMode;
            this.schedule();
          },
        },
        // Back to the layout shared with the person's role, once they have one of their own (ADR-0069).
        ...(this.shared?.page && hasOwnLayout(type.key)
          ? [
              {
                label: t("record.useShared"),
                onSelect: () => {
                  const tabs = this.pageTabs();
                  this.layouts = withShared(followShared(type, tabs, layouts), this.shared?.page?.layout, type, tabs);
                  this.openTab(this.visibleTab());
                  this.schedule();
                },
              },
            ]
          : []),
        ...(this.shared?.canSet
          ? [
              {
                label: t("record.sharedLayout"),
                icon: "settings",
                onSelect: () => {
                  const props = /** @type {RecordProps} */ (this.props);
                  const layout = this.currentLayout();
                  const label = (/** @type {string} */ key) => props.type.fields.find((f) => f.key === key)?.label ?? key;
                  openSharedLayout({ type: props.type, project: this.layoutProject(), header: layout.headerFields, tabs: layout.tabs, fieldLabel: label, tabLabel: (key) => this.tabLabel(key) })
                    .then((changed) => {
                      if (changed) void this.loadShared();
                    })
                    .catch((e) => showError(errorText(e)));
                },
              },
            ]
          : []),
        // Move to Trash (ADR-0077): the page then says "In the Trash" and offers Restore; Undo is in the toast too.
        ...(canTrash(type) && this.record()
          ? [
              { separator: true },
              {
                label: t("trash.move"),
                icon: "trash",
                danger: true,
                onSelect: () => {
                  const record = this.record();
                  if (record) void moveToTrash(type, [record.id], { name: this.titleOf(record) });
                },
              },
            ]
          : []),
      ],
    });
  }

  /**
   * Duplicates the record, alone or with the records linked under it (ADR-0086), and opens the copy.
   * @param {RecordData} record
   * @param {Schema} schema
   * @param {boolean} withRelated
   */
  async duplicate(record, schema, withRelated) {
    const props = /** @type {RecordProps} */ (this.props);
    const display = props.type.fields.find((f) => f.key === props.type.displayField);
    const name = display ? fieldText(schema, display, record.fields[display.key]) : "";
    const names = new Map(name ? [[record.id, name]] : []);
    const copies = withRelated ? await duplicateWithRelated(schema, props.type, [record.id], names) : await duplicateRecords(props.type, [record.id], names);
    const copy = copies?.[0];
    if (copy !== undefined && this.props === props) navigate(recordHref(schema, { type: props.type.key, id: copy }, props.projectId ?? record.projectId));
  }

  /** The bar that edits the current view: header fields, tabs, and saving as a new view. */
  drawLayoutEditor() {
    const props = /** @type {RecordProps} */ (this.props);
    const layouts = /** @type {import("../../lib/record-layout.js").RecordLayouts} */ (this.layouts);
    const layout = this.currentLayout();
    const commit = () => {
      saveLayouts(props.type.key, layouts);
      this.schedule();
    };
    const name = this.layoutName;
    const allTabs = [TAB_ACTIVITY, ...this.pageTabs(), TAB_FIELDS];
    return h(
      "div",
      { class: "ct-record__editor" },
      h("span", { class: "ct-record__editor-title" }, icon("layout"), t("record.editorTitle", { name: layout.name ?? t("record.defaultView") })),
      h(
        "div",
        { class: "ct-record__editor-group" },
        h("span", { class: "ct-record__editor-label" }, t("record.headerFields")),
        usedFields(headerCandidates(props.type)).map((f) => {
          const on = layout.headerFields.includes(f.key);
          return h(
            "span",
            { class: "ct-record__editor-item" },
            checkItem({
              checked: on,
              label: f.label,
              onclick: () => {
                layout.headerFields = on ? layout.headerFields.filter((k) => k !== f.key) : [...layout.headerFields, f.key];
                commit();
              },
            }),
            on
              ? [
                  h(
                    "button",
                    {
                      type: "button",
                      class: "ct-record__editor-move",
                      title: t("record.moveLeft"),
                      "aria-label": t("record.moveLeft"),
                      onclick: () => {
                        layout.headerFields = moveItem(layout.headerFields, f.key, -1);
                        commit();
                      },
                    },
                    "←",
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      class: "ct-record__editor-move",
                      title: t("record.moveRight"),
                      "aria-label": t("record.moveRight"),
                      onclick: () => {
                        layout.headerFields = moveItem(layout.headerFields, f.key, 1);
                        commit();
                      },
                    },
                    "→",
                  ),
                ]
              : null,
          );
        }),
      ),
      h(
        "div",
        { class: "ct-record__editor-group" },
        h("span", { class: "ct-record__editor-label" }, t("record.tabs")),
        allTabs.map((key) => {
          const on = layout.tabs.includes(key);
          return h(
            "span",
            { class: "ct-record__editor-item" },
            checkItem({
              checked: on,
              label: this.tabLabel(key),
              onclick: () => {
                const next = on ? layout.tabs.filter((k) => k !== key) : [...layout.tabs, key];
                if (next.length) layout.tabs = next;
                this.openTab(this.visibleTab());
                commit();
              },
            }),
          );
        }),
      ),
      h(
        "form",
        {
          class: "ct-record__editor-save",
          onsubmit: (e) => {
            e.preventDefault();
            const text = name.value.trim();
            if (!text) return;
            const id = `view-${Date.now()}`;
            layouts.views.push({ id, name: text, headerFields: [...layout.headerFields], tabs: [...layout.tabs] });
            layouts.active = id;
            name.value = "";
            commit();
          },
        },
        name,
        h("button", { type: "submit", class: "ct-button" }, icon("save"), t("record.saveView")),
      ),
      h(
        "button",
        {
          type: "button",
          class: "ct-button ct-button--primary",
          onclick: () => {
            this.editMode = false;
            this.schedule();
          },
        },
        t("record.done"),
      ),
    );
  }
}

/** A new, empty record element. @returns {CtRecordView} */
export function createRecordView() {
  return /** @type {any} */ (document.createElement("ct-record-view"));
}

/** @param {string} at */
function formatWhen(at) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const minutes = Math.round((Date.now() - d.getTime()) / 60000);
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: "auto", style: "short" });
  if (minutes < 60) return rtf.format(-minutes, "minute");
  if (minutes < 24 * 60) return rtf.format(-Math.round(minutes / 60), "hour");
  if (minutes < 7 * 24 * 60) return rtf.format(-Math.round(minutes / 1440), "day");
  return new Intl.DateTimeFormat(locale(), { dateStyle: "medium" }).format(d);
}
