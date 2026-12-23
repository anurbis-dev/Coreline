// "N of M records would be refused" (ADR-0085): after a bulk write was refused, the dry run's list of every refused
// record, with its field and reason, and an explicit choice: apply to the others only, or cancel. Nothing has been
// written when it opens; a record's name jumps to it (or opens it in a new tab when the caller gives no jump).

import { t } from "../../i18n/index.js";
import { h, render } from "../../lib/dom.js";
import { FormError, errorText } from "../../lib/form.js";

/** Reasons whose label says it all: the server's detail is not shown under them. */
const PLAIN_CODES = new Set(["forbidden", "not_found", "deleted", "conflict"]);

/**
 * @typedef {import("../../lib/refusals.js").RefusalSummary} RefusalSummary
 * @typedef {{
 *   summary: RefusalSummary,
 *   count: number,
 *   name: (id: number) => string,
 *   fieldLabel: (key: string) => string,
 *   href?: (id: number) => string | null,
 *   jump?: (id: number, field: string | null) => void,
 *   apply: (ids: number[]) => Promise<unknown>,
 * }} ReviewOptions
 */

/**
 * Shows the review. Resolves "applied" once the others were written, "cancelled" when closed without applying, or
 * "jumped" when a record's name was chosen (the dialog closes; nothing written).
 * @param {ReviewOptions} o
 * @returns {Promise<"applied" | "cancelled" | "jumped">}
 */
export function openRefusalReview(o) {
  const { summary, count } = o;
  const allowed = summary.allowed;
  /** @type {"applied" | "cancelled" | "jumped"} */
  let outcome = "cancelled";
  // While the others are written the review stays to the end (docs/ui-states.md rule 4): names do nothing, and a
  // close by Escape (the browser lets a page refuse only one per user action) opens it again.
  let applying = false;
  const title = t("refusals.title", { count: summary.total, total: count });
  const dialog = h("dialog", { class: "ct-dialog ct-dialog--fit ct-refusals", "aria-label": title });
  const error = h("p", { class: "ct-form__error", role: "alert" });
  const items = summary.refused.map((r) => {
    const href = o.href?.(r.id) ?? null;
    const name = o.name(r.id) || `#${r.id}`;
    const link = h(
      "a",
      {
        class: "ct-refusals__name",
        href: href ?? "#",
        ...(o.jump ? {} : { target: "_blank", rel: "noopener" }),
        onclick: (/** @type {Event} */ ev) => {
          const e = /** @type {MouseEvent} */ (ev);
          if (applying) {
            e.preventDefault();
            return;
          }
          if (!o.jump) {
            if (!href) e.preventDefault();
            return;
          }
          // A plain click jumps in the page; Ctrl/Cmd or the middle button still open the record's own page.
          if (href && (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0)) return;
          e.preventDefault();
          outcome = "jumped";
          dialog.close();
          o.jump(r.id, r.field);
        },
      },
      name,
    );
    return h(
      "li",
      { class: "ct-refusals__item" },
      link,
      r.field ? h("span", { class: "ct-refusals__field" }, o.fieldLabel(r.field)) : null,
      h("span", { class: "ct-refusals__reason" }, t(`refusals.code.${r.code}`)),
      // The server's words add to the label only where they name the value or the rule (in English: a detail).
      r.message && !PLAIN_CODES.has(r.code) ? h("span", { class: "ct-refusals__detail ct-muted" }, r.message) : null,
    );
  });
  const more = summary.total - summary.refused.length;
  const apply = h("button", { type: "submit", class: "ct-button ct-button--primary", hidden: !allowed.length }, t("refusals.apply", { count: allowed.length }));
  const cancel = h("button", { type: "button", class: "ct-button", onclick: () => dialog.close() }, t("dialog.cancel"));
  render(
    dialog,
    h(
      "form",
      {
        class: "ct-dialog__form",
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          if (!allowed.length || apply.disabled) return;
          applying = true;
          apply.disabled = true;
          cancel.disabled = true;
          error.textContent = "";
          apply.textContent = t("refusals.applying", { count: allowed.length });
          try {
            await o.apply(allowed);
            outcome = "applied";
            applying = false;
            dialog.close();
          } catch (err) {
            // Still open, nothing written: the write is all or nothing.
            error.textContent = err instanceof FormError ? err.message : t("refusals.applyFailed", { reason: errorText(err) });
            apply.textContent = t("refusals.apply", { count: allowed.length });
          } finally {
            applying = false;
            apply.disabled = false;
            cancel.disabled = false;
          }
        },
      },
      h("h2", { class: "ct-dialog__title" }, title),
      h(
        "div",
        { class: "ct-dialog__body ct-form" },
        h("p", { class: "ct-form__note" }, allowed.length ? t("refusals.note", { count: allowed.length }) : t("refusals.noneAllowed")),
        h("ul", { class: "ct-refusals__list", "aria-label": t("refusals.listLabel") }, items),
        more > 0 ? h("p", { class: "ct-form__hint ct-muted" }, t("refusals.more", { count: more })) : null,
        error,
      ),
      h("div", { class: "ct-dialog__actions" }, h("span", { class: "ct-dialog__spacer" }), cancel, apply),
    ),
  );
  dialog.addEventListener("cancel", (e) => {
    if (applying) e.preventDefault();
  });
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      if (applying) {
        dialog.showModal();
        return;
      }
      dialog.remove();
      resolve(outcome);
    });
    document.body.append(dialog);
    dialog.showModal();
    /** @type {HTMLElement} */ (allowed.length ? apply : cancel).focus();
  });
}
