// The board view of an entity page (ADR-0073): the page's live view in columns by one field. Cards are windowed per
// column; dragging cards to another column, or "Move to…" on a card, writes the field as one batch with one undo.

import { t } from "../../i18n/index.js";
import { errorMessageKey } from "../../lib/api.js";
import { BOARD_LIMIT, BOARD_PAGE, boardColumns, boardFields, defaultBoardField, isMultiField, moveOps, placeCards, valueKeys } from "../../lib/board.js";
import { h, render } from "../../lib/dom.js";
import { saveBatch } from "../../lib/save.js";
import { asksForTime } from "../../lib/time-log.js";
import { loadUiSettings } from "../../lib/ui-settings.js";
import { choicesOf } from "../../lib/schema.js";
import { groupKey } from "../../lib/summaries.js";
import { THUMBNAIL_KEY } from "../../lib/thumbnails.js";
import { iconButton } from "../../ui/controls.js";
import { fieldText, fieldView, isEditable, openLinkPicker } from "../../ui/fields.js";
import { icon } from "../../ui/icons.js";
import { openMenu } from "../../ui/popover.js";
import { showMessage } from "../../ui/toast.js";
import { Windowed } from "./windowed.js";

/**
 * @typedef {import("../ct-grid.js").CtGrid} Page
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/board.js").BoardColumn} BoardColumn
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 * @typedef {{ column: BoardColumn, ids: number[], el: HTMLElement, head: HTMLElement, win: Windowed }} Col
 * @typedef {{ id: number, from: string, x: number, y: number, card: HTMLElement, pointer: number, started: boolean,
 *   ghost: HTMLElement | null, target: string | null, cx: number, cy: number, frame: number }} Drag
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

/** A list field's element type, to name one value of it. @param {Field} field @returns {Field} */
const elementField = (field) => (field.type === "multi_entity" ? { ...field, type: "entity" } : field.type === "multi_enum" ? { ...field, type: "enum" } : field);

export class BoardView {
  head = h("div", { class: "ct-cards__chooser ct-board__head" });
  notice = h("div", { class: "ct-board__notice ct-muted", role: "status" });
  /** @type {string | null} why reading the board's records failed, until Retry */
  loadError = null;
  board = h("div", { class: "ct-board" });
  /** @type {Map<string, Col>} */
  cols = new Map();
  /** The column keys drawn, in order, to tell when the columns must be laid out again. */
  drawnKeys = "";
  /** @type {Map<number, unknown>} values being saved, by record: the card is drawn where it goes until the save ends */
  pending = new Map();
  /** @type {Drag | null} */
  drag = null;

  /** @param {Page} page */
  constructor(page) {
    this.page = page;
    this.el = h("div", { class: "ct-cards__box ct-board__box" }, this.head, this.notice, this.board);
    this.board.addEventListener("click", (e) => this.onClick(e));
    this.board.addEventListener("keydown", (e) => this.onKey(e));
    this.board.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    // The browser's own drag of a link or picture would take over the card's drag.
    this.board.addEventListener("dragstart", (e) => {
      if (this.canMove()) e.preventDefault();
    });
  }

  // --- Config ----------------------------------------------------------------------------------

