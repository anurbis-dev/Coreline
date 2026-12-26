// The table of an entity page: windowed rows, a sticky header, pinned columns, resizing and reordering by dragging the
// header, row selection (click, Ctrl, Shift, dragging along the row numbers, Ctrl+drag marquee), nested group rows.

import { t } from "../../i18n/index.js";
import { h, render } from "../../lib/dom.js";
import { NO_MARKS } from "../../lib/highlights.js";
import { takesDrop } from "../../lib/file-drop.js";
import { marqueeSelection } from "../../lib/selection.js";
import { DENSITY_ROWS, MIN_COLUMN_WIDTH, INDEX_WIDTH, moveColumn, pinnedOffsets, thumbnailWidth, visibleColumns } from "../../lib/page-config.js";
import { THUMBNAIL_KEY } from "../../lib/thumbnails.js";
import { editField, fieldText, fieldView, formulaMarker, isEditable } from "../../ui/fields.js";
import { icon } from "../../ui/icons.js";
import { contextMenuTaken, justLongPressed, openedByKey, watchLongPress } from "../../ui/long-press.js";
import { openMenu } from "../../ui/popover.js";
import { openRowMenu } from "./row-menu.js";
import { progress } from "./thumbnail.js";
import { TableCells } from "./table-cells.js";
import { Windowed } from "./windowed.js";

/**
 * @typedef {import("../ct-grid.js").CtGrid} Page
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 * @typedef {import("../../lib/page-config.js").ColumnConfig} ColumnConfig
 */

const NUMERIC = new Set(["number", "percent", "currency", "duration", "timecode"]);
const NOT_SORTABLE = new Set(["multi_entity", "tags", "multi_enum", "file", "image", "date_ranges", "link_terms", "thumbnail", "step_tasks", "rollup"]);
const LONG_PRESS = 500;

export class TableView {
  head = h("div", { class: "ct-table__head", role: "row" });
  /** The summary row (plan F3), under the rows and sticky at the bottom. */
  foot = h("div", { class: "ct-table__foot", role: "row", hidden: true });
  /** @type {ColumnConfig[]} */
  drawn = [];
  /** @type {Map<string, number>} */
  offsets = new Map();
  dragging = false;

  /** @param {Page} page */
  constructor(page) {
    this.page = page;
    this.win = new Windowed({
      count: () => page.rowCount(),
      height: () => this.rowHeight(),
      draw: (first, last) => this.drawRows(first, last),
      empty: () => (page.view?.ready ? h("p", { class: "ct-table__empty ct-muted" }, t("grid.empty")) : null),
      drawn: (first, last) => {
        page.rowsDrawn(first, last);
        this.el.setAttribute("aria-rowcount", String(page.rowCount() + 1));
        this.cells.paint();
      },
      paused: () => page.editing,
    });
    this.win.headHeight = () => this.head.offsetHeight;
    this.win.scroller.classList.add("ct-table");
    this.win.scroller.setAttribute("role", "grid");
    this.win.scroller.setAttribute("aria-multiselectable", "true");
    this.win.scroller.setAttribute("aria-label", t("cells.gridLabel"));
    this.win.scroller.setAttribute("data-pan", "");
    // Focusable, so the ContextMenu key and Shift+F10 reach the row menu of the active row.
    this.win.scroller.tabIndex = 0;
    this.win.scroller.prepend(this.head);
    this.win.scroller.append(this.foot);
    this.el = this.win.scroller;
    // The active cell and range, keys, clipboard and fill (ADR-0083).
    this.cells = new TableCells(this);
    const rows = this.win.rows;
    rows.addEventListener("click", (e) => this.onClick(e));
    rows.addEventListener("dblclick", (e) => this.onDoubleClick(e));
    rows.addEventListener("pointerdown", (e) => this.onRowsPointerDown(e));
    rows.addEventListener("contextmenu", (e) => this.onContextMenu(e));
    // The browser's own menu for the Menu key that already opened the row menu (Windows sends it at keyup, to the
    // focused table): swallowed. Elsewhere outside the rows the browser's menu stays.
    this.el.addEventListener("contextmenu", (e) => {
      if (!(/** @type {Element} */ (e.target).closest(".ct-table__row[data-id], [role=columnheader]")) && contextMenuTaken()) e.preventDefault();
    });
  }

