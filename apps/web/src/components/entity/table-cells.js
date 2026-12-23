// The table's active cell and range (ADR-0083): moves by key, edit with Enter or F2 or by typing, copy as TSV, paste
// into a range through the import's converters (one request, one transaction, one Undo), fill down, clear, and the
// fill handle. The focus stays on the table (aria-activedescendant), so it survives windowed redraws and deltas.

import { t } from "../../i18n/index.js";
import { api, ApiError, errorMessageKey } from "../../lib/api.js";
import { fromHtml, importText, moveCell, parseTsv, pasteSize, rectOf, rectSize, toHtml, toTsv } from "../../lib/grid-cells.js";
import { INDEX_WIDTH } from "../../lib/page-config.js";
import { THUMBNAIL_KEY } from "../../lib/thumbnails.js";
import { FormError } from "../../lib/form.js";
import { importRefusals, refusedCells } from "../../lib/refusals.js";
import { editField, fieldText, isEditable } from "../../ui/fields.js";
import { hideToast, showError, showMessage, showUndo } from "../../ui/toast.js";
import { openRefusalReview } from "./refusal-review.js";

/**
 * @typedef {import("./table-view.js").TableView} TableView
 * @typedef {import("../../lib/schema.js").Field} Field
 * @typedef {import("../../lib/live-view.js").RecordData} RecordData
 * @typedef {import("../../lib/grid-cells.js").Pos} Pos
 * @typedef {import("../../lib/grid-cells.js").Rect} Rect
 * @typedef {{ updates: number, unchanged: number, errors: Array<{ row: number, column?: number, code?: string, message: string }>, refusedRows?: number[], tx?: number }} ImportAnswer
 * A cell by record and column, with where it was last seen (for a row that left the view).
 * @typedef {{ id: number, key: string, row: number, col: number }} Cell
 */

/** Rows one paste, copy or fill may cover: the import's limit. */
export const MAX_CELL_ROWS = 5000;
/** Columns drawn by the page itself, never written by a paste. */
const DRAWN_TYPES = new Set(["thumbnail", "step_tasks", "rollup"]);
/** A wait shorter than this shows no "Pasting…" (docs/ui-states.md rule 9). */
const QUIET = 300;
/** How long refused cells stay marked. */
const REFUSED_MS = 8000;

let uid = 0;

export class TableCells {
  /** @type {Cell | null} */
  active = null;
  /** The range's other corner; the active cell when null. @type {Cell | null} */
  anchor = null;
  /** Cells the last paste could not write, as "id:key". @type {Set<string>} */
  refused = new Set();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  refusedTimer = undefined;
  /** Elements painted last time. @type {HTMLElement[]} */
  painted = [];
  /** A write in flight: no second paste over it. */
  writing = false;
  /** The row index of each record while grouping, rebuilt when the groups change. @type {{ rows: unknown, map: Map<number, number> } | null} */
  groupIndex = null;
  activeId = `ct-cell-${++uid}`;
  /** Where a finger or pen went down, made active if it ends as a tap. @type {Pos | null} */
  tapped = null;

  /** @param {TableView} table */
  constructor(table) {
    this.table = table;
    this.page = table.page;
    const el = table.el;
    el.addEventListener("keydown", (e) => this.onKey(e));
    el.addEventListener("copy", (e) => this.onCopy(e));
    el.addEventListener("paste", (e) => this.onPaste(e));
    el.addEventListener("focus", () => this.onFocus());
    table.win.rows.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    table.win.rows.addEventListener("click", (e) => {
      const pos = this.tapped;
      this.tapped = null;
      if (pos && !(/** @type {Element} */ (e.target).closest("a, button, input, textarea, select"))) this.setActive(pos, { reveal: false });
    });
    // A click on a button inside a cell (a checkbox, a thumbnail, a choice) leaves the keys with the table; the click
    // itself still does its work.
    table.win.rows.addEventListener("mousedown", (e) => {
      const target = /** @type {HTMLElement} */ (e.target);
      if (e.button !== 0 || !target.closest("[data-c] button")) return;
      e.preventDefault();
      table.el.focus({ preventScroll: true });
    });
  }

  // --- Where cells are ---------------------------------------------------------------------------

  dims() {
    const t = this.table;
    const height = t.rowHeight();
    const page = Math.max(1, Math.floor((t.el.clientHeight - t.head.offsetHeight) / height) - 1);
    return { rows: this.page.rowCount(), cols: t.drawn.length, page };
  }

  /** @param {number} row */
  isGroup(row) {
    return this.page.rowAt(row).kind === "group";
  }

