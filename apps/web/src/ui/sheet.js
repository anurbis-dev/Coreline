// A window that covers the phone's screen, closed by pulling its top handle down (with some inertia), Escape, or the
// close button. Pulling works anywhere on the handle only, so the content inside scrolls normally.

import { t } from "../i18n/index.js";
import { h } from "../lib/dom.js";
import { onNavigate } from "../lib/router.js";
import { icon } from "./icons.js";

/** The open sheets; a sheet belongs to the page it was opened on, so moving to another page closes it. @type {Set<HTMLDialogElement>} */
const open = new Set();
onNavigate(() => {
  for (const dialog of open) dialog.close();
});

/**
 * @param {{ content: HTMLElement, label: string, onClose?: () => void }} o
 * @returns {{ close: () => void }}
 */
export function openSheet(o) {
  const dialog = h("dialog", { class: "ct-sheet", "aria-label": o.label });
  const close = () => dialog.close();
  const handle = h("div", { class: "ct-sheet__handle", "data-no-pan": "" }, h("span", { class: "ct-sheet__bar", "aria-hidden": "true" }));
  let startY = 0;
  let startTime = 0;
  let dragging = false;
  handle.addEventListener("pointerdown", (e) => {
    dragging = true;
    startY = e.clientY;
    startTime = performance.now();
    handle.setPointerCapture(e.pointerId);
    dialog.style.transition = "none";
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dy = Math.max(0, e.clientY - startY);
    dialog.style.transform = `translateY(${dy}px)`;
    dialog.style.opacity = String(Math.max(0.35, 1 - dy / 600));
  });
  const finish = (/** @type {PointerEvent} */ e) => {
    if (!dragging) return;
    dragging = false;
    const dy = e.clientY - startY;
    const speed = dy / Math.max(1, performance.now() - startTime);
    dialog.style.transition = "";
    if (dy > 120 || (speed > 0.6 && dy > 20)) {
      dialog.style.transform = "translateY(100%)";
      dialog.style.opacity = "0";
      setTimeout(close, 160);
    } else {
      dialog.style.transform = "";
      dialog.style.opacity = "";
    }
  };
  handle.addEventListener("pointerup", finish);
  handle.addEventListener("pointercancel", finish);
  dialog.append(
    h("div", { class: "ct-sheet__top" }, handle, h("button", { type: "button", class: "ct-tool ct-sheet__close", "aria-label": t("nav.close"), title: t("nav.close"), onclick: close }, icon("x"))),
    h("div", { class: "ct-sheet__body" }, o.content),
  );
  dialog.addEventListener("close", () => {
    open.delete(dialog);
    dialog.remove();
    o.onClose?.();
  });
  document.body.append(dialog);
  open.add(dialog);
  dialog.showModal();
  return { close };
}