  /** The row height of the page's density (plan A2). */
  rowHeight() {
    return DENSITY_ROWS[this.page.config?.density ?? "compact"];
  }

  /** Whether rows have room for a second line under the title. */
  twoLines() {
    return (this.page.config?.density ?? "compact") !== "compact";
  }

  /**
   * Sets the column template. The last column takes the free width, so a wide window is not left with an empty
   * strip after the columns; it never gets narrower than its own width.
   */
  layoutColumns(fill = true) {
    const widths = this.drawn.map((c) => c.width);
    const cols = [INDEX_WIDTH, ...widths].map((w) => `${w}px`);
    if (fill && cols.length > 1) cols[cols.length - 1] = `minmax(${widths[widths.length - 1]}px, 1fr)`;
    this.el.style.setProperty("--ct-table-columns", cols.join(" "));
    this.el.style.setProperty("--ct-table-width", `${widths.reduce((a, b) => a + b, INDEX_WIDTH)}px`);
  }

  /** Redraws the header and the column layout. */
  drawHead() {
    const { page } = this;
    const config = page.config;
    if (!config) return;
    this.drawn = visibleColumns(config);
    // The thumbnail column follows the density, not a width set by hand.
    for (const c of this.drawn) if (c.key === THUMBNAIL_KEY) c.width = thumbnailWidth(config.density);
    this.offsets = pinnedOffsets(this.drawn);
    this.layoutColumns();
    this.el.style.setProperty("--ct-table-row", `${this.rowHeight()}px`);
    this.el.dataset.density = config.density;
    this.drawFoot();
    this.el.setAttribute("aria-colcount", String(this.drawn.length + 1));
    const sort = page.state.sort;
    render(
      this.head,
      h("div", { class: "ct-table__cell ct-table__cell--head ct-table__cell--index ct-table__cell--pinned", role: "columnheader", "data-no-pan": "" }, "#"),
      this.drawn.map((col, i) => {
        const field = page.fieldOf(col.key);
        if (!field) return null;
        const left = this.offsets.get(col.key);
        const rule = sort.find((s) => s.field === col.key);
        const last = col.pinned && !this.drawn[i + 1]?.pinned;
        const cell = h(
          "div",
          {
            class: `ct-table__cell ct-table__cell--head${col.pinned ? " ct-table__cell--pinned" : ""}${last ? " ct-table__cell--pin-end" : ""}`,
            role: "columnheader",
            title: field.description || field.label,
            "aria-sort": rule ? (rule.dir === "asc" ? "ascending" : "descending") : null,
            "data-col": col.key,
            "data-no-pan": "",
            tabindex: "0",
            onkeydown: (e) => {
              const key = /** @type {KeyboardEvent} */ (e).key;
              if (key === "Enter" && !NOT_SORTABLE.has(field.type)) page.sortBy(col.key);
              if (key === "ContextMenu" || (key === "F10" && /** @type {KeyboardEvent} */ (e).shiftKey)) {
                e.preventDefault();
                e.stopPropagation();
                openedByKey();
                const r = cell.getBoundingClientRect();
                page.openColumnMenu(col.key, { x: r.left, y: r.bottom });
              }
            },
            oncontextmenu: (e) => {
              e.preventDefault();
              if (contextMenuTaken()) return;
              const m = /** @type {MouseEvent} */ (e);
              page.openColumnMenu(col.key, { x: m.clientX, y: m.clientY });
            },
          },
          h("span", { class: "ct-table__label" }, field.type === "thumbnail" ? h("span", { class: "ct-visually-hidden" }, field.label) : field.label),
          formulaMarker(field),
          rule ? icon("chevron-down", { class: rule.dir === "asc" ? "ct-table__sort ct-table__sort--asc" : "ct-table__sort", size: 12 }) : null,
          col.key === THUMBNAIL_KEY ? null : h("span", { class: "ct-table__resizer", "data-resize": col.key, "aria-hidden": "true" }),
        );
        if (left !== undefined) cell.style.left = `${left}px`;
        cell.addEventListener("pointerdown", (e) => this.onHeadPointerDown(e, col.key, field));
        return cell;
      }),
    );
  }

