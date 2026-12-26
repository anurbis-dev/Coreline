// A scrolling list that draws only the rows near the viewport (ADR-0026). The table, the record list and My Tasks use it.

import { h, render } from "../../lib/dom.js";

/** Rows drawn above and below the viewport. */
const MARGIN = 10;

export class Windowed {
  scroller = h("div", { class: "ct-window" });
  spacer = h("div", { class: "ct-window__spacer" });
  rows = h("div", { class: "ct-window__rows" });
  /** Space above the rows inside the scroller, such as a sticky header. */
  headHeight = () => 0;
  frame = 0;

  /**
   * @param {{ count: () => number, height: () => number, perRow?: () => number, draw: (first: number, last: number) => Node[], empty?: () => Node | null, drawn?: (first: number, last: number) => void, paused?: () => boolean }} o
   */
  constructor(o) {
    this.o = o;
    this.spacer.append(this.rows);
    this.scroller.append(this.spacer);
    this.scroller.addEventListener("scroll", () => this.schedule(), { passive: true });
    // The first size arrives after the element is placed, and the window may change later.
    new ResizeObserver(() => this.schedule()).observe(this.scroller);
  }

  schedule() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  }

  /**
   * Scrolls item `index` into sight when it is out of it, a third of the way down.
   * @param {number} index
   * @param {boolean} [atTop] put its line first in sight, whether or not it is in sight now
   */
  reveal(index, atTop = false) {
    const height = this.o.height();
    const top = Math.floor(index / Math.max(1, this.o.perRow?.() ?? 1)) * height;
    const head = this.headHeight();
    const s = this.scroller;
    // `atTop`: its line becomes the first in sight (a rebuilt page giving back where it was).
    if (atTop) s.scrollTop = top;
    else if (top < s.scrollTop || top > s.scrollTop + s.clientHeight - head - height) s.scrollTop = Math.max(0, top - Math.round((s.clientHeight - head) / 3));
  }

  /** The list's rows for what is in view: items per row (cards) count as one row. */
  draw() {
    const { o } = this;
    if (o.paused?.()) return;
    const height = o.height();
    const perRow = Math.max(1, o.perRow?.() ?? 1);
    const count = o.count();
    const rowsTotal = Math.ceil(count / perRow);
    const top = Math.max(0, this.scroller.scrollTop - this.headHeight());
    const firstRow = Math.max(0, Math.floor(top / height) - MARGIN);
    const lastRow = Math.min(rowsTotal, Math.ceil((top + this.scroller.clientHeight) / height) + MARGIN);
    this.spacer.style.height = `${rowsTotal * height}px`;
    this.rows.style.transform = `translateY(${firstRow * height}px)`;
    if (count === 0) {
      render(this.rows, o.empty?.() ?? null);
      return;
    }
    const first = firstRow * perRow;
    const last = Math.min(count, lastRow * perRow);
    // Rows are drawn anew: a focused row (keyboard use) gets the focus back on its new element.
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && this.rows.contains(active) && active.dataset.id !== undefined ? active.dataset.id : null;
    render(this.rows, o.draw(first, last));
    if (focused !== null) /** @type {HTMLElement | null} */ (this.rows.querySelector(`[data-id="${CSS.escape(focused)}"]`))?.focus({ preventScroll: true });
    o.drawn?.(first, last);
  }
}
