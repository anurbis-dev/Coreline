// The board view of an entity page (ADR-0073): the page's live view in columns by one field, and optionally in lanes by
// a second. Cards are windowed per cell; dragging cards to another cell, "Move to…" on a card, or a long press on a
// phone writes the fields as one batch with one undo. People columns show their load from the aggregate engine.

import { locale, t } from "../../i18n/index.js";
import { errorMessageKey } from "../../lib/api.js";
import { BOARD_LIMIT, BOARD_PAGE, boardColumns, boardFields, cellKey, cellKeys, columnLoads, defaultBoardField, isMultiField, loadQuery, moveOps, placeCards, shownLanes, valueKeys, weekLevel, weekLoads, weekQuery, weekUsed } from "../../lib/board.js";
import { mondayOf, today } from "../../lib/workload.js";
import { api } from "../../lib/api.js";
import { viewFilter } from "../../lib/grid-state.js";
import { createStaleWatch } from "../../lib/stale-watch.js";
import { h, render } from "../../lib/dom.js";
import { saveBatch } from "../../lib/save.js";
import { asksForTime } from "../../lib/time-log.js";
import { loadUiSettings, TASKS_MODEL, tasksModelOf, workloadModelOf } from "../../lib/ui-settings.js";
import { choicesOf } from "../../lib/schema.js";
import { groupKey } from "../../lib/summaries.js";
import { THUMBNAIL_KEY } from "../../lib/thumbnails.js";
import { iconButton } from "../../ui/controls.js";
import { fieldText, fieldView, isEditable, openLinkPicker } from "../../ui/fields.js";
import { icon } from "../../ui/icons.js";
import { openMenu } from "../../ui/popover.js";
import { showMessage } from "../../ui/toast.js";
import { listKeys } from "./facets.js";
import { Windowed } from "./windowed.js";

/**
 * @typedef {import("../ct-grid.js").CtGrid} Page
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/board.js").BoardColumn} BoardColumn
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 * @typedef {import("../../lib/board.js").ColumnLoad} ColumnLoad
 * @typedef {{ column: BoardColumn, ids: number[], el: HTMLElement, head: HTMLElement }} Col a column: its head, and
 *   without lanes the column itself
 * @typedef {{ column: BoardColumn, ids: number[], el: HTMLElement, head: HTMLElement, row: HTMLElement, visible: boolean }} Lane
 * @typedef {{ col: string, lane: string, ids: number[], el: HTMLElement, count: HTMLElement, win: Windowed }} Cell
 * @typedef {{ id: number, from: string, lane: string, x: number, y: number, card: HTMLElement, pointer: number,
 *   started: boolean, ghost: HTMLElement | null, target: string | null, cx: number, cy: number, frame: number }} Drag
 * @typedef {{ pointer: number, x: number, y: number, card: HTMLElement, timer: ReturnType<typeof setTimeout>, fired: boolean }} Press
 */

const GAP = 8;
/** The card's padding, title and gaps; a picture and each field add to it. */
const CARD_BASE = 44;
const CARD_THUMB = 104;
const LINE = 24;
/** How far the pointer moves before a press becomes a drag. */
const DRAG_START = 5;
/** The edge band, in pixels, where a drag scrolls the board or a column. */
const EDGE = 48;
/** The most records one move writes: a batch holds at most 1,000 operations (`MAX_BATCH` on the server). */
const MAX_MOVE = 1000;
/** How long a touch rests on a card before "Move to…" opens, and how far it may wander meanwhile. */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;
/** Lanes this far outside the board's viewport draw their cards ahead of a scroll. */
const LANE_MARGIN = "400px";

/** A list field's element type, to name one value of it. @param {Field} field @returns {Field} */
const elementField = (field) => (field.type === "multi_entity" ? { ...field, type: "entity" } : field.type === "multi_enum" ? { ...field, type: "enum" } : field);

export class BoardView {
  head = h("div", { class: "ct-cards__chooser ct-board__head" });
  notice = h("div", { class: "ct-board__notice ct-muted", role: "status" });
  /** @type {string | null} why reading the board's records failed, until Retry */
  loadError = null;
  board = h("div", { class: "ct-board" });
  /** @type {Map<string, Col>} by column key */
  cols = new Map();
  /** @type {Map<string, Lane>} by lane key; one lane keyed "" without lanes */
  lanes = new Map();
  /** @type {Map<string, Cell>} by `cellKey(lane, column)` */
  cells = new Map();
  /** The layout drawn (lanes or not, the column and lane keys), to tell when it must be laid out again. */
  drawnKeys = "";
  /** @type {Map<number, Record<string, unknown>>} fields being saved, by record: the card is drawn where it goes until the save ends */
  pending = new Map();
  /** @type {Drag | null} */
  drag = null;
  /** @type {Press | null} a touch resting on a card, before it becomes a long press */
  press = null;
  /** @type {IntersectionObserver | null} which lanes are near the viewport: only they draw cards */
  laneWatch = null;
  /** @type {Record<string, unknown> | null} the studio's settings, for the workload and task models */
  settings = null;
  /** The load of the people columns (ADR-0073): the request it answers, its answer, or why it failed. */
  load = /** @type {{ key: string, field: string, loads: Map<string, ColumnLoad> | null, error: string | null, ticket: number }} */ ({ key: "", field: "", loads: null, error: null, ticket: 0 });
  /** @type {ReturnType<typeof createStaleWatch> | null} */
  loadWatch = null;
  /** This week's capacity of the people columns (ADR-0073 amendment): the request it answers, its answer, or why it failed. */
  week = /** @type {{ key: string, field: string, cells: Map<string, import("../../lib/board.js").WeekCell> | null, error: string | null, ticket: number }} */ ({ key: "", field: "", cells: null, error: null, ticket: 0 });
  /** @type {ReturnType<typeof createStaleWatch>[]} tasks and bookings, in every project: a person's week is all of them */
  weekWatches = [];
  /** @type {BoardColumn[]} every lane, the empty ones too, for "Move to…" */
  allLanes = [];
  /** Set once the page let the board go: late answers and settings then change nothing. */
  disposed = false;

  /** @param {Page} page */
  constructor(page) {
    this.page = page;
    this.el = h("div", { class: "ct-cards__box ct-board__box" }, this.head, this.notice, this.board);
    this.board.addEventListener("click", (e) => this.onClick(e));
    this.board.addEventListener("keydown", (e) => this.onKey(e));
    this.board.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    // A long press opens "Move to…", not the browser's own menu, whichever of the two comes first.
    this.board.addEventListener("contextmenu", (e) => {
      if (!this.press) return;
      e.preventDefault();
      if (!this.press.fired) {
        clearTimeout(this.press.timer);
        this.firePress();
      }
    });
    // The browser's own drag of a link or picture would take over the card's drag.
    this.board.addEventListener("dragstart", (e) => {
      if (this.canMove()) e.preventDefault();
    });
    void loadUiSettings().then((settings) => {
      if (this.disposed) return;
      this.settings = settings;
      this.draw();
    });
  }

