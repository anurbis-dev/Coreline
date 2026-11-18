// A handle between two panes. Dragging or the arrow keys change the width of the fixed pane.

import { h } from "../lib/dom.js";

/**
 * @param {{ label: string, get: () => number, set: (width: number) => void, done?: () => void, min?: number, max?: number, invert?: boolean }} o
 *   `invert` for a pane on the right, which grows as the handle moves left
 * @returns {HTMLElement}
 */
export function splitResizer(o) {
  const min = o.min ?? 240;
  const max = o.max ?? 680;
  const clamp = (/** @type {number} */ w) => Math.max(min, Math.min(max, w));
  const el = h("div", {
    class: "ct-split",
    role: "separator",
    "aria-orientation": "vertical",
    "aria-label": o.label,
    tabindex: "0",
    "data-no-pan": "",
    onkeydown: (e) => {
      const key = /** @type {KeyboardEvent} */ (e).key;
      if (key !== "ArrowLeft" && key !== "ArrowRight") return;
      e.preventDefault();
      const step = (key === "ArrowRight" ? 16 : -16) * (o.invert ? -1 : 1);
      o.set(clamp(o.get() + step));
      o.done?.();
    },
  });
  el.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const start = o.get();
    const move = (/** @type {PointerEvent} */ ev) => o.set(clamp(start + (ev.clientX - startX) * (o.invert ? -1 : 1)));
    el.addEventListener("pointermove", move);
    el.addEventListener(
      "pointerup",
      () => {
        el.removeEventListener("pointermove", move);
        o.done?.();
      },
      { once: true },
    );
  });
  return el;
}