  /**
   * The summary row: per column its summary over every record the filter matches, the count under the row numbers;
   * a cell opens the column's summary menu. Hidden while no column has a summary.
   */
  drawFoot() {
    const { page } = this;
    const config = page.config;
    const summary = page.summary;
    const any = config && Object.keys(config.summaries).length > 0 && summary !== null;
    this.foot.hidden = !any;
    if (!any || !config || !summary) {
      render(this.foot);
      return;
    }
    render(
      this.foot,
      h("div", { class: "ct-table__cell ct-table__cell--index ct-table__cell--pinned ct-num", role: "rowheader", title: summary.error ?? t("summary.total", { count: summary.count }) }, summary.error ? t("summary.error") : String(summary.count)),
      this.drawn.map((col, i) => {
        const left = this.offsets.get(col.key);
        const last = col.pinned && !this.drawn[i + 1]?.pinned;
        const cell = h(
          "button",
          {
            type: "button",
            class: `ct-table__cell ct-table__foot-cell${col.pinned ? " ct-table__cell--pinned" : ""}${last ? " ct-table__cell--pin-end" : ""}`,
            role: "gridcell",
            title: t("summary.title"),
            "aria-haspopup": "menu",
            onclick: (e) => {
              const items = page.summaryItems(col.key);
              if (items.length) openMenu({ anchor: /** @type {Element} */ (e.currentTarget), items });
            },
          },
          col.key in config.summaries ? page.summaryNode(col.key, summary.values[col.key]) : "",
        );
        if (left !== undefined) cell.style.left = `${left}px`;
        return cell;
      }),
    );
  }

  /** @param {number} first @param {number} last */
  drawRows(first, last) {
    const rows = [];
    for (let i = first; i < last; i++) rows.push(this.drawRow(i));
    return rows;
  }