  // --- Config ----------------------------------------------------------------------------------

  /** @returns {Field | undefined} the field of the columns */
  field() {
    const page = this.page;
    const key = page.config?.board.field ?? (page.type ? defaultBoardField(page.columnFields()) : null);
    return key ? page.fieldOf(key) : undefined;
  }

  /** @returns {Field | undefined} the field of the lanes, when there are lanes */
  laneField() {
    const key = this.page.config?.board.lanes;
    const field = key ? this.page.fieldOf(key) : undefined;
    return field && field.key !== this.field()?.key ? field : undefined;
  }

  /** @returns {Field[]} */
  cardFields() {
    const page = this.page;
    return (page.config?.cardFields ?? []).map((k) => page.fieldOf(k)).filter((f) => f !== undefined);
  }

  cardHeight() {
    return CARD_BASE + (this.page.type?.thumbnailSources?.length ? CARD_THUMB : 0) + this.cardFields().length * LINE;
  }

  /** Whether the reader may move cards: the field is one they may edit (ADR-0073); the server checks each record too. */
  canMove() {
    const field = this.field();
    return Boolean(field && this.page.fieldCtx?.save && isEditable(field));
  }

  /** Whether a card may go to another lane: the lane field is one the reader may edit. */
  canMoveLane() {
    const lane = this.laneField();
    return Boolean(lane && this.canMove() && isEditable(lane));
  }

  drawHead() {
    const page = this.page;
    const type = page.type;
    const config = page.config;
    if (!type || !config) return;
    const field = this.field();
    const lane = this.laneField();
    // The fields the page offers as columns: used in this project, the project link left out on a project's page.
    const options = boardFields(page.columnFields());
    const select = h(
      "select",
      {
        class: "ct-input ct-board__field",
        "aria-label": t("board.columnsBy"),
        onchange: (/** @type {Event} */ e) => this.setField(/** @type {HTMLSelectElement} */ (e.target).value),
      },
      options.map((f) => h("option", { value: f.key, selected: f.key === field?.key }, f.label)),
    );
    const lanes = h(
      "select",
      {
        class: "ct-input ct-board__field",
        "aria-label": t("board.lanesBy"),
        onchange: (/** @type {Event} */ e) => this.setLanes(/** @type {HTMLSelectElement} */ (e.target).value),
      },
      h("option", { value: "", selected: !lane }, t("board.noLanes")),
      options.filter((f) => f.key !== field?.key).map((f) => h("option", { value: f.key, selected: f.key === lane?.key }, f.label)),
    );
    const cardOptions = type.fields.filter((f) => !f.builtin && f.key !== type.displayField && !["longtext", "file", "image"].includes(f.type));
    render(
      this.head,
      h("span", { class: "ct-cards__chooser-label" }, t("board.columnsBy")),
      options.length ? select : h("span", { class: "ct-muted" }, t("board.noFields")),
      options.length > 1 ? h("span", { class: "ct-cards__chooser-label" }, t("board.lanesBy")) : null,
      options.length > 1 ? lanes : null,
      lane
        ? h(
            "label",
            { class: "ct-check ct-board__empty-lanes" },
            h("input", { type: "checkbox", checked: config.board.showEmptyLanes, onchange: (/** @type {Event} */ e) => this.setShowEmptyLanes(/** @type {HTMLInputElement} */ (e.target).checked) }),
            t("board.showEmptyLanes"),
          )
        : null,
      iconButton({
        icon: "layout",
        label: t("grid.cardFields"),
        text: t("board.cardFields"),
        haspopup: true,
        class: "ct-tool--text",
        onclick: (e) =>
          void openMenu({
            anchor: /** @type {Element} */ (e.currentTarget),
            items: cardOptions.map((f) => ({
              label: f.label,
              active: config.cardFields.includes(f.key),
              onSelect: () => {
                config.cardFields = config.cardFields.includes(f.key) ? config.cardFields.filter((k) => k !== f.key) : [...config.cardFields, f.key];
                page.saveConfig();
                this.drawHead();
                this.draw(true);
              },
            })),
          }),
      }),
    );
    this.board.style.setProperty("--ct-card-height", `${this.cardHeight()}px`);
  }

  /** @param {string} key */
  setField(key) {
    const config = this.page.config;
    if (!config || config.board.field === key) return;
    const lanesGo = config.board.lanes === key;
    config.board = { ...config.board, field: key, lanes: lanesGo ? null : config.board.lanes, collapsed: [], collapsedLanes: lanesGo ? [] : config.board.collapsedLanes };
    this.page.saveConfig();
    this.drawHead();
    this.draw(true);
  }

  /** @param {string} key the lane field, "" for no lanes */
  setLanes(key) {
    const config = this.page.config;
    if (!config || (config.board.lanes ?? "") === key) return;
    config.board = { ...config.board, field: this.field()?.key ?? null, lanes: key || null, collapsedLanes: [] };
    this.page.saveConfig();
    this.drawHead();
    this.draw(true);
  }

  /** @param {boolean} on */
  setShowEmptyLanes(on) {
    const config = this.page.config;
    if (!config || config.board.showEmptyLanes === on) return;
    config.board = { ...config.board, field: this.field()?.key ?? null, showEmptyLanes: on };
    this.page.saveConfig();
    this.draw(true);
  }

  /** @param {"collapsed" | "collapsedLanes"} list @param {string} key */
  toggleCollapsed(list, key) {
    const config = this.page.config;
    if (!config) return;
    const keys = new Set(config.board[list]);
    if (keys.has(key)) keys.delete(key);
    else keys.add(key);
    config.board = { ...config.board, field: this.field()?.key ?? null, [list]: [...keys] };
    this.page.saveConfig();
    this.draw(true);
  }

  // --- Load ------------------------------------------------------------------------------------

