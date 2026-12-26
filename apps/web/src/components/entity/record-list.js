// The left pane of master-detail screens: a windowed list of records, used by the list view and My Tasks.

import { t } from "../../i18n/index.js";
import { h } from "../../lib/dom.js";
import { scrollKeeper } from "../../lib/router.js";
import { contextMenuTaken, justLongPressed, openedByKey, watchLongPress } from "../../ui/long-press.js";
import { Windowed } from "./windowed.js";

const ROW = 68;

export class RecordList {
  /**
   * @param {{ count: () => number, idAt: (i: number) => number, draw: (id: number) => Node[], isActive: (id: number) => boolean,
   *   ready: () => boolean, drawn: (first: number, last: number) => void, onClick: (id: number, e: MouseEvent | KeyboardEvent) => void,
   *   keepsScroll?: boolean, mark?: (id: number) => string | null, isDrill?: (id: number) => boolean, onMenu?: (id: number, at: { point?: { x: number, y: number }, anchor?: Element }) => void }} o
   *   `keepsScroll`: the list is the page's scroller and gives its position back on Back, Forward and reload (a page
   *   that keeps its own scroll position leaves it off). `onMenu`: a row's menu, from a right-click, a long press, the
   *   ContextMenu key or Shift+F10 on a row, or a `[data-row-menu]` button the row draws. `mark`: the row's
   *   conditional formatting colour (ADR-0089), drawn as a stripe and a tint. `isDrill`: the row whose query field
   *   value the page's right pane lists (ADR-0104), framed
   */
  constructor(o) {
    this.o = o;
    /** @type {ReturnType<typeof scrollKeeper> | null} */
    this.keeper = null;
    this.win = new Windowed({
      count: o.count,
      height: () => ROW,
      draw: (first, last) => {
        const out = [];
        for (let i = first; i < last; i++) {
          const id = o.idAt(i);
          const active = o.isActive(id);
          const drill = o.isDrill?.(id) ?? false;
          // Focusable, and Enter or Space chooses it like a click (with Ctrl and Shift for selection).
          out.push(h("div", { class: `ct-record-row${active ? " ct-record-row--active" : ""}${drill ? " ct-record-row--drill" : ""}`, "data-id": id, role: "row", tabindex: "0", "aria-selected": String(active), "aria-current": drill ? "true" : null, "data-hl": o.mark?.(id) ?? null }, o.draw(id)));
        }
        return out;
      },
      empty: () => (o.ready() ? h("p", { class: "ct-table__empty ct-muted" }, t("grid.empty")) : null),
      drawn: (first, last) => {
        o.drawn(first, last);
        // Rows have one height, so the list is as tall as it will be once the view is ready.
        if (this.keeper?.restore(o.ready())) this.win.schedule();
      },
    });
    this.el = this.win.scroller;
    if (o.keepsScroll) this.keeper = scrollKeeper(this.el);
    this.el.classList.add("ct-record-list");
    this.win.rows.addEventListener("click", (e) => {
      const target = /** @type {Element} */ (e.target);
      const more = target.closest("[data-row-menu]");
      const moreRow = /** @type {HTMLElement | null} */ (more?.closest("[data-id]") ?? null);
      if (more && moreRow && o.onMenu) {
        o.onMenu(Number(moreRow.dataset.id), { anchor: more });
        return;
      }
      if (o.onMenu && justLongPressed()) return;
      if (target.closest("a, button, input")) return;
      const row = /** @type {HTMLElement | null} */ (target.closest("[data-id]"));
      if (row) o.onClick(Number(row.dataset.id), /** @type {MouseEvent} */ (e));
    });
    const onMenu = o.onMenu;
    if (onMenu) {
      const rowOf = (/** @type {Event} */ e) => /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-id]"));
      this.win.rows.addEventListener("contextmenu", (e) => {
        const row = rowOf(e);
        if (!row || /** @type {Element} */ (e.target).closest("input, textarea, select")) return;
        e.preventDefault();
        if (!contextMenuTaken()) onMenu(Number(row.dataset.id), { point: { x: e.clientX, y: e.clientY } });
      });
      this.win.rows.addEventListener("pointerdown", (e) => {
        const row = rowOf(e);
        if (row && !/** @type {Element} */ (e.target).closest("a, button, input")) watchLongPress(e, (x, y) => onMenu(Number(row.dataset.id), { point: { x, y } }));
      });
    }
    this.win.rows.addEventListener("keydown", (e) => {
      const row = /** @type {HTMLElement} */ (e.target);
      if (onMenu && row.dataset.id !== undefined && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) {
        e.preventDefault();
        e.stopPropagation();
        openedByKey();
        onMenu(Number(row.dataset.id), { anchor: row });
        return;
      }
      if (e.key !== "Enter" && e.key !== " ") return;
      if (row.dataset.id === undefined) return;
      e.preventDefault();
      o.onClick(Number(row.dataset.id), e);
    });
  }
}
