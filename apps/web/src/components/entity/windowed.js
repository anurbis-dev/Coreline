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
   * @param {{ count: () => number, height: () => number, perRow?: () => number, draw: (first: number, last: number) => Node[], empty?: () => Node | null, drawn?: (first: number, last: number) => void }} o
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

  cancel() {
    cancelAnimationFrame(this.frame);
  }

  /** The list's rows for what is in view: items per row (cards) count as one row. */
  draw() {
    const { o } = this;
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
    render(this.rows, o.draw(first, last));
    o.drawn?.(first, last);
  }

  /** @param {number} index */
  scrollToRow(index) {
    const height = this.o.height();
    const y = index * height;
    if (y < this.scroller.scrollTop) this.scroller.scrollTop = y;
    else if (y + height > this.scroller.scrollTop + this.scroller.clientHeight - this.headHeight()) this.scroller.scrollTop = y + height - this.scroller.clientHeight + this.headHeight();
  }
}