  /** @param {number} i */
  drawRow(i) {
    const { page } = this;
    const row = page.rowAt(i);
    if (row.kind === "group") return this.drawGroup(row);
    const record = page.view?.records.get(row.id);
    const selected = page.selected.has(row.id);
    const inspected = page.inspected === row.id;
    // The record whose query field value the right pane lists (ADR-0104): the row framed, the cell outlined.
    const drill = page.drillSource;
    const drillField = drill?.id === row.id ? drill.field : null;
    // Conditional formatting (ADR-0089): the first matching rule for the row and for each cell.
    const marks = record ? page.marksFor(record) : NO_MARKS;
    return h(
      "div",
      { class: `ct-table__row${selected ? " ct-table__row--selected" : ""}${inspected ? " ct-table__row--inspected" : ""}${drillField !== null ? " ct-table__row--drill" : ""}${marks.row?.bold ? " ct-hl-bold" : ""}`, "data-hl": marks.row?.color ?? null, role: "row", "aria-rowindex": i + 2, "aria-selected": String(selected), "aria-current": drillField !== null ? "true" : null, "data-id": row.id, "data-index": row.index, "data-i": i },
      h(
        "div",
        { class: "ct-table__cell ct-table__cell--index ct-table__cell--pinned ct-num", role: "rowheader", title: t("grid.selectRow"), "data-no-pan": "" },
        h("span", { class: "ct-table__index" }, selected ? "✓" : row.index + 1),
        // The row menu for keyboard and touch; on the active row it is in the tab order.
        h("button", { type: "button", class: "ct-row-more ct-table__more", tabindex: inspected ? "0" : "-1", title: t("rowMenu.label"), "aria-label": t("rowMenu.label"), "aria-haspopup": "menu", "data-row-menu": "" }, icon("more", { size: 14 })),
      ),
      this.drawn.map((col, c) => {
        const field = page.fieldOf(col.key);
        if (!field) return null;
        const left = this.offsets.get(col.key);
        const format = page.config?.formats[col.key];
        const mark = marks.cells.get(col.key);
        const last = col.pinned && !this.drawn[c + 1]?.pinned;
        const cell = h(
          "div",
          {
            class: `ct-table__cell${col.pinned ? " ct-table__cell--pinned" : ""}${last ? " ct-table__cell--pin-end" : ""}${NUMERIC.has(field.type) ? " ct-table__cell--number" : ""}${format?.wrap ? " ct-table__cell--wrap" : ""}${mark?.bold ? " ct-hl-bold" : ""}${drillField === col.key ? " ct-table__cell--drill" : ""}`,
            "data-hl": mark?.color ?? null,
            role: "gridcell",
            "aria-colindex": c + 2,
            "data-field": col.key,
            "data-c": c,
          },
          record ? this.drawValue(field, record) : h("span", { class: "ct-table__placeholder" }),
        );
        // A file or image column takes a dropped file for a reader who may write it (the server checks the record).
        if (record && col.key === field.key && takesDrop(field)) {
          const sent = page.thumbs.uploadingAt(record.id, field.key);
          if (sent !== undefined) cell.replaceChildren(progress(t("grid.uploadingPercent", { n: Math.round(sent * 100) }), sent));
          else {
            cell.classList.add("ct-table__cell--drop");
            cell.title = t("drop.cellHint", { field: field.label });
            page.thumbs.dropTarget(cell, record.id, field);
          }
        }
        if (left !== undefined) cell.style.left = `${left}px`;
        // A matching rule wins over the column's fixed colours, as in a spreadsheet.
        if (format?.bg && !mark) cell.style.backgroundColor = format.bg;
        if (format?.text && !mark) cell.style.color = format.text;
        return cell;
      }),
    );
  }

  /**
   * @param {Field} field
   * @param {RecordData} record
   * @returns {Node | string}
   */
  drawValue(field, record) {
    const { page } = this;
    if (field.key === THUMBNAIL_KEY) return page.thumbs.draw(record.id, page.view?.columns.get(record.id)?.[THUMBNAIL_KEY]);
    // A pipeline step column (plan B2): the row's tasks of that step.
    if (field.type === "step_tasks") return page.stepCell(record, field.key);
    // A field's rollup suggestion (plan B2).
    if (field.type === "rollup") return page.rollupCell(record, field.key);
    // A column through links (plan F2): the value fetched with the row; editable when the reader may edit the
    // field at the end of the path, and then saved on the linked record.
    if (field.key.includes(".")) {
      const edit = page.pathEdit(record, field.key);
      if (edit) return fieldView(edit.field, edit.record, edit.ctx);
      const value = page.view?.columns.get(record.id)?.[field.key];
      return fieldView(field, { ...record, fields: { [field.key]: value } }, { ...page.fieldCtx, save: undefined });
    }
    if (field.key === page.type?.displayField) {
      const subtitle = this.twoLines() ? page.subtitle(record) : "";
      return h("div", { class: "ct-table__title-box" }, h("a", { class: "ct-table__title", href: page.titleHref(record) }, fieldText(page.schema, field, record.fields[field.key]) || `#${record.id}`), subtitle ? h("div", { class: "ct-table__subtitle" }, subtitle) : null);
    }
    return fieldView(field, record, page.fieldCtx);
  }

  /**
   * A group's summaries, after its count: each summarized column's label and value for that group.
   * @param {import("../../lib/grouping.js").GroupRow} row
   */
  groupSummaries(row) {
    const { page } = this;
    const values = page.summary?.groups.get(row.path);
    const summaries = page.config?.summaries ?? {};
    if (!values) return null;
    const parts = this.drawn
      .filter((c) => c.key in summaries)
      .map((c) => h("span", { class: "ct-table__group-summary" }, h("span", { class: "ct-muted" }, `${page.fieldOf(c.key)?.label ?? c.key} `), page.summaryNode(c.key, values[c.key])));
    return parts.length ? h("span", { class: "ct-table__group-summaries" }, parts) : null;
  }