  /**
   * The display row of a record, or -1.
   * @param {number} id
   */
  rowOf(id) {
    const groups = this.page.groups;
    if (!groups) return this.page.view?.position(id) ?? -1;
    if (this.groupIndex?.rows !== groups) {
      /** @type {Map<number, number>} */
      const map = new Map();
      groups.forEach((r, i) => r.kind === "record" && map.set(r.id, i));
      this.groupIndex = { rows: groups, map };
    }
    return this.groupIndex.map.get(id) ?? -1;
  }

  /**
   * Where a cell is now: its record's row and its column's index; a record that left the view keeps its last row, a
   * hidden column its last index, within the grid.
   * @param {Cell} cell
   * @returns {Pos | null}
   */
  posOf(cell) {
    const { rows, cols } = this.dims();
    if (!rows || !cols) return null;
    let row = this.rowOf(cell.id);
    if (row < 0) {
      // The row that took its place; on a group row, the nearest record row below, else above.
      row = Math.min(rows - 1, cell.row);
      if (this.isGroup(row)) {
        const near = moveCell({ row, col: 0 }, { key: "ArrowDown" }, { rows, cols, page: 1 }, (r) => this.isGroup(r));
        if (!near || this.isGroup(near.row)) return null;
        row = near.row;
      }
    }
    let col = this.table.drawn.findIndex((c) => c.key === cell.key);
    if (col < 0) col = Math.min(cols - 1, cell.col);
    return { row, col };
  }

  /**
   * @param {Pos} pos
   * @returns {Cell | null}
   */
  cellAt(pos) {
    const row = this.page.rowAt(pos.row);
    const col = this.table.drawn[pos.col];
    if (row?.kind !== "record" || !col) return null;
    return { id: row.id, key: col.key, row: pos.row, col: pos.col };
  }

  /** The range as display rows and columns, or null without an active cell. @returns {Rect | null} */
  rect() {
    if (!this.active) return null;
    const a = this.posOf(this.active);
    if (!a) return null;
    const b = this.anchor ? this.posOf(this.anchor) : null;
    return rectOf(b ?? a, a);
  }

  /**
   * The record rows of a range, top to bottom (group rows left out), at most `max`.
   * @param {Rect} r
   * @param {number} [max]
   */
  recordRows(r, max = Infinity) {
    /** @type {number[]} */
    const ids = [];
    for (let i = r.top; i <= r.bottom && ids.length < max; i++) {
      const row = this.page.rowAt(i);
      if (row.kind === "record") ids.push(row.id);
    }
    return ids;
  }

  // --- Moving --------------------------------------------------------------------------------------

  /**
   * Makes a cell active; with `extend` the range grows to it from the anchor.
   * @param {Pos} pos
   * @param {{ extend?: boolean, reveal?: boolean }} [o]
   */
  setActive(pos, o = {}) {
    const cell = this.cellAt(pos);
    if (!cell) return;
    if (o.extend) this.anchor ??= this.active;
    else this.anchor = null;
    this.active = cell;
    if (!o.extend) this.page.inspect(cell.id);
    if (o.reveal !== false) this.reveal(pos);
    this.paint();
  }

  /**
   * Scrolls a cell into sight, under the sticky header and right of the row numbers and the pinned columns.
   * @param {Pos} pos
   */
  reveal(pos) {
    const t = this.table;
    t.win.reveal(pos.row);
    const col = t.drawn[pos.col];
    if (!col || col.pinned) return;
    let start = INDEX_WIDTH;
    let pinned = INDEX_WIDTH;
    t.drawn.forEach((c, i) => {
      if (i < pos.col) start += c.width;
      if (c.pinned) pinned += c.width;
    });
    const s = t.el;
    if (start - pinned < s.scrollLeft) s.scrollLeft = Math.max(0, start - pinned);
    else if (start + col.width > s.scrollLeft + s.clientWidth) s.scrollLeft = start + col.width - s.clientWidth;
  }

  // --- Drawing ---------------------------------------------------------------------------------