  /** @returns {Field | undefined} the field of the columns */
  field() {
    const page = this.page;
    const key = page.config?.board.field ?? (page.type ? defaultBoardField(page.columnFields()) : null);
    return key ? page.fieldOf(key) : undefined;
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

  drawHead() {
    const page = this.page;
    const type = page.type;
    const config = page.config;
    if (!type || !config) return;
    const field = this.field();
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
    const cardOptions = type.fields.filter((f) => !f.builtin && f.key !== type.displayField && !["longtext", "file", "image"].includes(f.type));
    render(
      this.head,
      h("span", { class: "ct-cards__chooser-label" }, t("board.columnsBy")),
      options.length ? select : h("span", { class: "ct-muted" }, t("board.noFields")),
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
    config.board = { field: key, lanes: config.board.lanes === key ? null : config.board.lanes, collapsed: [] };
    this.page.saveConfig();
    this.drawHead();
    this.draw(true);
  }

  /** @param {string} key */
  toggleCollapsed(key) {
    const config = this.page.config;
    if (!config) return;
    const collapsed = new Set(config.board.collapsed);
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    config.board = { ...config.board, field: this.field()?.key ?? null, collapsed: [...collapsed] };
    this.page.saveConfig();
    this.draw(true);
  }

  // --- Drawing ---------------------------------------------------------------------------------

  /**
   * The record's value as the board places it: a value being saved counts as saved.
   * @param {RecordData} record
   * @param {Field} field
   */
  valueOf(record, field) {
    return this.pending.has(record.id) ? this.pending.get(record.id) : record.fields[field.key];
  }

  /** @param {boolean} [relayout] lay the columns out again even when their keys did not change */
  draw(relayout = false) {
    const page = this.page;
    const view = page.view;
    const field = this.field();
    if (relayout) this.drawnKeys = "";
    if (!view || !page.type) return;
    const say = (/** @type {string} */ text, /** @type {Node | null} */ action = null) => {
      render(this.notice, text, action);
      this.notice.hidden = !text;
      this.notice.classList.toggle("ct-board__notice--error", action !== null);
    };
    const clear = () => {
      this.cols.clear();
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
      say(t("board.tooMany", { max: BOARD_LIMIT.toLocaleString() }));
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
      say(t("board.loadingCount", { done: (view.ids.length - missing).toLocaleString(), total: view.ids.length.toLocaleString() }));
      // Columns already drawn stay until every record is read, so a refresh does not blink.
      return;
    }
    this.loadError = null;
    say("");
    const records = view.ids.map((id) => /** @type {RecordData} */ (view.records.get(id)));
    const one = elementField(field);
    const columns = boardColumns(field, records.map((r) => (this.pending.has(r.id) ? { ...r, fields: { ...r.fields, [field.key]: this.pending.get(r.id) } } : r)), {
      choices: choicesOf(page.schema, field),
      label: (v) => fieldText(page.schema, one, v),
      noValue: t(field.type === "entity" || field.type === "multi_entity" ? "board.unassigned" : "filter.noValue"),
    });
    const placed = placeCards(view.ids, (id) => valueKeys(field, this.valueOf(/** @type {RecordData} */ (view.records.get(id)), field)));
    const keys = JSON.stringify(columns.map((c) => c.key));
    const collapsed = new Set(page.config?.board.collapsed ?? []);
    const next = new Map();
    for (const column of columns) {
      const col = this.cols.get(column.key) ?? this.makeColumn(column);
      col.column = column;
      col.ids = placed.get(column.key) ?? [];
      next.set(column.key, col);
      this.drawColumnHead(col, field, collapsed.has(column.key));
    }
    this.cols = next;
    // Nodes are put in place only when the columns change, so each column keeps its scroll position.
    if (keys !== this.drawnKeys) {
      this.drawnKeys = keys;
      render(
        this.board,
        [...next.values()].map((c) => c.el),
      );
    }
    for (const col of next.values()) if (!col.el.classList.contains("ct-board__col--collapsed")) col.win.draw();
  }

  /** @param {BoardColumn} column @returns {Col} */
  makeColumn(column) {
    /** @type {Col} */
    const col = /** @type {any} */ ({ column, ids: [] });
    col.win = new Windowed({
      count: () => col.ids.length,
      height: () => this.cardHeight() + GAP,
      draw: (first, last) => this.drawCards(col, first, last),
      empty: () => h("p", { class: "ct-board__empty ct-muted" }, t("board.emptyColumn")),
    });
    col.win.scroller.classList.add("ct-board__cards");
    col.head = h("div", { class: "ct-board__col-head" });
    col.el = h("section", { class: "ct-board__col", "data-col": column.key }, col.head, col.win.scroller);
    return col;
  }

  /** @param {Col} col @param {Field} field @param {boolean} collapsed */
  drawColumnHead(col, field, collapsed) {
    const { column } = col;
    col.el.classList.toggle("ct-board__col--collapsed", collapsed);
    col.el.setAttribute("aria-label", `${column.label}: ${col.ids.length}`);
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
          onclick: () => this.toggleCollapsed(column.key),
        },
        icon(collapsed ? "chevron-right" : "chevron-down", { size: 12 }),
      ),
      dot,
      h("span", { class: `ct-board__col-title${column.key === "" ? " ct-muted" : ""}`, title: `${field.label}: ${column.label}` }, column.label),
      h("span", { class: "ct-board__count ct-num" }, col.ids.length.toLocaleString()),
    );
  }

  /** @param {Col} col @param {number} first @param {number} last */
  drawCards(col, first, last) {
    const page = this.page;
    const view = page.view;
    const fields = this.cardFields();
    const title = page.type?.displayField ? page.fieldOf(page.type.displayField) : undefined;
    const thumbs = Boolean(page.type?.thumbnailSources?.length);
    const movable = this.canMove();
    const out = [];
    for (let i = first; i < last; i++) {
      const id = /** @type {number} */ (col.ids[i]);
      const record = view?.records.get(id);
      if (!record) continue;
      out.push(
        h(
          "article",
          {
            class: `ct-card-item ct-board__card${page.selected.has(id) ? " ct-card-item--selected" : ""}${this.pending.has(id) ? " ct-board__card--saving" : ""}${movable ? " ct-board__card--movable" : ""}`,
            "data-id": id,
            "data-from": col.column.key,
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
          fields.map((f) => h("div", { class: "ct-card-item__line", title: f.label }, fieldView(f, record, page.fieldCtx))),
        ),
      );
    }
    return out;
  }

  // --- Selecting and moving --------------------------------------------------------------------

  /** The cards in screen order, column by column (collapsed columns left out), for Shift ranges. @returns {number[]} */
  order() {
    const collapsed = new Set(this.page.config?.board.collapsed ?? []);
    return [...new Set([...this.cols.values()].flatMap((c) => (collapsed.has(c.column.key) ? [] : c.ids)))];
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
   * column the drag started in when it is there, else from its only column; one in several other columns stays.
   * @param {number} id
   * @param {string} from
   * @returns {{ record: RecordData, from: string }[]}
   */
  movingCards(id, from) {
    const page = this.page;
    const field = this.field();
    const view = page.view;
    if (!field || !view) return [];
    const ids = page.selected.has(id) && page.selected.size > 1 ? [...page.selected] : [id];
    /** @type {{ record: RecordData, from: string }[]} */
    const out = [];
    for (const x of ids) {
      const record = view.records.get(x);
      if (!record) continue;
      const keys = valueKeys(field, this.valueOf(record, field));
      const source = x === id || keys.includes(from) ? from : keys.length === 1 ? keys[0] : undefined;
      if (source !== undefined) out.push({ record, from: source });
    }
    return out;
  }

  /**
   * Moves cards to a column: one batch, one undo (ADR-0073). A lone card on a single-value field is saved as a field
   * edit, so a status that asks for logged time still asks (ADR-0059). The cards are drawn in the target column while
   * the save runs, and go back if it is refused.
   * @param {{ record: RecordData, from: string }[]} cards
   * @param {BoardColumn} to
   */
  async move(cards, to) {
    const page = this.page;
    const field = this.field();
    if (!field || !this.canMove() || !cards.length) return;
    const ops = moveOps(field, cards.map((c) => ({ record: { ...c.record, fields: { ...c.record.fields, [field.key]: this.valueOf(c.record, field) } }, from: c.from })), to);
    if (!ops.length) return;
    if (ops.length > MAX_MOVE) {
      showMessage(t("board.tooManyToMove", { max: MAX_MOVE.toLocaleString() }));
      return;
    }
    // A status that asks for the time spent (ADR-0059) asks per card: several cards go there one at a time.
    if (ops.length > 1 && !isMultiField(field)) {
      const settings = await loadUiSettings().catch(() => /** @type {Record<string, unknown>} */ ({}));
      const model = /** @type {import("../../lib/time-log.js").TasksModel | null} */ (settings['tasks.model'] ?? null);
      if (ops.some((op) => asksForTime(model, op, field.key, op.fields[field.key]))) {
        showMessage(t("board.oneAtATime", { column: to.label }));
        return;
      }
    }
    // A card already being saved waits for its answer: a second write would be made against an old version.
    if (ops.some((op) => this.pending.has(op.id))) return;
    const lone = cards.find((c) => c.record.id === ops[0]?.id);
    for (const op of ops) this.pending.set(op.id, op.fields[field.key]);
    this.draw();
    try {
      if (ops.length === 1 && !isMultiField(field) && lone) {
        await page.save(lone.record, field, to.value ?? null);
        return;
      }
      const saved = await saveBatch(ops, t("board.moved", { count: ops.length, column: to.label }));
      for (const r of saved ?? []) page.view?.put(r);
    } finally {
      for (const op of ops) this.pending.delete(op.id);
      this.draw();
    }
  }

  /**
   * "Move to…": the other columns, and for a link field any record of its types ("Other…"), so a task can go to a
   * person who has no column yet. It is how a phone or the keyboard moves cards.
   * @param {HTMLElement} anchor
   * @param {HTMLElement} card
   */
  openMoveMenu(anchor, card) {
    const field = this.field();
    if (!field || !this.canMove()) return;
    const id = Number(card.dataset.id);
    const from = card.dataset.from ?? "";
    const cards = this.movingCards(id, from);
    const link = field.type === "entity" || field.type === "multi_entity";
    void openMenu({
      anchor,
      items: [
        { heading: cards.length > 1 ? t("board.moveCount", { count: cards.length }) : t("board.moveTo") },
        ...[...this.cols.values()]
          .filter((c) => c.column.key !== from)
          // The records are taken again when chosen: a delta meanwhile may have brought a newer version.
          .map((c) => ({ label: c.column.label, ...(c.column.color ? { color: c.column.color } : {}), onSelect: () => void this.move(this.movingCards(id, from), c.column) })),
        ...(link
          ? [
              { separator: true },
              {
                label: t("board.moveOther"),
                onSelect: () =>
                  openLinkPicker(anchor, { ...elementField(field), required: true }, null, this.page.fieldCtx, (ref) => {
                    if (!ref) return;
                    const label = fieldText(this.page.schema, elementField(field), ref);
                    void this.move(this.movingCards(id, from), { key: groupKey(ref), label, value: ref });
                  }),
              },
            ]
          : []),
      ],
    });
  }

  // --- Dragging --------------------------------------------------------------------------------

  /** @param {PointerEvent} e */
  onPointerDown(e) {
    // Touch scrolls the board; a phone moves cards with "Move to…".
    if (e.button !== 0 || e.pointerType === "touch" || !this.canMove()) return;
    const target = /** @type {Element} */ (e.target);
    // A press on a link, the picture or a chip still drags the card once it moves; a click without moving does what it did.
    if (target.closest("input, select, textarea, [data-move]")) return;
    const card = /** @type {HTMLElement | null} */ (target.closest(".ct-board__card"));
    if (!card) return;
    this.drag = { id: Number(card.dataset.id), from: card.dataset.from ?? "", x: e.clientX, y: e.clientY, cx: e.clientX, cy: e.clientY, card, pointer: e.pointerId, started: false, ghost: null, target: null, frame: 0 };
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
    const now = /** @type {HTMLElement | null} */ (this.board.querySelector(`.ct-board__card[data-id="${d.id}"][data-from="${CSS.escape(d.from)}"]`));
    if (now) d.card = now;
    const rect = d.card.getBoundingClientRect();
    const ghost = /** @type {HTMLElement} */ (d.card.cloneNode(true));
    ghost.classList.add("ct-board__ghost");
    ghost.removeAttribute("tabindex");
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.setProperty("--ct-drag-dx", `${d.x - rect.left}px`);
    ghost.style.setProperty("--ct-drag-dy", `${d.y - rect.top}px`);
    const count = this.movingCards(d.id, d.from).length;
    if (count > 1) ghost.append(h("span", { class: "ct-board__ghost-count ct-num" }, String(count)));
    document.body.append(ghost);
    d.ghost = ghost;
    this.board.classList.add("ct-board--dragging");
  }

  /** Places the ghost, marks the column under the pointer, and scrolls near the edges while the pointer rests there. */
  dragFrame() {
    const d = this.drag;
    if (!d?.ghost) return;
    d.ghost.style.transform = `translate(calc(${d.cx}px - var(--ct-drag-dx)), calc(${d.cy}px - var(--ct-drag-dy)))`;
    const under = document.elementFromPoint(d.cx, d.cy);
    const colEl = /** @type {HTMLElement | null} */ (under?.closest(".ct-board__col") ?? null);
    const key = colEl && this.board.contains(colEl) ? (colEl.dataset.col ?? null) : null;
    if (key !== d.target) {
      this.board.querySelector(".ct-board__col--target")?.classList.remove("ct-board__col--target");
      if (key !== null && key !== d.from) colEl?.classList.add("ct-board__col--target");
      d.target = key;
    }
    // Scrolls the board sideways and the column under the pointer up or down.
    const b = this.board.getBoundingClientRect();
    let dx = 0;
    if (d.cx < b.left + EDGE) dx = -12;
    else if (d.cx > b.right - EDGE) dx = 12;
    let dy = 0;
    const cards = /** @type {HTMLElement | null} */ (colEl?.querySelector(".ct-board__cards") ?? null);
    if (cards) {
      const c = cards.getBoundingClientRect();
      if (d.cy < c.top + EDGE) dy = -12;
      else if (d.cy > c.bottom - EDGE) dy = 12;
    }
    if (dx) this.board.scrollLeft += dx;
    if (dy && cards) cards.scrollTop += dy;
    cancelAnimationFrame(d.frame);
    if (dx || dy) d.frame = requestAnimationFrame(() => this.dragFrame());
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
    if (target === null || target === d.from) return;
    const to = this.cols.get(target)?.column;
    if (to) void this.move(this.movingCards(d.id, d.from), to);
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
    this.board.querySelector(".ct-board__col--target")?.classList.remove("ct-board__col--target");
  }

  dispose() {
    this.endDrag();
  }
}

/** Swallows the click that ends a drag: no selection, no link followed. @param {Event} e */
function stop(e) {
  e.preventDefault();
  e.stopPropagation();
}
