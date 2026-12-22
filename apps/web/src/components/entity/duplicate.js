// Duplicating records (stage p27): one request makes copies of the selected records in one journal transaction; the
// toast offers to undo it.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { duplicateRefusal } from "../../lib/duplicate.js";
import { showError, showMessage, showUndo } from "../../ui/toast.js";

/** @typedef {import("../../lib/schema.js").EntityType} EntityType */

/** A wait shorter than this shows no "Duplicating…" notice (docs/ui-states.md, no flicker). */
const NOTICE_AFTER = 300;

/**
 * Duplicates the records and offers to undo. While a long request runs a notice says so; a refusal is shown, and
 * nothing was created then.
 * @param {EntityType} type
 * @param {number[]} ids
 * @param {Map<number, string>} names the records' names, for a refusal
 * @returns {Promise<number[] | null>} the copies' ids in the order of `ids`, or null when refused
 */
export async function duplicateRecords(type, ids, names) {
  const notice = setTimeout(() => showMessage(t("duplicate.running", { count: ids.length }), 0), NOTICE_AFTER);
  try {
    const res = /** @type {{ tx: number | null, ids: number[] }} */ (
      await api("POST", "/bulk/duplicate", { type: type.key, ids, expectedCount: ids.length, suffix: t("duplicate.suffix"), numbered: t("duplicate.numbered"), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })
    );
    clearTimeout(notice);
    const label = t("duplicate.done", { count: res.ids.length });
    const tx = res.tx;
    if (tx === null) showMessage(label);
    else showUndo(label, () => api("POST", "/undo", { tx }));
    return res.ids;
  } catch (e) {
    clearTimeout(notice);
    showError(duplicateRefusal(ids, names, type.fields, e));
    return null;
  }
}