  /** Marks the active cell, the range and refused cells on the rows drawn; called after every draw. */
  paint() {
    for (const el of this.painted) {
      el.classList.remove("ct-table__cell--active", "ct-table__cell--range", "ct-table__cell--refused");
      if (el.id === this.activeId) el.removeAttribute("id");
      el.removeAttribute("aria-selected");
      el.querySelector(":scope > .ct-table__fill")?.remove();
    }
    this.painted = [];
    const scroller = this.table.el;
    const r = this.rect();
    const active = this.active ? this.posOf(this.active) : null;
    let found = false;
    for (const rowEl of /** @type {HTMLCollectionOf<HTMLElement>} */ (this.table.win.rows.children)) {
      const i = Number(rowEl.dataset.i);
      if (!Number.isFinite(i)) continue;
      const id = Number(rowEl.dataset.id);
      if (r && i >= r.top && i <= r.bottom) {
        for (let c = r.left; c <= r.right; c++) {
          const cell = /** @type {HTMLElement | null} */ (rowEl.querySelector(`:scope > [data-c="${c}"]`));
          if (!cell) continue;
          cell.classList.add("ct-table__cell--range");
          cell.setAttribute("aria-selected", "true");
          this.painted.push(cell);
          if (active && i === active.row && c === active.col) {
            cell.classList.add("ct-table__cell--active");
            cell.id = this.activeId;
            found = true;
          }
          if (i === r.bottom && c === r.right) cell.append(this.fillHandle());
        }
      }
      if (this.refused.size) {
        for (const cell of /** @type {NodeListOf<HTMLElement>} */ (rowEl.querySelectorAll(":scope > [data-field]"))) {
          if (!this.refused.has(`${id}:${cell.dataset.field}`)) continue;
          cell.classList.add("ct-table__cell--refused");
          this.painted.push(cell);
        }
      }
    }
    if (found) scroller.setAttribute("aria-activedescendant", this.activeId);
    else scroller.removeAttribute("aria-activedescendant");
  }

  fillHandle() {
    const handle = document.createElement("span");
    handle.className = "ct-table__fill";
    handle.title = t("cells.fillHandle");
    handle.setAttribute("aria-hidden", "true");
    handle.dataset.fill = "";
    return handle;
  }

  // --- Keys ------------------------------------------------------------------------------------

  onFocus() {
    // Tabbing into the table gives it a cell at once, so the keys work and the reader hears where they are.
    if (this.active && this.posOf(this.active)) {
      this.paint();
      return;
    }
    const first = this.firstCell();
    if (first) this.setActive(first, { reveal: false });
  }

  /** The first cell of the inspected row, else of the first record row in sight. @returns {Pos | null} */
  firstCell() {
    const { rows, cols } = this.dims();
    if (!rows || !cols) return null;
    const inspected = this.page.inspected;
    const at = inspected !== null ? this.rowOf(inspected) : -1;
    if (at >= 0) return { row: at, col: 0 };
    const top = Math.floor(Math.max(0, this.table.el.scrollTop) / this.table.rowHeight());
    const pos = moveCell({ row: Math.min(rows - 1, top), col: 0 }, { key: "ArrowDown" }, { rows, cols, page: 1 }, (r) => this.isGroup(r));
    const row = this.isGroup(Math.min(rows - 1, top)) ? pos?.row : Math.min(rows - 1, top);
    return row === undefined || this.isGroup(row) ? null : { row, col: 0 };
  }