  /**
   * Asks for the people columns' load when the column field, the filter or the models changed: open tasks and their
   * summed bid per column, from the aggregate engine under the reader's permissions. Kept live by `aggregates_stale`,
   * as the grid's summaries are (ADR-0048). Without a load (another field, no model, a bid the reader cannot see)
   * nothing is asked.
   * @param {Field} field
   * @param {boolean} [again] ask even when the request is the same: the numbers went stale
   */
  loadLoad(field, again = false) {
    const page = this.page;
    const type = page.type;
    const settings = this.settings;
    if (!type || !settings || this.disposed) return;
    const workload = workloadModelOf(settings);
    const tasks = tasksModelOf(settings);
    const filter = viewFilter(page.state, page.projectId, undefined, listKeys(page.schema, type));
    const body = loadQuery({
      workload,
      tasks,
      typeKey: type.key,
      field,
      filter,
      closed: workload?.tasks.closed ?? [],
      has: (k) => page.fieldOf(k) !== undefined,
    });
    if (!body) {
      this.loadWatch?.stop();
      this.loadWatch = null;
      this.load = { key: "", field: "", loads: null, error: null, ticket: this.load.ticket + 1 };
      return;
    }
    const key = JSON.stringify(body);
    if (key === this.load.key && !again) return;
    this.loadWatch ??= createStaleWatch(() => {
      const f = this.field();
      if (f) this.loadLoad(f, true);
    });
    this.loadWatch.set(type.key, [], filter);
    const ticket = this.load.ticket + 1;
    // A known answer for the same field stays drawn while it is read again.
    const keep = this.load.field === field.key ? this.load.loads : null;
    this.load = { key, field: field.key, loads: keep, error: null, ticket };
    const duration = page.fieldOf(/** @type {NonNullable<typeof workload>} */ (workload).tasks.bid)?.type === "duration";
    const hoursPerDay = workload?.hoursPerDay ?? 8;
    api("POST", "/aggregate", body).then(
      (/** @type {{ groups?: { by: unknown[], count: number, values: Record<string, unknown> }[] }} */ res) => {
        if (ticket !== this.load.ticket) return;
        this.load = { ...this.load, loads: columnLoads(res, { duration, hoursPerDay }), error: null };
        this.draw();
      },
      (e) => {
        if (ticket !== this.load.ticket) return;
        this.load = { ...this.load, loads: null, error: t(errorMessageKey(e)) };
        this.draw();
      },
    );
  }

