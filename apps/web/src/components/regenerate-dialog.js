// The confirmation before regenerating previews (ADR-0072 amendment): it counts the files first (a dry run on the
// server, with the same permission checks), says how many and that the work runs in the background, then starts it.

import { t } from "../i18n/index.js";
import { h, render } from "../lib/dom.js";
import { errorText, FormError, openForm } from "../lib/form.js";
import { confirmText, requestRegenerate, startedText } from "../lib/regenerate.js";
import { showError, showMessage } from "../ui/toast.js";

/**
 * @typedef {import("../lib/regenerate.js").RegenerateScope} RegenerateScope
 * @typedef {import("../lib/regenerate.js").RegenerateResult} RegenerateResult
 */

/**
 * Asks, then starts the job. Resolves with the started job's result, or null when cancelled or nothing was queued.
 * @param {RegenerateScope} scope
 * @returns {Promise<RegenerateResult | null>}
 */
export async function confirmRegenerate(scope) {
  const body = h("div", { class: "ct-regenerate__count", role: "status", "aria-live": "polite" });
  /** @type {RegenerateResult | null} */
  let counted = null;
  /** @type {RegenerateResult | null} */
  let started = null;
  // A quick count shows no "Counting…" at all (docs/ui-states.md rule 9).
  const slow = setTimeout(() => {
    if (!counted) render(body, h("p", { class: "ct-muted" }, t("regenerate.counting")));
  }, 300);
  requestRegenerate(scope, true).then(
    (r) => {
      counted = r;
      render(body, confirmText(r).map((line, i) => h("p", { class: i ? "ct-muted" : "" }, line)));
    },
    (e) => render(body, h("p", { class: "ct-form__error" }, errorText(e))),
  ).finally(() => clearTimeout(slow));
  const ok = await openForm({
    title: t("regenerate.title"),
    fields: [{ key: "count", label: t("regenerate.files"), type: "custom", element: body, read: () => null, wide: true }],
    submitLabel: t("regenerate.start"),
    submit: async () => {
      if (!counted) throw new FormError(t("regenerate.counting"));
      if (!counted.queued) throw new FormError(t("regenerate.nothing"));
      started = await requestRegenerate(scope, false);
    },
  });
  clearTimeout(slow);
  if (!ok || !started) return null;
  const result = /** @type {RegenerateResult} */ (started);
  // Part of the files could not be queued: said as an error, with how many did start.
  if (result.failed) showError(startedText(result));
  else showMessage(startedText(result), 6000);
  return result.queued ? result : null;
}