  /** @param {KeyboardEvent} e */
  onKey(e) {
    // Only keys on the table itself: a header, a group row, a button or an editor inside keeps its own.
    if (e.target !== this.table.el || this.page.editing || e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key;
    const dims = this.dims();
    let at = this.active ? this.posOf(this.active) : null;
    if (!at) {
      const first = this.firstCell();
      if (!first || !(key.startsWith("Arrow") || key === "Home" || key === "End" || key.startsWith("Page"))) return;
      e.preventDefault();
      this.setActive(first);
      return;
    }
    const skip = (/** @type {number} */ r) => this.isGroup(r);
    if (key.startsWith("Arrow") || key === "Home" || key === "End" || key === "PageUp" || key === "PageDown") {
      e.preventDefault();
      // The active cell is the range's moving corner; with Shift the anchor stays.
      const to = moveCell(at, { key, ctrl: mod }, dims, skip);
      if (to) this.setActive(to, { extend: e.shiftKey });
      return;
    }
    if (key === "Tab" && !mod && !e.altKey) {
      const to = moveCell(at, { key, shift: e.shiftKey }, dims, skip);
      // Past the last cell (or before the first) the focus leaves the table, as Tab does everywhere.
      if (!to) return;
      e.preventDefault();
      this.setActive(to);
      return;
    }
    if ((key === "Enter" && !mod && !e.altKey) || key === "F2") {
      e.preventDefault();
      if (key === "Enter" && e.shiftKey) {
        const to = moveCell(at, { key: "Enter", shift: true }, dims, skip);
        if (to) this.setActive(to);
        return;
      }
      this.edit();
      return;
    }
    if (key === "Escape") {
      if (this.anchor) {
        e.preventDefault();
        e.stopPropagation();
        this.anchor = null;
        this.paint();
      }
      return;
    }
    if ((key === "Delete" || key === "Backspace") && !mod) {
      e.preventDefault();
      void this.clear();
      return;
    }
    if (mod && !e.altKey && (key === "d" || key === "D")) {
      e.preventDefault();
      void this.fillDown();
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && (key === "a" || key === "A")) {
      e.preventDefault();
      const last = moveCell(at, { key: "End", ctrl: true }, dims, skip);
      const first = moveCell(at, { key: "Home", ctrl: true }, dims, skip);
      if (!first || !last) return;
      this.setActive(first, { reveal: false });
      this.setActive(last, { extend: true, reveal: false });
      return;
    }
    if (key === " " && !mod) {
      e.preventDefault();
      if (e.shiftKey) this.selectRows();
      else this.edit(" ");
      return;
    }
    // Typing starts editing with what was typed, as in a spreadsheet.
    if (key.length === 1 && !mod && !e.altKey) {
      if (this.edit(key)) e.preventDefault();
    }
  }

  /** Shift+Space: the range's rows become the selected rows. */
  selectRows() {
    const r = this.rect();
    if (!r) return;
    this.page.selectRows(this.recordRows(r), false);
  }

  /**
   * Opens the active cell's editor. `typed` starts a text editor with that text (a space toggles a checkbox and opens
   * choices); returns whether an editor opened.
   * @param {string} [typed]
   */
  edit(typed) {
    const pos = this.active ? this.posOf(this.active) : null;
    if (!pos || !this.active) return false;
    this.anchor = null;
    this.reveal(pos);
    // Draw now, so the cell is on the page to edit in.
    this.table.win.draw();
    const rowEl = /** @type {HTMLElement | null} */ (this.table.win.rows.querySelector(`:scope > [data-i="${pos.row}"]`));
    const cell = /** @type {HTMLElement | null} */ (rowEl?.querySelector(`:scope > [data-c="${pos.col}"]`) ?? null);
    if (!cell) return false;
    const target = this.table.editTarget(cell, this.active.id);
    if (!target) {
      if (typed === undefined) showMessage(t("cells.readOnly"));
      return false;
    }
    const { field, record, ctx } = target;
    const text = typed !== undefined && typed !== " " && TEXT_LIKE.has(field.type);
    if (typed !== undefined && !text && typed !== " ") return false;
    if (typed === " " && TEXT_LIKE.has(field.type)) return false;
    /** Where the cell goes once the editor closes: down after Enter, along the row after Tab. */
    /** @type {{ key: string, shift?: boolean } | null} */
    let after = null;
    const keys = (/** @type {KeyboardEvent} */ k) => {
      if (k.key === "Enter" && (field.type !== "longtext" || k.ctrlKey || k.metaKey)) after = { key: "Enter", shift: k.shiftKey };
      else if (k.key === "Tab") {
        k.preventDefault();
        after = { key: "Tab", shift: k.shiftKey };
        /** @type {HTMLElement | null} */ (k.target instanceof HTMLElement ? k.target : null)?.blur();
      }
    };
    cell.addEventListener("keydown", keys, true);
    const done = () => {
      cell.removeEventListener("keydown", keys, true);
      if (!this.table.el.isConnected) return;
      this.table.el.focus({ preventScroll: true });
      const at = this.active ? this.posOf(this.active) : null;
      const to = after && at ? moveCell(at, after, this.dims(), (r) => this.isGroup(r)) : null;
      if (to) this.setActive(to);
      else this.paint();
    };
    editField(cell, field, record, {
      ...ctx,
      editEnd: () => {
        ctx.editEnd?.();
        done();
      },
    });
    if (text) {
      const input = cell.querySelector("input, textarea");
      if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
        if (input instanceof HTMLInputElement && input.type === "number" && !/[\d.,-]/.test(typed ?? "")) {
          input.blur();
          return true;
        }
        input.value = typed ?? "";
        if (input instanceof HTMLTextAreaElement || input.type === "text" || input.type === "url" || input.type === "email") input.setSelectionRange(input.value.length, input.value.length);
      }
    }
    return true;
  }

  // --- Mouse and touch -------------------------------------------------------------------------