  /**
   * Asks for this week's capacity of the people columns when the columns, the week or the models changed: one
   * `POST /api/workload` of one week for every person with a column, in every project, under the reader's permissions
   * (ADR-0073 amendment). Kept live by tasks and bookings changing, as the Workload page is. Without a workload model the
   * reader may use, task dates, or a people column field, nothing is asked and the line is hidden.
   * @param {Field} field
   * @param {BoardColumn[]} columns
   * @param {boolean} [again] ask even when the request is the same: the numbers went stale
   */
  loadWeek(field, columns, again = false) {
    const page = this.page;
    const type = page.type;
    const settings = this.settings;
    if (!type || !settings || this.disposed) return;
    const workload = workloadModelOf(settings);
    const tasks = tasksModelOf(settings);
    const body = weekQuery({
      workload,
      tasks,
      typeKey: type.key,
      field,
      columnKeys: columns.map((c) => c.key),
      from: mondayOf(today()),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    if (!body || !workload || !tasks) {
      for (const w of this.weekWatches) w.stop();
      this.weekWatches = [];
      this.week = { key: "", field: "", cells: null, error: null, ticket: this.week.ticket + 1 };
      return;
    }
    const key = JSON.stringify(body);
    if (key === this.week.key && !again) return;
    if (!this.weekWatches.length) {
      const stale = () => {
        const f = this.field();
        if (f) this.loadWeek(f, [...this.cols.values()].map((c) => c.column), true);
      };
      for (const k of [tasks.type, workload.bookings?.type]) {
        if (!k) continue;
        const w = createStaleWatch(stale);
        w.set(k, [], undefined);
        this.weekWatches.push(w);
      }
    }
    const ticket = this.week.ticket + 1;
    // A known answer for the same field stays drawn while it is read again.
    const keep = this.week.field === field.key ? this.week.cells : null;
    this.week = { key, field: field.key, cells: keep, error: null, ticket };
    api("POST", "/workload", body).then(
      (/** @type {{ people?: { id: number, weeks: import("../../lib/board.js").WeekCell[] }[] }} */ res) => {
        if (ticket !== this.week.ticket) return;
        this.week = { ...this.week, cells: weekLoads(res, workload.person), error: null };
        this.draw();
      },
      (e) => {
        if (ticket !== this.week.ticket) return;
        this.week = { ...this.week, cells: null, error: t(errorMessageKey(e)) };
        this.draw();
      },
    );
  }

  // --- Drawing ---------------------------------------------------------------------------------

  /**
   * The record's value as the board places it: a value being saved counts as saved.
   * @param {RecordData} record
   * @param {Field} field
   */
  valueOf(record, field) {
    const p = this.pending.get(record.id);
    return p && field.key in p ? p[field.key] : record.fields[field.key];
  }

  /** @param {RecordData} record @returns {RecordData} the record with the values being saved */
  withPending(record) {
    const p = this.pending.get(record.id);
    return p ? { ...record, fields: { ...record.fields, ...p } } : record;
  }

  /** @param {boolean} [relayout] lay the columns out again even when their keys did not change */
  draw(relayout = false) {
    const page = this.page;
    const view = page.view;
    const field = this.field();
    if (relayout) this.drawnKeys = "";
    if (!view || !page.type || this.disposed) return;
    const say = (/** @type {string} */ text, /** @type {Node | null} */ action = null) => {
      render(this.notice, text, action);
      this.notice.hidden = !text;
      this.notice.classList.toggle("ct-board__notice--error", action !== null);
    };
    const clear = () => {
      this.cols.clear();
      this.lanes.clear();
      this.cells.clear();
      this.laneWatch?.disconnect();
      this.laneWatch = null;
      this.drawnKeys = "";
      render(this.board);
    };
    if (!field) {
      say(t("board.noFields"));
      return clear();
    }
    if (view.error) {
      say(t("grid.viewError"));
      return clear();
    }
    if (!view.ready) {
      say(t("board.loading"));
      return;
    }
    if (view.ids.length > BOARD_LIMIT) {
      say(t("board.tooMany", { max: BOARD_LIMIT.toLocaleString(locale()) }));
      return clear();
    }
    // The board places every record: all of them are read first (as grouping does), then kept live by the deltas.
    const missing = view.ids.reduce((n, id) => n + (view.records.has(id) ? 0 : 1), 0);
    // Every row counts as shown, so stale pictures and query field values are read again for all of them. One read at
    // a time: each answer redraws, and a second call would ask again for rows not yet on their way.
    const whole = view.shown[0] === 0 && view.shown[1] >= view.ids.length;
    if (this.loadError !== null && missing) {
      // A failed read is said where the board would be, with a way out; nothing is asked again until Retry.
      const retry = h("button", { type: "button", class: "ct-link-button", onclick: () => ((this.loadError = null), this.draw()) }, t("board.retry"));
      say(t("board.loadFailed", { reason: this.loadError }), retry);
      return;
    }
    if ((missing || !whole) && !view.loading.size)
      void view.ensure(0, view.ids.length, BOARD_PAGE).catch((e) => {
        this.loadError = t(errorMessageKey(e));
        this.draw();
      });
    if (missing) {
      say(t("board.loadingCount", { done: (view.ids.length - missing).toLocaleString(locale()), total: view.ids.length.toLocaleString(locale()) }));
      // Columns already drawn stay until every record is read, so a refresh does not blink.
      return;
    }
    this.loadError = null;
    const records = view.ids.map((id) => this.withPending(/** @type {RecordData} */ (view.records.get(id))));
    const named = (/** @type {Field} */ f) => ({
      choices: choicesOf(page.schema, f),
      label: (/** @type {unknown} */ v) => fieldText(page.schema, elementField(f), v),
      noValue: t(f.type === "entity" || f.type === "multi_entity" ? "board.unassigned" : "filter.noValue"),
    });
    const columns = boardColumns(field, records, named(field));
    this.loadLoad(field);
    this.loadWeek(field, columns);
    if (this.load.error) {
      // The cards are right; only the load is missing. It is read again when tasks change, or now on Retry.
      const retry = h("button", { type: "button", class: "ct-link-button", onclick: () => this.loadLoad(field, true) }, t("board.retry"));
      say(t("board.loadUnread", { reason: this.load.error }), retry);
    } else if (this.week.error) {
      const retry = h("button", { type: "button", class: "ct-link-button", onclick: () => this.loadWeek(field, columns, true) }, t("board.retry"));
      say(t("board.weekUnread", { reason: this.week.error }), retry);
    } else say("");
    const laneField = this.laneField();
    const recordOf = (/** @type {number} */ id) => /** @type {RecordData} */ (view.records.get(id));
    const colKeys = (/** @type {number} */ id) => valueKeys(field, this.valueOf(recordOf(id), field));
    const laneKeys = (/** @type {number} */ id) => (laneField ? valueKeys(laneField, this.valueOf(recordOf(id), laneField)) : [""]);
    const byCol = placeCards(view.ids, colKeys);
    const byLane = laneField ? placeCards(view.ids, laneKeys) : new Map([["", view.ids]]);
    // Lanes with no card are hidden unless the view asks for them (ADR-0073 amendment); "Move to…" still offers them.
    // They stay in the layout, hidden, so a lane gaining its first card or losing its last does not lay the board out
    // again (which would reset every cell's scroll and replace a drag's target).
    const lanes = laneField ? boardColumns(laneField, records, named(laneField)) : [{ key: "", label: "", value: null }];
    this.allLanes = lanes;
    const shown = new Set((laneField ? shownLanes(lanes, byLane, Boolean(page.config?.board.showEmptyLanes)) : lanes).map((l) => l.key));
    // Every lane hidden for want of cards: said, so the board is not just blank under its heads.
    if (laneField && !shown.size && !this.load.error && !this.week.error) say(t("board.allLanesEmpty"));
    const byCell = placeCards(view.ids, (id) => cellKeys(laneKeys(id), colKeys(id)));
    const keys = JSON.stringify([laneField?.key ?? null, columns.map((c) => c.key), laneField ? lanes.map((l) => l.key) : []]);
    const collapsed = new Set(page.config?.board.collapsed ?? []);
    const collapsedLanes = new Set(page.config?.board.collapsedLanes ?? []);
    const relaid = keys !== this.drawnKeys;
    if (relaid) {
      // A new layout starts its cells afresh: a cell's scroller belongs to one place.
      this.cols.clear();
      this.lanes.clear();
      this.cells.clear();
    }
    /** @type {Map<string, Col>} */
    const cols = new Map();
    for (const column of columns) {
      const col = this.cols.get(column.key) ?? this.makeColumn(column, Boolean(laneField));
      col.column = column;
      col.ids = byCol.get(column.key) ?? [];
      cols.set(column.key, col);
      this.drawColumnHead(col, field, collapsed.has(column.key));
    }
    const rowHeight = this.cardHeight() + GAP;
    /** @type {Map<string, Lane>} */
    const laneMap = new Map();
    /** @type {Map<string, Cell>} */
    const cells = new Map();
    for (const column of lanes) {
      const lane = this.lanes.get(column.key) ?? this.makeLane(column, Boolean(laneField));
      lane.column = column;
      lane.ids = byLane.get(column.key) ?? [];
      laneMap.set(column.key, lane);
      if (laneField) lane.el.hidden = !shown.has(column.key);
      if (laneField) this.drawLaneHead(lane, laneField, collapsedLanes.has(column.key));
      for (const c of columns) {
        const key = cellKey(column.key, c.key);
        const cell = this.cells.get(key) ?? this.makeCell(column.key, c.key, Boolean(laneField));
        cell.ids = byCell.get(key) ?? [];
        cell.el.classList.toggle("ct-board__cell--collapsed", collapsed.has(c.key));
        cell.count.textContent = cell.ids.length ? cell.ids.length.toLocaleString(locale()) : "";
        // Sized now even when its cards are not drawn (a lane far away), so drawing them later moves nothing.
        cell.win.spacer.style.height = `${cell.ids.length * rowHeight}px`;
        cells.set(key, cell);
      }
    }
    this.cols = cols;
    this.lanes = laneMap;
    this.cells = cells;
    // Nodes are put in place only when the layout changes, so each cell keeps its scroll position.
    if (relaid) {
      this.drawnKeys = keys;
      this.layOut(Boolean(laneField));
    }
    this.drawCells();
  }

  /**
   * Puts the columns, lanes and cells in the board. Without lanes, each column holds its head and its one cell; with
   * lanes, the column heads make a row on top and each lane a band of cells below, the same columns in the same order.
   * @param {boolean} withLanes
   */
  layOut(withLanes) {
    this.board.classList.toggle("ct-board--lanes", withLanes);
    this.laneWatch?.disconnect();
    this.laneWatch = null;
    if (!withLanes) {
      for (const col of this.cols.values()) {
        const cell = this.cells.get(cellKey("", col.column.key));
        render(col.el, col.head, cell?.el ?? null);
      }
      render(
        this.board,
        [...this.cols.values()].map((c) => c.el),
      );
      return;
    }
    const heads = h("div", { class: "ct-board__heads" }, [...this.cols.values()].map((c) => c.el));
    for (const lane of this.lanes.values())
      render(
        lane.row,
        [...this.cols.values()].map((c) => this.cells.get(cellKey(lane.column.key, c.column.key))?.el ?? null),
      );
    render(this.board, heads, [...this.lanes.values()].map((l) => l.el));
    // Only lanes near the viewport draw cards, so a board of many lanes keeps a short DOM.
    this.laneWatch = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const lane = this.lanes.get(/** @type {HTMLElement} */ (e.target).dataset.lane ?? "");
          if (!lane) continue;
          lane.visible = e.isIntersecting;
          if (lane.visible) this.drawCells(lane.column.key);
        }
      },
      { root: this.board, rootMargin: `${LANE_MARGIN} 0px` },
    );
    for (const lane of this.lanes.values()) this.laneWatch.observe(lane.el);
  }

  /**
   * Draws the cards of the cells in view: not in a collapsed column or lane, nor in a lane far from the viewport.
   * @param {string} [only] one lane's cells
   */
  drawCells(only) {
    const withLanes = Boolean(this.laneField());
    const collapsed = new Set(this.page.config?.board.collapsed ?? []);
    const collapsedLanes = new Set(this.page.config?.board.collapsedLanes ?? []);
    for (const cell of this.cells.values()) {
      if (only !== undefined && cell.lane !== only) continue;
      if (collapsed.has(cell.col)) continue;
      if (withLanes) {
        const lane = this.lanes.get(cell.lane);
        if (!lane?.visible || collapsedLanes.has(cell.lane)) continue;
      }
      cell.win.draw();
    }
  }

  /** @param {BoardColumn} column @param {boolean} withLanes @returns {Col} */
  makeColumn(column, withLanes) {
    const head = h("div", { class: "ct-board__col-head" });
    const el = h("section", { class: `ct-board__col${withLanes ? " ct-board__col--head" : " ct-board__drop"}`, "data-col": column.key, ...(withLanes ? {} : { "data-lane": "" }) }, head);
    return { column, ids: [], el, head };
  }

  /** @param {BoardColumn} column @param {boolean} withLanes @returns {Lane} */
  makeLane(column, withLanes) {
    const head = h("div", { class: "ct-board__lane-head" });
    const row = h("div", { class: "ct-board__row" });
    const el = withLanes ? h("section", { class: "ct-board__lane", "data-lane": column.key }, head, row) : row;
    return { column, ids: [], el, head, row, visible: !withLanes };
  }

  /** @param {string} lane @param {string} col @param {boolean} withLanes @returns {Cell} */
  makeCell(lane, col, withLanes) {
    /** @type {Cell} */
    const cell = /** @type {any} */ ({ col, lane, ids: [] });
    cell.win = new Windowed({
      count: () => cell.ids.length,
      height: () => this.cardHeight() + GAP,
      draw: (first, last) => this.drawCards(cell, first, last),
      // A cell's own resize redraws it: not in a collapsed column or lane, nor in a lane far from the viewport.
      paused: () => {
        const board = this.page.config?.board;
        if (board?.collapsed.includes(col)) return true;
        return withLanes && (!this.lanes.get(lane)?.visible || Boolean(board?.collapsedLanes.includes(lane)));
      },
      // A lane's empty cell stays a drop target without saying so in every row.
      empty: () => (withLanes ? null : h("p", { class: "ct-board__empty ct-muted" }, t("board.emptyColumn"))),
    });
    cell.win.scroller.classList.add("ct-board__cards");
    cell.count = h("span", { class: "ct-board__cell-count ct-num ct-muted" });
    cell.el = withLanes ? h("div", { class: "ct-board__cell ct-board__drop", "data-col": col, "data-lane": lane }, cell.win.scroller, cell.count) : cell.win.scroller;
    return cell;
  }

  /** @param {Col} col @param {Field} field @param {boolean} collapsed */
  drawColumnHead(col, field, collapsed) {
    const { column } = col;
    col.el.classList.toggle("ct-board__col--collapsed", collapsed);
    const load = this.columnLoad(column.key, field);
    const week = this.columnWeek(column.key, field);
    col.el.setAttribute("aria-label", `${column.label}: ${col.ids.length}${load ? `, ${load.title}` : ""}${week ? `, ${week.title}` : ""}`);
    const dot = column.color ? h("span", { class: "ct-chip__dot", "aria-hidden": "true" }) : null;
    if (dot && column.color) dot.style.background = column.color;
    render(
      col.head,
      h(
        "button",
        {
          type: "button",
          class: "ct-board__collapse",
          title: t(collapsed ? "board.expand" : "board.collapse"),
          "aria-label": t(collapsed ? "board.expand" : "board.collapse"),
          "aria-expanded": String(!collapsed),
          onclick: () => this.toggleCollapsed("collapsed", column.key),
        },
        icon(collapsed ? "chevron-right" : "chevron-down", { size: 12 }),
      ),
      dot,
      h("span", { class: `ct-board__col-title${column.key === "" ? " ct-muted" : ""}`, title: `${field.label}: ${column.label}` }, column.label),
      load ? h("span", { class: "ct-board__load ct-num", title: load.title }, load.text) : null,
      h("span", { class: "ct-board__count ct-num" }, col.ids.length.toLocaleString(locale())),
      week ? h("span", { class: `ct-board__week ct-num ct-board__week--${week.level}`, title: week.title }, week.text) : null,
    );
  }

  /**
   * A people column's week as its head shows it (ADR-0073 amendment): used days against capacity, coloured by how full,
   * what is counted on hover. Nothing for a column without a person, a board without capacity, or before the first answer.
   * @param {string} key
   * @param {Field} field
   * @returns {{ text: string, title: string, level: string } | null}
   */
  columnWeek(key, field) {
    const cells = this.week.field === field.key ? this.week.cells : null;
    const cell = cells?.get(key);
    if (!cell) return null;
    const n = (/** @type {number} */ x) => x.toLocaleString(locale(), { maximumFractionDigits: 1 });
    const used = n(weekUsed(cell));
    const capacity = n(cell.capacity);
    return {
      text: t("board.week", { used, capacity }),
      title: t("board.weekTitle", { used, capacity, tasks: n(cell.taskDays), booked: n(cell.booked), leave: n(cell.leave) }),
      level: weekLevel(cell),
    };
  }

  /**
   * A people column's load as its head shows it: the summed bid of its open tasks in days, the open count on hover.
   * Nothing for a column field without a load, or before the first answer.
   * @param {string} key
   * @param {Field} field
   * @returns {{ text: string, title: string } | null}
   */
  columnLoad(key, field) {
    const loads = this.load.field === field.key ? this.load.loads : null;
    if (!loads) return null;
    const load = loads.get(key) ?? { count: 0, days: 0 };
    const days = (load.days ?? 0).toLocaleString(locale(), { maximumFractionDigits: 1 });
    return { text: t("board.loadDays", { days }), title: t("board.loadTitle", { count: load.count, days }) };
  }

  /** @param {Lane} lane @param {Field} field @param {boolean} collapsed */
  drawLaneHead(lane, field, collapsed) {
    const { column } = lane;
    lane.el.classList.toggle("ct-board__lane--collapsed", collapsed);
    lane.el.setAttribute("aria-label", `${field.label}: ${column.label}: ${lane.ids.length}`);
    const dot = column.color ? h("span", { class: "ct-chip__dot", "aria-hidden": "true" }) : null;
    if (dot && column.color) dot.style.background = column.color;
    render(
      lane.head,
      h(
        "button",
        {
          type: "button",
          class: "ct-board__collapse",
          title: t(collapsed ? "board.expandLane" : "board.collapseLane"),
          "aria-label": t(collapsed ? "board.expandLane" : "board.collapseLane"),
          "aria-expanded": String(!collapsed),
          onclick: () => this.toggleCollapsed("collapsedLanes", column.key),
        },
        icon(collapsed ? "chevron-right" : "chevron-down", { size: 12 }),
      ),
      dot,
      h("span", { class: `ct-board__lane-title${column.key === "" ? " ct-muted" : ""}` }, column.label),
      h("span", { class: "ct-board__count ct-num" }, lane.ids.length.toLocaleString(locale())),
    );
  }

  /** @param {Cell} cell @param {number} first @param {number} last */
  drawCards(cell, first, last) {
    const page = this.page;
    const view = page.view;
    const fields = this.cardFields();
    const title = page.type?.displayField ? page.fieldOf(page.type.displayField) : undefined;
    const thumbs = Boolean(page.type?.thumbnailSources?.length);
    const movable = this.canMove();
    // The record whose query field value the right pane lists (ADR-0104).
    const drill = page.drillSource;
    const out = [];
    for (let i = first; i < last; i++) {
      const id = /** @type {number} */ (cell.ids[i]);
      const record = view?.records.get(id);
      if (!record) continue;
      const drillField = drill?.id === id ? drill.field : null;
      out.push(
        h(
          "article",
          {
            class: `ct-card-item ct-board__card${page.selected.has(id) ? " ct-card-item--selected" : ""}${this.pending.has(id) ? " ct-board__card--saving" : ""}${movable ? " ct-board__card--movable" : ""}${drillField !== null ? " ct-card-item--drill" : ""}`,
            "aria-current": drillField !== null ? "true" : null,
            "data-id": id,
            "data-hl": page.marksFor(record).row?.color ?? null,
            "data-from": cell.col,
            "data-lane": cell.lane,
            tabindex: "0",
            "aria-busy": this.pending.has(id) ? "true" : null,
          },
          thumbs ? page.thumbs.draw(id, view?.columns.get(id)?.[THUMBNAIL_KEY], "ct-card-item__thumb") : null,
          h(
            "div",
            { class: "ct-board__card-top" },
            h("a", { class: "ct-table__title ct-card-item__title", href: page.titleHref(record) }, title ? fieldText(page.schema, title, record.fields[title.key]) || `#${id}` : `#${id}`),
            movable
              ? h(
                  "button",
                  { type: "button", class: "ct-board__move", title: t("board.moveTo"), "aria-label": t("board.moveTo"), "aria-haspopup": "menu", "data-move": "" },
                  icon("more", { size: 14 }),
                )
              : null,
          ),
          fields.map((f) => h("div", { class: `ct-card-item__line${drillField === f.key ? " ct-card-item__line--drill" : ""}`, title: f.label }, fieldView(f, record, page.fieldCtx))),
        ),
      );
    }
    return out;
  }

  // --- Selecting and moving --------------------------------------------------------------------

  /** The cards in screen order, lane by lane and column by column (collapsed ones left out), for Shift ranges. @returns {number[]} */
  order() {
    const collapsed = new Set(this.page.config?.board.collapsed ?? []);
    const collapsedLanes = new Set(this.laneField() ? (this.page.config?.board.collapsedLanes ?? []) : []);
    /** @type {number[]} */
    const out = [];
    for (const lane of this.lanes.keys()) {
      if (collapsedLanes.has(lane)) continue;
      for (const col of this.cols.keys()) if (!collapsed.has(col)) out.push(...(this.cells.get(cellKey(lane, col))?.ids ?? []));
    }
    return [...new Set(out)];
  }

  /** @param {MouseEvent} e */
  onClick(e) {
    const target = /** @type {Element} */ (e.target);
    const card = /** @type {HTMLElement | null} */ (target.closest(".ct-board__card"));
    if (!card) return;
    if (target.closest("[data-move]")) {
      this.openMoveMenu(/** @type {HTMLElement} */ (target.closest("[data-move]")), card);
      return;
    }
    if (target.closest("a, button, input")) return;
    this.page.onRowClick(Number(card.dataset.id), e);
  }

  /** @param {KeyboardEvent} e */
  onKey(e) {
    const card = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest?.(".ct-board__card"));
    if (!card || e.target !== card) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      this.page.onRowClick(Number(card.dataset.id), e);
    } else if (e.key === "m" && this.canMove()) {
      e.preventDefault();
      this.openMoveMenu(card, card);
    }
  }

  /**
   * The cards a move takes: the card, or every selected card when it is one of them. A selected record moves from the
   * column (and lane) the drag started in when it is there, else from its only one; one in several others stays, or
   * keeps its lanes.
   * @param {number} id
   * @param {string} from
   * @param {string} fromLane
   * @returns {{ record: RecordData, from: string, fromLane?: string }[]}
   */
  movingCards(id, from, fromLane) {
    const page = this.page;
    const field = this.field();
    const laneField = this.laneField();
    const view = page.view;
    if (!field || !view) return [];
    const ids = page.selected.has(id) && page.selected.size > 1 ? [...page.selected] : [id];
    const sourceOf = (/** @type {string[]} */ keys, /** @type {string} */ start, /** @type {boolean} */ self) => (self || keys.includes(start) ? start : keys.length === 1 ? keys[0] : undefined);
    /** @type {{ record: RecordData, from: string, fromLane?: string }[]} */
    const out = [];
    for (const x of ids) {
      const record = view.records.get(x);
      if (!record) continue;
      const source = sourceOf(valueKeys(field, this.valueOf(record, field)), from, x === id);
      if (source === undefined) continue;
      const lane = laneField ? sourceOf(valueKeys(laneField, this.valueOf(record, laneField)), fromLane, x === id) : undefined;
      out.push({ record, from: source, ...(lane !== undefined ? { fromLane: lane } : {}) });
    }
    return out;
  }

  /**
   * Moves cards to a column, and with lanes maybe to another lane: one batch, one undo (ADR-0073). A lone card that
   * changes one single-value field is saved as a field edit, so a status that asks for logged time still asks
   * (ADR-0059); a lone card that changes two fields, one of them asking, is saved field by field, the asking one last.
   * Several cards cannot go to an asking status at once. The cards are drawn where they go while the save runs, and go
   * back if it is refused.
   * @param {{ record: RecordData, from: string, fromLane?: string }[]} cards
   * @param {BoardColumn | null} to the column; null keeps each card's columns (a move to another lane only)
   * @param {BoardColumn} [toLane] the lane dropped in, when it may change
   */
  async move(cards, to, toLane) {
    const page = this.page;
    const field = this.field();
    const laneField = this.laneField();
    if (!field || !this.canMove() || !cards.length) return;
    const lane = laneField && toLane && this.canMoveLane() ? { field: laneField, to: toLane } : undefined;
    const ops = moveOps(field, cards.map((c) => ({ ...c, record: this.withPending(c.record) })), to, lane);
    if (!ops.length) return;
    if (ops.length > MAX_MOVE) {
      showMessage(t("board.tooManyToMove", { max: MAX_MOVE.toLocaleString(locale()) }));
      return;
    }
    const fieldOf = (/** @type {string} */ key) => (key === field.key ? field : /** @type {Field} */ (lane?.field));
    // A status that asks for the time spent (ADR-0059) asks per card.
    const settings = await loadUiSettings().catch(() => /** @type {Record<string, unknown>} */ ({}));
    const model = /** @type {import("../../lib/time-log.js").TasksModel | null} */ (settings[TASKS_MODEL] ?? null);
    const asks = (/** @type {typeof ops[number]} */ op) => Object.keys(op.fields).find((k) => !isMultiField(fieldOf(k)) && asksForTime(model, op, k, op.fields[k]));
    const asking = ops.map(asks).find((k) => k !== undefined);
    if (asking !== undefined && ops.length > 1) {
      showMessage(t("board.oneAtATime", { column: asking === field.key ? (to?.label ?? "") : (toLane?.label ?? "") }));
      return;
    }
    // A card already being saved waits for its answer: a second write would be made against an old version.
    if (ops.some((op) => this.pending.has(op.id))) return;
    const first = /** @type {typeof ops[number]} */ (ops[0]);
    const keys = Object.keys(first.fields);
    const lone = ops.length === 1 && (asking !== undefined || (keys.length === 1 && !isMultiField(fieldOf(/** @type {string} */ (keys[0]))))) ? cards.find((c) => c.record.id === first.id) : undefined;
    for (const op of ops) this.pending.set(op.id, op.fields);
    this.draw();
    try {
      if (lone) {
        // Field by field, the one that asks for time last; each save reads the version the one before left.
        let record = lone.record;
        for (const key of keys.sort((a, b) => Number(a === asking) - Number(b === asking))) {
          if (!(await page.save(record, fieldOf(key), first.fields[key]))) break;
          record = page.view?.records.get(record.id) ?? record;
        }
        return;
      }
      const laneMoved = lane && ops.some((op) => lane.field.key in op.fields);
      const where = laneMoved && to ? `${lane.to.label} · ${to.label}` : laneMoved ? lane.to.label : (to?.label ?? "");
      const saved = await saveBatch(ops, t("board.moved", { count: ops.length, column: where }));
      for (const r of saved ?? []) page.view?.put(r);
    } finally {
      for (const op of ops) this.pending.delete(op.id);
      this.draw();
    }
  }

  /**
   * "Move to…": the other columns of the card's lane, the other lanes when the lane field may be edited, and for a
   * link field any record of its types ("Other…"), so a task can go to a person who has no column yet. It is how a
   * phone (a long press, or the button) or the keyboard moves cards.
   * @param {HTMLElement} anchor
   * @param {HTMLElement} card
   */
  openMoveMenu(anchor, card) {
    const field = this.field();
    if (!field || !this.canMove()) return;
    const id = Number(card.dataset.id);
    const from = card.dataset.from ?? "";
    const fromLane = card.dataset.lane ?? "";
    const cards = this.movingCards(id, from, fromLane);
    const link = field.type === "entity" || field.type === "multi_entity";
    const laneField = this.laneField();
    // The records are taken again when chosen: a delta meanwhile may have brought a newer version.
    const again = () => this.movingCards(id, from, fromLane);
    void openMenu({
      anchor,
      items: [
        { heading: cards.length > 1 ? t("board.moveCount", { count: cards.length }) : t("board.moveTo") },
        ...[...this.cols.values()]
          .filter((c) => c.column.key !== from)
          .map((c) => ({ label: c.column.label, ...(c.column.color ? { color: c.column.color } : {}), onSelect: () => void this.move(again(), c.column) })),
        ...(link
          ? [
              { separator: true },
              {
                label: t("board.moveOther"),
                onSelect: () =>
                  openLinkPicker(anchor, { ...elementField(field), required: true }, null, this.page.fieldCtx, (ref) => {
                    if (!ref) return;
                    const label = fieldText(this.page.schema, elementField(field), ref);
                    void this.move(again(), { key: groupKey(ref), label, value: ref });
                  }),
              },
            ]
          : []),
        ...(laneField && this.canMoveLane()
          ? [
              { separator: true },
              { heading: t("board.moveToLane", { field: laneField.label }) },
              ...this.allLanes
                .filter((l) => l.key !== fromLane)
                .map((l) => ({ label: l.label, ...(l.color ? { color: l.color } : {}), onSelect: () => void this.move(again(), null, l) })),
            ]
          : []),
      ],
    });
  }

  // --- Long press (touch) -----------------------------------------------------------------------

  /** @param {PointerEvent} e */
  startPress(e) {
    const target = /** @type {Element} */ (e.target);
    if (target.closest("input, select, textarea, [data-move]")) return;
    const card = /** @type {HTMLElement | null} */ (target.closest(".ct-board__card"));
    if (!card) return;
    this.endPress();
    const press = { pointer: e.pointerId, x: e.clientX, y: e.clientY, card, fired: false, timer: setTimeout(() => this.firePress(), LONG_PRESS_MS) };
    this.press = press;
    window.addEventListener("pointermove", this.onPressMove);
    window.addEventListener("pointerup", this.onPressEnd);
    window.addEventListener("pointercancel", this.onPressCancel);
  }

  firePress() {
    const p = this.press;
    if (!p) return;
    p.fired = true;
    // A redraw since the touch (a delta) replaced the card's element: the one on screen now anchors the menu.
    const now = /** @type {HTMLElement | null} */ (this.board.querySelector(`.ct-board__card[data-id="${p.card.dataset.id}"][data-from="${CSS.escape(p.card.dataset.from ?? "")}"][data-lane="${CSS.escape(p.card.dataset.lane ?? "")}"]`));
    const card = now ?? p.card;
    if (!card.isConnected) return;
    navigator.vibrate?.(10);
    this.openMoveMenu(/** @type {HTMLElement} */ (card.querySelector("[data-move]") ?? card), card);
  }

  onPressMove = (/** @type {PointerEvent} */ e) => {
    const p = this.press;
    if (!p || e.pointerId !== p.pointer || p.fired) return;
    // A touch that moves is a scroll, not a press.
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_SLOP) this.endPress();
  };

  onPressEnd = (/** @type {PointerEvent} */ e) => {
    const p = this.press;
    if (!p || e.pointerId !== p.pointer) return;
    // The tap that ends a long press neither selects nor follows a link: the menu is open.
    if (p.fired) {
      window.addEventListener("click", stop, true);
      setTimeout(() => window.removeEventListener("click", stop, true), 400);
    }
    this.endPress();
  };

  onPressCancel = () => this.endPress();

  endPress() {
    const p = this.press;
    if (!p) return;
    clearTimeout(p.timer);
    window.removeEventListener("pointermove", this.onPressMove);
    window.removeEventListener("pointerup", this.onPressEnd);
    window.removeEventListener("pointercancel", this.onPressCancel);
    this.press = null;
  }

  // --- Dragging --------------------------------------------------------------------------------

  /** @param {PointerEvent} e */
  onPointerDown(e) {
    if (e.button !== 0 || !this.canMove()) return;
    // Touch scrolls the board; a long press opens "Move to…".
    if (e.pointerType === "touch") return this.startPress(e);
    const target = /** @type {Element} */ (e.target);
    // A press on a link, the picture or a chip still drags the card once it moves; a click without moving does what it did.
    if (target.closest("input, select, textarea, [data-move]")) return;
    const card = /** @type {HTMLElement | null} */ (target.closest(".ct-board__card"));
    if (!card) return;
    this.drag = { id: Number(card.dataset.id), from: card.dataset.from ?? "", lane: card.dataset.lane ?? "", x: e.clientX, y: e.clientY, cx: e.clientX, cy: e.clientY, card, pointer: e.pointerId, started: false, ghost: null, target: null, frame: 0 };
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerCancel);
    window.addEventListener("keydown", this.onDragKey, true);
  }

  onPointerMove = (/** @type {PointerEvent} */ e) => {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointer) return;
    d.cx = e.clientX;
    d.cy = e.clientY;
    if (!d.started) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_START) return;
      this.startDrag(d);
    }
    e.preventDefault();
    this.dragFrame();
  };

  /** @param {Drag} d */
  startDrag(d) {
    d.started = true;
    // A redraw since the press (a delta) replaced the card's element: the one on screen now is measured.
    const now = /** @type {HTMLElement | null} */ (this.board.querySelector(`.ct-board__card[data-id="${d.id}"][data-from="${CSS.escape(d.from)}"][data-lane="${CSS.escape(d.lane)}"]`));
    if (now) d.card = now;
    const rect = d.card.getBoundingClientRect();
    const ghost = /** @type {HTMLElement} */ (d.card.cloneNode(true));
    ghost.classList.add("ct-board__ghost");
    ghost.removeAttribute("tabindex");
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.setProperty("--ct-drag-dx", `${d.x - rect.left}px`);
    ghost.style.setProperty("--ct-drag-dy", `${d.y - rect.top}px`);
    const count = this.movingCards(d.id, d.from, d.lane).length;
    if (count > 1) ghost.append(h("span", { class: "ct-board__ghost-count ct-num" }, String(count)));
    document.body.append(ghost);
    d.ghost = ghost;
    this.board.classList.add("ct-board--dragging");
  }

  /** Places the ghost, marks the cell under the pointer, and scrolls near the edges while the pointer rests there. */
  dragFrame() {
    const d = this.drag;
    if (!d?.ghost) return;
    d.ghost.style.transform = `translate(calc(${d.cx}px - var(--ct-drag-dx)), calc(${d.cy}px - var(--ct-drag-dy)))`;
    const under = document.elementFromPoint(d.cx, d.cy);
    const dropEl = /** @type {HTMLElement | null} */ (under?.closest(".ct-board__drop") ?? null);
    const inBoard = dropEl && this.board.contains(dropEl) ? dropEl : null;
    const col = inBoard?.dataset.col ?? null;
    const lane = inBoard?.dataset.lane ?? null;
    // Another lane takes the card only when the lane field may be edited.
    const key = col !== null && lane !== null && (lane === d.lane || this.canMoveLane()) ? cellKey(lane, col) : null;
    if (key !== d.target) {
      this.board.querySelector(".ct-board__drop--target")?.classList.remove("ct-board__drop--target");
      if (key !== null && key !== cellKey(d.lane, d.from)) inBoard?.classList.add("ct-board__drop--target");
      d.target = key;
    }
    // Scrolls the board sideways (and down, with lanes) and the cell under the pointer up or down.
    const b = this.board.getBoundingClientRect();
    let dx = 0;
    if (d.cx < b.left + EDGE) dx = -12;
    else if (d.cx > b.right - EDGE) dx = 12;
    let dy = 0;
    let by = 0;
    const cards = /** @type {HTMLElement | null} */ (inBoard?.querySelector(".ct-board__cards") ?? (inBoard?.classList.contains("ct-board__cards") ? inBoard : null));
    if (cards && cards.scrollHeight > cards.clientHeight) {
      const c = cards.getBoundingClientRect();
      if (d.cy < c.top + EDGE && cards.scrollTop > 0) dy = -12;
      else if (d.cy > c.bottom - EDGE && cards.scrollTop + cards.clientHeight < cards.scrollHeight) dy = 12;
    }
    if (!dy && this.board.scrollHeight > this.board.clientHeight) {
      if (d.cy < b.top + EDGE) by = -12;
      else if (d.cy > b.bottom - EDGE) by = 12;
    }
    if (dx) this.board.scrollLeft += dx;
    if (by) this.board.scrollTop += by;
    if (dy && cards) cards.scrollTop += dy;
    cancelAnimationFrame(d.frame);
    if (dx || dy || by) d.frame = requestAnimationFrame(() => this.dragFrame());
  }

  onPointerUp = (/** @type {PointerEvent} */ e) => {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointer) return;
    const target = d.started ? d.target : null;
    this.endDrag();
    if (!d.started) return;
    // The click that follows the drop is not a selection.
    window.addEventListener("click", stop, true);
    setTimeout(() => window.removeEventListener("click", stop, true), 0);
    if (target === null || target === cellKey(d.lane, d.from)) return;
    const [lane = "", col = ""] = target.split("\u0000");
    const to = this.cols.get(col)?.column;
    const toLane = lane !== d.lane ? this.lanes.get(lane)?.column : undefined;
    if (to) void this.move(this.movingCards(d.id, d.from, d.lane), to, toLane);
  };

  onPointerCancel = () => this.endDrag();

  onDragKey = (/** @type {KeyboardEvent} */ e) => {
    if (e.key !== "Escape" || !this.drag) return;
    e.preventDefault();
    e.stopPropagation();
    this.endDrag();
  };

  endDrag() {
    const d = this.drag;
    this.drag = null;
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerCancel);
    window.removeEventListener("keydown", this.onDragKey, true);
    if (!d) return;
    cancelAnimationFrame(d.frame);
    d.ghost?.remove();
    this.board.classList.remove("ct-board--dragging");
    this.board.querySelector(".ct-board__drop--target")?.classList.remove("ct-board__drop--target");
  }

  dispose() {
    this.disposed = true;
    this.endDrag();
    this.endPress();
    this.press = null;
    this.laneWatch?.disconnect();
    this.laneWatch = null;
    this.loadWatch?.stop();
    this.loadWatch = null;
    this.load.ticket++;
    for (const w of this.weekWatches) w.stop();
    this.weekWatches = [];
    this.week.ticket++;
  }
}

/** Swallows the click that ends a drag: no selection, no link followed. @param {Event} e */
function stop(e) {
  e.preventDefault();
  e.stopPropagation();
}