  /** @param {import("../../lib/grouping.js").GroupRow} row */
  drawGroup(row) {
    const { page } = this;
    const box = h(
      "div",
      { class: "ct-table__group-box" },
      icon("chevron-down", { class: row.collapsed ? "ct-accordion__arrow ct-accordion__arrow--closed" : "ct-accordion__arrow" }),
      h("span", { class: "ct-table__group-field" }, `${page.fieldOf(row.field)?.label ?? row.field}:`),
      h("span", { class: "ct-table__group-value" }, row.label),
      h("span", { class: "ct-table__group-count" }, `(${row.count})`),
      this.groupSummaries(row),
    );
    box.style.paddingLeft = `${12 + row.depth * 18}px`;
    return h(
      "div",
      {
        class: "ct-table__group",
        role: "row",
        title: t("grid.groupHint"),
        "aria-expanded": String(!row.collapsed),
        "data-no-pan": "",
        tabindex: "0",
        onclick: (e) => page.toggleGroup(row, /** @type {MouseEvent} */ (e).shiftKey),
        onkeydown: (e) => {
          const k = /** @type {KeyboardEvent} */ (e);
          if (k.key === "Enter") page.toggleGroup(row, k.shiftKey);
        },
      },
      box,
    );
  }

  /** @param {Event} e */
  onClick(e) {
    const target = /** @type {Element} */ (e.target);
    const more = target.closest("[data-row-menu]");
    const moreRow = /** @type {HTMLElement | null} */ (more?.closest("[data-id]") ?? null);
    if (more && moreRow) {
      openRowMenu(this.page, Number(moreRow.dataset.id), { anchor: more });
      return;
    }
    // The click that ends a long press: the menu it opened is the answer.
    if (justLongPressed()) return;
    if (target.closest("a, button, input, textarea, select")) return;
    const row = target.closest("[data-id]");
    if (!row) return;
    const id = Number(/** @type {HTMLElement} */ (row).dataset.id);
    const m = /** @type {MouseEvent} */ (e);
    if (target.closest(".ct-table__cell--index")) return;
    this.page.onRowClick(id, m);
  }

  /** @param {Event} e */
  onDoubleClick(e) {
    const target = /** @type {HTMLElement} */ (e.target);
    if (target.closest("a, button, input, textarea, select")) return;
    const cell = /** @type {HTMLElement | null} */ (target.closest("[data-field]"));
    const row = /** @type {HTMLElement | null} */ (target.closest("[data-id]"));
    if (!cell || !row) return;
    const edit = this.editTarget(cell, Number(row.dataset.id));
    if (edit) editField(cell, edit.field, edit.record, edit.ctx);
  }

  /**
   * What editing a cell changes: the field, the record holding its value and the context that saves it; a column
   * through links saves on the linked record. Null when the cell cannot be edited here.
   * @param {HTMLElement} cell
   * @param {number} id
   * @returns {{ field: Field, record: RecordData, ctx: import("../../ui/fields.js").FieldContext } | null}
   */
  editTarget(cell, id) {
    const key = cell.dataset.field ?? "";
    const field = this.page.fieldOf(key);
    const record = this.page.view?.records.get(id);
    if (!field || !record || field.key === THUMBNAIL_KEY || field.type === "step_tasks" || field.type === "rollup") return null;
    if (key.includes(".")) return this.page.pathEdit(record, key);
    if (!isEditable(field) || !this.page.fieldCtx.save) return null;
    return { field, record, ctx: this.page.fieldCtx };
  }