  /** @param {PointerEvent} e */
  onPointerDown(e) {
    if (e.button !== 0) return;
    const target = /** @type {HTMLElement} */ (e.target);
    if (target.closest("[data-fill]")) {
      this.dragFill(e);
      return;
    }
    const cellEl = /** @type {HTMLElement | null} */ (target.closest("[data-c]"));
    const rowEl = /** @type {HTMLElement | null} */ (target.closest(".ct-table__row[data-i]"));
    if (!cellEl || !rowEl || e.ctrlKey || e.metaKey || target.closest("input, textarea, select")) return;
    const pos = { row: Number(rowEl.dataset.i), col: Number(cellEl.dataset.c) };
    // A finger or a pen sets the cell on a tap (the click), not when it starts a scroll; touch selection of rows is
    // by the row numbers (p27).
    if (e.pointerType !== "mouse") {
      this.tapped = pos;
      return;
    }
    this.setActive(pos, { extend: e.shiftKey && this.active !== null, reveal: false });
    // A mouse drag over cells draws a range.
    if (target.closest("a, button")) return;
    const move = (/** @type {PointerEvent} */ ev) => {
      const over = this.posAtPoint(ev.clientX, ev.clientY);
      if (!over) return;
      const now = this.active ? this.posOf(this.active) : null;
      if (now && now.row === over.row && now.col === over.col) return;
      this.setActive(over, { extend: true, reveal: false });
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
   * The cell under a point, or null.
   * @param {number} x
   * @param {number} y
   * @returns {Pos | null}
   */
  posAtPoint(x, y) {
    const el = document.elementFromPoint(x, y);
    const cellEl = /** @type {HTMLElement | null} */ (el?.closest("[data-c]") ?? null);
    const rowEl = /** @type {HTMLElement | null} */ (el?.closest(".ct-table__row[data-i]") ?? null);
    if (!cellEl || !rowEl || !this.table.el.contains(rowEl)) return null;
    return { row: Number(rowEl.dataset.i), col: Number(cellEl.dataset.c) };
  }

  /**
   * Dragging the fill handle down repeats the range's rows over the rows passed (Airtable, Google Sheets without series).
   * @param {PointerEvent} e
   */
  dragFill(e) {
    e.preventDefault();
    e.stopPropagation();
    const r = this.rect();
    if (!r) return;
    let bottom = r.bottom;
    const move = (/** @type {PointerEvent} */ ev) => {
      const over = this.posAtPoint(ev.clientX, ev.clientY);
      if (!over || over.row <= r.bottom || over.row === bottom) return;
      bottom = over.row;
      this.preview({ ...r, bottom });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      this.preview(null);
      if (bottom > r.bottom) void this.fill(r, { ...r, top: r.bottom + 1, bottom });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  /**
   * Outlines the rows a fill will cover while the handle is dragged.
   * @param {Rect | null} r
   */
  preview(r) {
    for (const el of this.table.win.rows.querySelectorAll(".ct-table__cell--fill")) el.classList.remove("ct-table__cell--fill");
    if (!r) return;
    for (const rowEl of /** @type {HTMLCollectionOf<HTMLElement>} */ (this.table.win.rows.children)) {
      const i = Number(rowEl.dataset.i);
      if (!(i >= r.top && i <= r.bottom)) continue;
      for (let c = r.left; c <= r.right; c++) rowEl.querySelector(`:scope > [data-c="${c}"]`)?.classList.add("ct-table__cell--fill");
    }
  }

  // --- Clipboard -------------------------------------------------------------------------------

  /**
   * The range's values, loading rows not fetched yet: shown text, exact import text, and each column's field.
   * @param {Rect} r
   */
  async values(r) {
    const ids = this.recordRows(r);
    const view = this.page.view;
    if (!view) return null;
    const missing = ids.filter((id) => !view.records.get(id));
    for (let i = 0; i < missing.length; i += 200) for (const rec of await view.fetchRecords(missing.slice(i, i + 200))) if (!view.records.get(rec.id)) view.put(rec);
    return this.valuesNow(r, ids);
  }

  /**
   * The same, from the records already loaded; null when one is not.
   * @param {Rect} r
   * @param {number[]} [rows]
   */
  valuesNow(r, rows = this.recordRows(r)) {
    const view = this.page.view;
    if (!view) return null;
    const cols = this.table.drawn.slice(r.left, r.right + 1);
    const fields = cols.map((c) => this.page.fieldOf(c.key));
    /** @type {string[][]} */
    const shown = [];
    /** @type {string[][]} */
    const exact = [];
    for (const id of rows) {
      const record = view.records.get(id);
      if (!record) return null;
      const s = [];
      const x = [];
      for (let c = 0; c < cols.length; c++) {
        const field = fields[c];
        const key = /** @type {string} */ (cols[c]?.key);
        if (!field || key === THUMBNAIL_KEY || DRAWN_TYPES.has(field.type)) {
          s.push("");
          x.push("");
          continue;
        }
        const value = key.includes(".") ? view.columns.get(id)?.[key] : record.fields[key];
        s.push(fieldText(this.page.schema, field, value));
        x.push(key.includes(".") ? "" : importText(field.type, value));
      }
      shown.push(s);
      exact.push(x);
    }
    // Columns through links or drawn by the page carry no exact value: a paste uses their text.
    const sources = cols.map((c, i) => {
      const f = fields[i];
      return !f || c.key.includes(".") || c.key === THUMBNAIL_KEY || DRAWN_TYPES.has(f.type) ? "" : `${f.type}:${c.key}`;
    });
    return { shown, exact, sources };
  }

  /** @param {ClipboardEvent} e */
  onCopy(e) {
    if (e.target !== this.table.el || !e.clipboardData) return;
    const r = this.rect();
    if (!r) return;
    e.preventDefault();
    if (rectSize(r).rows > MAX_CELL_ROWS) {
      showError(t("cells.tooMany", { count: MAX_CELL_ROWS }));
      return;
    }
    const now = this.valuesNow(r);
    if (now) {
      e.clipboardData.setData("text/plain", toTsv(now.shown));
      e.clipboardData.setData("text/html", toHtml(now.shown, now.exact, now.sources));
      showMessage(t("cells.copied", { count: now.shown.length * now.sources.length }), 2000);
      return;
    }
    // Rows not loaded yet: fetched, then written to the clipboard (the browser allows it right after the key).
    void this.copyLater(r);
  }

  /** @param {Rect} r */
  async copyLater(r) {
    const timer = setTimeout(() => showMessage(t("cells.copying"), 0), QUIET);
    try {
      const v = await this.values(r);
      clearTimeout(timer);
      if (!v) {
        showError(t("cells.copyFailed"));
        return;
      }
      const html = toHtml(v.shown, v.exact, v.sources);
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": new Blob([toTsv(v.shown)], { type: "text/plain" }), "text/html": new Blob([html], { type: "text/html" }) })]);
      showMessage(t("cells.copied", { count: v.shown.length * v.sources.length }), 2000);
    } catch (err) {
      showError(err instanceof ApiError ? t(errorMessageKey(err)) : t("cells.copyFailed"));
    } finally {
      clearTimeout(timer);
    }
  }

  /** @param {ClipboardEvent} e */
  onPaste(e) {
    if (e.target !== this.table.el || !e.clipboardData) return;
    const r = this.rect();
    if (!r) return;
    e.preventDefault();
    const html = e.clipboardData.getData("text/html");
    const plain = e.clipboardData.getData("text/plain");
    const exact = html ? fromHtml(html) : null;
    const shown = parseTsv(plain);
    if (!shown.length && !exact?.rows.length) return;
    void this.paste(r, shown, exact);
  }

  /**
   * Pastes a block into a range: per column the exact value when it was copied from the same field (or a field whose
   * exact text means the same everywhere), else the text. Sizes count records, so group rows take no clipboard row.
   * @param {Rect} range
   * @param {string[][]} shown
   * @param {{ types: string[], rows: string[][] } | null} copied
   */
  async paste(range, shown, copied) {
    // A copy made here knows its own size: TSV loses a last row of empty cells.
    const exact = copied && copied.rows.length ? copied : null;
    const rows = exact ? exact.rows.length : shown.length;
    const cols = exact ? Math.max(0, ...exact.rows.map((x) => x.length)) : Math.max(0, ...shown.map((x) => x.length));
    if (!rows || !cols) return;
    const lastCol = this.table.drawn.length - 1;
    const rangeIds = this.recordRows(range);
    // Records from the range's top to the grid's end, as many as could be needed.
    const below = this.recordRows({ ...range, bottom: this.page.rowCount() - 1 }, Math.max(rows, rangeIds.length));
    const size = pasteSize({ rows, cols }, { rows: rangeIds.length, cols: range.right - range.left + 1 }, { rows: below.length, cols: lastCol - range.left + 1 });
    const ids = below.slice(0, size.rows);
    const keys = this.table.drawn.slice(range.left, range.left + size.cols).map((c) => c.key);
    await this.write(
      ids,
      keys,
      (r, c) => {
        const sr = r % rows;
        const sc = c % cols;
        const source = exact?.types[sc] ?? "";
        const key = keys[c];
        const field = key ? this.page.fieldOf(key) : undefined;
        // The exact value into the field it came from, or into any field of a type whose text does not depend on the
        // field; a choice key or a link means nothing to another field.
        const same = field && source === `${field.type}:${key}`;
        const plainSame = field && PLAIN_TYPES.has(field.type) && source.split(":")[0] === field.type;
        return (same || plainSame) && exact ? (exact.rows[sr]?.[sc] ?? "") : (shown[sr]?.[sc] ?? "");
      },
      { verb: "paste", cut: size.cutRows + size.cutCols > 0 },
    );
  }

  /** Ctrl+D: the range's top row into the rows under it; on one row, the row above into it (Google Sheets). */
  async fillDown() {
    const r = this.rect();
    if (!r) return;
    if (r.top === r.bottom) {
      const above = moveCell({ row: r.top, col: r.left }, { key: "ArrowUp" }, this.dims(), (x) => this.isGroup(x));
      if (!above || above.row === r.top) return;
      await this.fill({ ...r, top: above.row, bottom: above.row }, r);
      return;
    }
    const first = moveCell({ row: r.top, col: r.left }, { key: "ArrowDown" }, this.dims(), (x) => this.isGroup(x));
    const top = this.isGroup(r.top) ? (first?.row ?? r.top) : r.top;
    if (top >= r.bottom) return;
    await this.fill({ ...r, top, bottom: top }, { ...r, top: top + 1 });
  }

  /**
   * Repeats the source rows' exact values over the target rows.
   * @param {Rect} source
   * @param {Rect} target
   */
  async fill(source, target) {
    const v = await this.values(source).catch(() => null);
    if (!v || !v.exact.length) {
      showError(t("cells.fillFailed"));
      return;
    }
    const ids = this.recordRows(target);
    const keys = this.table.drawn.slice(target.left, target.right + 1).map((c) => c.key);
    const n = v.exact.length;
    await this.write(ids, keys, (r, c) => v.exact[r % n]?.[c] ?? "", { verb: "fill", cut: false });
  }

  /** Delete or Backspace: the range's cells emptied. */
  async clear() {
    const r = this.rect();
    if (!r) return;
    const ids = this.recordRows(r);
    const keys = this.table.drawn.slice(r.left, r.right + 1).map((c) => c.key);
    await this.write(ids, keys, () => "", { verb: "clear", cut: false });
  }

  /**
   * Writes text into cells through POST /api/import by record id (ADR-0083): converted per field type on the server
   * as the import does, empty cells cleared, one transaction, the reader's permissions; nothing is written when any
   * cell is refused, and the refused cells are marked and named. Columns that cannot be written are left out and said.
   * @param {number[]} ids
   * @param {string[]} keys
   * @param {(row: number, col: number) => string} text
   * @param {{ verb: "paste" | "fill" | "clear", cut: boolean }} o
   */
  async write(ids, keys, text, o) {
    if (this.writing) {
      showMessage(t("cells.busy"));
      return;
    }
    const type = this.page.type;
    if (!type || !ids.length) return;
    if (ids.length > MAX_CELL_ROWS) {
      showError(t("cells.tooMany", { count: MAX_CELL_ROWS }));
      return;
    }
    const writable = keys.map((key, c) => ({ key, c, field: this.page.fieldOf(key) })).filter((x) => x.field && this.canWrite(x.key, x.field));
    const skipped = keys.length - writable.length;
    if (!writable.length) {
      showError(t("cells.readOnlyAll"));
      return;
    }
    /** @type {Map<number, string[]>} */
    const rowOf = new Map(ids.map((id, r) => [id, [String(id), ...writable.map((w) => text(r, w.c))]]));
    const keysWritten = writable.map((w) => w.key);
    /**
     * One import of these records' rows.
     * @param {number[]} only
     * @param {boolean} dryRun
     * @returns {Promise<ImportAnswer>}
     */
    const post = (only, dryRun) =>
      api("POST", "/import", {
        type: type.key,
        ...(this.page.projectId !== null ? { project: this.page.projectId } : {}),
        columns: ["id", ...keysWritten],
        rows: only.map((id) => rowOf.get(id)),
        match: "id",
        blanks: "clear",
        ...(dryRun ? { dryRun: true } : {}),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
    this.writing = true;
    this.setRefused([]);
    const count = ids.length * writable.length;
    const timer = setTimeout(() => showMessage(t(VERBS[o.verb].busy, { count }), 0), QUIET);
    /** @type {ImportAnswer} */
    let result;
    try {
      result = await post(ids, false);
    } catch (e) {
      clearTimeout(timer);
      showError(t(errorMessageKey(e)));
      return;
    } finally {
      this.writing = false;
    }
    clearTimeout(timer);
    const notes = [skipped ? t("cells.skipped", { count: skipped }) : "", o.cut ? t("cells.cut") : ""].filter(Boolean).join(" ");
    if (!result.errors.length) {
      this.written(result, o, notes);
      return;
    }
    // Several records: a dry run lists every record the write would refuse, to apply to the others (ADR-0085).
    if (ids.length > 1 && (await this.review(ids, keysWritten, post, o, notes))) return;
    this.refusedNotice(ids, keysWritten, result.errors);
  }

  /**
   * Outlines the refused cells and names the first one: nothing was written.
   * @param {number[]} ids
   * @param {string[]} keys
   * @param {ImportAnswer["errors"]} errors
   */
  refusedNotice(ids, keys, errors) {
    this.setRefused(refusedCells(ids, keys, errors));
    const first = /** @type {ImportAnswer["errors"][number]} */ (errors[0]);
    const key = first.column !== undefined && first.column > 1 ? keys[first.column - 2] : undefined;
    const id = ids[first.row - 1];
    const where = key ? `${this.page.fieldOf(key)?.label ?? key}, #${id}` : `#${id}`;
    showError(`${t("cells.refused", { count: errors.length })} ${where}: ${first.message}`);
  }

  /**
   * The notice after a write: what changed, with Undo, or that nothing did.
   * @param {ImportAnswer} result
   * @param {{ verb: "paste" | "fill" | "clear" }} o
   * @param {string} notes
   */
  written(result, o, notes) {
    if (result.tx === undefined) {
      showMessage([t("cells.nothingChanged"), notes].filter(Boolean).join(" "));
      return;
    }
    const tx = result.tx;
    showUndo([t(VERBS[o.verb].done, { count: result.updates }), notes].filter(Boolean).join(" "), () => api("POST", "/undo", { tx }));
  }

  /**
   * After a refused write of several records: the dry run's list of every refused record, and the choice to write the
   * others only. False when there is no list to show (the dry run failed, or refuses nothing now): the caller then
   * names the first refusal.
   * @param {number[]} ids
   * @param {string[]} keys
   * @param {(only: number[], dryRun: boolean) => Promise<ImportAnswer>} post
   * @param {{ verb: "paste" | "fill" | "clear" }} o
   * @param {string} notes
   */
  async review(ids, keys, post, o, notes) {
    this.writing = true;
    const timer = setTimeout(() => showMessage(t("refusals.checking", { count: ids.length }), 0), QUIET);
    /** @type {ImportAnswer | null} */
    let dry = null;
    try {
      dry = await post(ids, true);
    } catch {
      dry = null;
    } finally {
      clearTimeout(timer);
      this.writing = false;
    }
    const summary = dry ? importRefusals(ids, keys, dry) : null;
    if (!dry || !summary?.total) return false;
    hideToast();
    const cells = refusedCells(ids, keys, dry.errors);
    this.setRefused(cells);
    const page = this.page;
    const display = page.type?.fields.find((f) => f.key === page.type?.displayField);
    const outcome = await openRefusalReview({
      summary,
      count: ids.length,
      name: (id) => {
        const r = page.view?.records.get(id);
        return r && display && page.schema ? fieldText(page.schema, display, r.fields[display.key]) : "";
      },
      fieldLabel: (key) => page.fieldOf(key)?.label ?? key,
      href: (id) => {
        const r = page.view?.records.get(id);
        return r ? page.titleHref(r) : null;
      },
      jump: (id, field) => this.jumpTo(id, field ?? keys[0] ?? null),
      apply: async (allowed) => {
        this.writing = true;
        try {
          const res = await post(allowed, false);
          // Changed since the check: still all or nothing, so nothing was written.
          if (res.errors.length) throw new FormError(`${t("cells.refused", { count: res.errors.length })} ${res.errors[0]?.message ?? ""}`);
          this.written(res, o, notes);
        } finally {
          this.writing = false;
        }
      },
    });
    // Back in the grid with nothing written: the refused cells stay outlined for a while.
    if (outcome !== "applied") {
      this.setRefused(cells);
      if (outcome === "cancelled") showMessage(t("refusals.notApplied", { count: summary.total, total: ids.length }));
    }
    return true;
  }

  /**
   * Makes a record's cell active and scrolls to it (a refused record chosen in the review).
   * @param {number} id
   * @param {string | null} key
   */
  jumpTo(id, key) {
    const page = this.page;
    const flat = page.view?.position(id) ?? -1;
    const row = page.groups ? page.groups.findIndex((r) => r.kind === "record" && r.id === id) : flat;
    if (row < 0) {
      showMessage(t("refusals.notShown"));
      return;
    }
    const col = Math.max(0, this.table.drawn.findIndex((c) => c.key === key));
    this.setActive({ row, col });
    this.table.el.focus({ preventScroll: true });
  }

  /**
   * Whether a column takes a paste: a field of the record (not through links, not drawn by the page) the reader may edit.
   * @param {string} key
   * @param {Field} field
   */
  canWrite(key, field) {
    return !key.includes(".") && key !== THUMBNAIL_KEY && !DRAWN_TYPES.has(field.type) && isEditable(field);
  }

  /** @param {string[]} cells */
  setRefused(cells) {
    clearTimeout(this.refusedTimer);
    this.refused = new Set(cells);
    this.paint();
    if (cells.length)
      this.refusedTimer = setTimeout(() => {
        this.refused = new Set();
        this.paint();
      }, REFUSED_MS);
  }
}

/** The notices of each kind of write. */
const VERBS = {
  paste: { busy: "cells.pasting", done: "cells.pasted" },
  fill: { busy: "cells.filling", done: "cells.filled" },
  clear: { busy: "cells.clearing", done: "cells.cleared" },
};
/** Field types edited in a text box, where typing starts the edit. */
const TEXT_LIKE = new Set(["text", "longtext", "url", "email", "color", "number", "percent", "currency", "duration", "timecode", "tags"]);
/** Field types whose exact text means the same in any field of the type (not choice keys, not links). */
const PLAIN_TYPES = new Set(["text", "longtext", "url", "email", "color", "number", "percent", "currency", "duration", "timecode", "date", "datetime", "checkbox", "tags"]);
