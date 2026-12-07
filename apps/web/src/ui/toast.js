// One message at the top of the window. An undo offer stays until it is used or closed; a new one replaces it.

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { errorText } from "../lib/form.js";
import { onNavigate } from "../lib/router.js";
import { icon } from "./icons.js";

/** @type {HTMLElement | null} */
let box = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;

function ensureBox() {
  if (!box) {
    box = h("div", { class: "ct-toast", role: "status", hidden: true });
    document.body.append(box);
  }
  return box;
}

/** Hides the current message. */
export function hideToast() {
  clearTimeout(timer);
  if (box) box.hidden = true;
}

/**
 * Offers to undo what was just done.
 * @param {string} label what was done
 * @param {() => Promise<unknown>} undo
 */
export function showUndo(label, undo) {
  const el = ensureBox();
  clearTimeout(timer);
  const undoButton = h(
    "button",
    {
      type: "button",
      class: "ct-toast__action",
      onclick: async () => {
        undoButton.disabled = true;
        try {
          await undo();
          hideToast();
        } catch (e) {
          showError(e);
        }
      },
    },
    icon("undo", { size: 12 }),
    t("undo.action"),
  );
  render(el, h("span", { class: "ct-toast__text" }, label), undoButton, h("button", { type: "button", class: "ct-toast__close", title: t("nav.close"), "aria-label": t("nav.close"), onclick: hideToast }, icon("x")));
  el.classList.remove("ct-toast--error");
  el.hidden = false;
}

/**
 * Shows a failed call for a few seconds.
 * @param {unknown} e an error, or the text to show
 */
export function showError(e) {
  const el = ensureBox();
  clearTimeout(timer);
  render(el, h("span", { class: "ct-toast__text" }, typeof e === "string" ? e : errorText(e)), h("button", { type: "button", class: "ct-toast__close", title: t("nav.close"), "aria-label": t("nav.close"), onclick: hideToast }, icon("x")));
  el.classList.add("ct-toast--error");
  el.hidden = false;
  timer = setTimeout(hideToast, 8000);
}

/**
 * Shows a short notice for a few seconds.
 * @param {string} text
 * @param {number} [ms] how long it stays; 0 keeps it until the next notice or a close
 */
export function showMessage(text, ms = 4000) {
  const el = ensureBox();
  clearTimeout(timer);
  render(el, h("span", { class: "ct-toast__text" }, text), h("button", { type: "button", class: "ct-toast__close", title: t("nav.close"), "aria-label": t("nav.close"), onclick: hideToast }, icon("x")));
  el.classList.remove("ct-toast--error");
  el.hidden = false;
  if (ms > 0) timer = setTimeout(hideToast, ms);
}

// An error about a page that is gone would only confuse; an undo offer stays, as the prototype asks.
onNavigate(() => {
  if (box?.classList.contains("ct-toast--error")) hideToast();
});