  /**
   * Right-click on a row or cell: the row menu, on the selection (the row is selected first when outside it). Inside an
   * editor or a text box the browser's own menu stays.
   * @param {MouseEvent} e
   */
  onContextMenu(e) {
    const target = /** @type {HTMLElement} */ (e.target);
    const row = /** @type {HTMLElement | null} */ (target.closest(".ct-table__row[data-id]"));
    if (!row || target.closest("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    if (contextMenuTaken()) return;
    const cell = /** @type {HTMLElement | null} */ (target.closest("[data-field]"));
    openRowMenu(this.page, Number(row.dataset.id), { field: cell?.dataset.field ?? null, point: { x: e.clientX, y: e.clientY } });
  }

  /** @param {PointerEvent} e */
  onRowsPointerDown(e) {
    const target = /** @type {HTMLElement} */ (e.target);
    if (target.closest("[data-row-menu]")) return;
    const pressed = /** @type {HTMLElement | null} */ (target.closest(".ct-table__row[data-id]"));
    // A long press with a finger opens the row menu (the row number keeps its tap and drag to select).
    if (pressed && !target.closest(".ct-table__cell--index, a, button, input, textarea, select")) {
      const cell = /** @type {HTMLElement | null} */ (target.closest("[data-field]"));
      watchLongPress(e, (x, y) => openRowMenu(this.page, Number(pressed.dataset.id), { field: cell?.dataset.field ?? null, point: { x, y } }));
    }
    // Selecting by the row numbers and the marquee are for the main button; a right-click keeps the selection for
    // the menu's rule.
    if (e.button !== 0) return;
    const indexCell = target.closest(".ct-table__cell--index");
    if (indexCell) {
      this.dragSelect(e, /** @type {HTMLElement} */ (indexCell));
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.button === 0 && !target.closest("a, button, input, textarea, select")) this.marquee(e);
  }

  /**
   * Tapping a row number toggles the row; dragging along the numbers selects every row passed.
   * @param {PointerEvent} e
   * @param {HTMLElement} cell
   */
  dragSelect(e, cell) {
    const row = /** @type {HTMLElement | null} */ (cell.closest("[data-id]"));
    if (!row) return;
    e.preventDefault();
    const { page } = this;
    const start = Number(row.dataset.id);
    const adding = !page.selected.has(start);
    const apply = (/** @type {number} */ id) => {
      if (adding) page.selected.add(id);
      else page.selected.delete(id);
    };
    apply(start);
    page.inspect(start);
    page.selectionChanged();
    let last = start;
    const move = (/** @type {PointerEvent} */ ev) => {
      const over = /** @type {HTMLElement | null} */ (document.elementFromPoint(ev.clientX, ev.clientY)?.closest("[data-id]") ?? null);
      const id = Number(over?.dataset.id);
      if (!over || !id || id === last) return;
      last = id;
      apply(id);
      page.selectionChanged();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  /**
   * Ctrl+drag draws a box; the rows it crosses toggle (with Shift too, they are only added).
   * @param {PointerEvent} e
   */
  marquee(e) {
    e.preventDefault();
    const box = h("div", { class: `ct-marquee${e.shiftKey ? " ct-marquee--add" : ""}` });
    document.body.append(box);
    const startX = e.clientX;
    const startY = e.clientY;
    const additive = e.shiftKey;
    const startTop = this.el.scrollTop;
    let moved = false;
    const paint = (/** @type {PointerEvent} */ ev) => {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 4) moved = true;
      box.style.left = `${Math.min(startX, ev.clientX)}px`;
      box.style.top = `${Math.min(startY, ev.clientY)}px`;
      box.style.width = `${Math.abs(ev.clientX - startX)}px`;
      box.style.height = `${Math.abs(ev.clientY - startY)}px`;
    };
    const up = (/** @type {PointerEvent} */ ev) => {
      window.removeEventListener("pointermove", paint);
      window.removeEventListener("pointerup", up);
      box.remove();
      if (!moved) return;
      const top = this.win.spacer.getBoundingClientRect().top;
      const height = this.rowHeight();
      const y1 = Math.min(startY - (this.el.scrollTop - startTop), ev.clientY) - top;
      const y2 = Math.max(startY - (this.el.scrollTop - startTop), ev.clientY) - top;
      const ids = [];
      for (let i = Math.max(0, Math.floor(y1 / height)); i <= Math.min(this.page.rowCount() - 1, Math.floor(y2 / height)); i++) {
        const row = this.page.rowAt(i);
        if (row.kind === "record") ids.push(row.id);
      }
      this.page.selected = marqueeSelection(this.page.selected, ids, additive);
      this.page.selectionChanged();
    };
    window.addEventListener("pointermove", paint);
    window.addEventListener("pointerup", up);
  }

  /**
   * A press on a header: resizes from the edge; elsewhere a click sorts, a drag reorders, a long press opens the menu.
   * @param {PointerEvent} e
   * @param {string} key
   * @param {Field} field
   */
  onHeadPointerDown(e, key, field) {
    if (e.button !== 0) return;
    const target = /** @type {HTMLElement} */ (e.target);
    if (target.dataset.resize) {
      this.resize(e, key);
      return;
    }
    const { page } = this;
    const startX = e.clientX;
    let moved = false;
    let menu = false;
    const timer = e.pointerType === "touch" ? setTimeout(() => {
      menu = true;
      page.openColumnMenu(key, { x: startX, y: e.clientY });
    }, LONG_PRESS) : undefined;
    const move = (/** @type {PointerEvent} */ ev) => {
      if (e.pointerType === "touch") {
        // On a touch screen a moving finger scrolls; reordering is in the column menu's field list.
        if (Math.abs(ev.clientX - startX) > 6) {
          clearTimeout(timer);
          moved = true;
        }
        return;
      }
      if (!moved && Math.abs(ev.clientX - startX) > 5) {
        moved = true;
        document.documentElement.classList.add("ct-dragging-column");
      }
      if (!moved || !page.config) return;
      const over = /** @type {HTMLElement | null} */ (document.elementFromPoint(ev.clientX, ev.clientY)?.closest("[data-col]") ?? null);
      const toKey = over?.dataset.col;
      if (!toKey || toKey === key) return;
      const config = page.config;
      const target = config.columns.find((c) => c.key === toKey);
      const moving = config.columns.find((c) => c.key === key);
      if (!target || !moving) return;
      moving.pinned = target.pinned;
      config.columns = moveColumn(config.columns, key, toKey);
      this.drawHead();
      page.scheduleDraw();
    };
    const up = () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.documentElement.classList.remove("ct-dragging-column");
      if (moved) {
        if (e.pointerType !== "touch") page.saveConfig();
        return;
      }
      if (!menu && !NOT_SORTABLE.has(field.type)) page.sortBy(key);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  /**
   * @param {PointerEvent} e
   * @param {string} key
   */
  resize(e, key) {
    e.preventDefault();
    e.stopPropagation();
    const { page } = this;
    const col = page.config?.columns.find((c) => c.key === key);
    if (!col) return;
    const startX = e.clientX;
    // The last column may be drawn wider than its width (it takes the free space): start from what is on screen,
    // and stop filling while it is dragged, so the edge follows the pointer both ways.
    const last = this.drawn[this.drawn.length - 1] === col;
    const head = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest("[data-col]"));
    const start = last && head ? Math.round(head.getBoundingClientRect().width) : col.width;
    const move = (/** @type {PointerEvent} */ ev) => {
      col.width = Math.max(MIN_COLUMN_WIDTH, start + ev.clientX - startX);
      this.layoutColumns(!last);
      this.offsets = pinnedOffsets(this.drawn);
      if (col.pinned) {
        for (const c of this.drawn) {
          const left = this.offsets.get(c.key);
          if (left === undefined) continue;
          for (const cell of this.el.querySelectorAll(`[data-col="${c.key}"], [data-field="${c.key}"]`)) /** @type {HTMLElement} */ (cell).style.left = `${left}px`;
        }
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      this.layoutColumns();
      page.saveConfig();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
}
