// "Move to Trash" for the grid's row menu, the batch bar and the record page (ADR-0077): one bulk request, then a
// toast that tells what went along and offers Undo. No confirm: the Trash and Undo bring everything back.

import { t } from "../../i18n/index.js";
import { ApiError, api, errorMessageKey } from "../../lib/api.js";
import { refusedAt } from "../../lib/bulk-edit.js";
import { MAX_BULK, movedText } from "../../lib/trash.js";
import { showError, showMessage, showUndo } from "../../ui/toast.js";

/** @typedef {import("../../lib/schema.js").EntityType} EntityType */

/** Records being moved now, by type, so a second press does not send them again. */
const moving = new Set();

/**
 * Moves records to the Trash in one request (ADR-0076); the toast tells what went along and offers Undo. A refusal
 * (nothing was moved then) is shown with the server's reason.
 * @param {EntityType} type
 * @param {number[]} ids
 * @param {{ name?: string | null, onUndone?: () => void }} [o]
 * @returns {Promise<boolean>} whether the records were moved
 */
export async function moveToTrash(type, ids, o = {}) {
  const key = `${type.key}:${[...ids].sort((a, b) => a - b).join(",")}`;
  if (moving.has(key) || !ids.length) return false;
  if (ids.length > MAX_BULK) {
    showError(t("batch.tooMany", { max: MAX_BULK }));
    return false;
  }
  moving.add(key);
  // A large selection takes a moment: the toast says it is under way until the answer replaces it.
  const slow = setTimeout(() => showMessage(t("trash.moving", { count: ids.length }), 0), 300);
  try {
    const res = await api("POST", "/bulk/delete", { type: type.key, ids, expectedCount: ids.length });
    clearTimeout(slow);
    const tx = res.tx;
    if (tx === null || tx === undefined || !res.changed) showMessage(t("trash.nothingMoved"));
    else
      showUndo(movedText(res, type, o.name ?? null), async () => {
        await api("POST", "/undo", { tx });
        o.onUndone?.();
      });
    return true;
  } catch (e) {
    clearTimeout(slow);
    showError(trashErrorText(e));
    return false;
  } finally {
    moving.delete(key);
  }
}

/**
 * A refused Move to Trash or restore, with the server's reason: which record, and why (no delete right on a task that
 * goes along, a parent still in the Trash, a value taken since).
 * @param {unknown} e
 */
export function trashErrorText(e) {
  // The write path's own words say what to do; the generic text for a conflict ("changed by someone else") would not.
  if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.message) {
    const at = refusedAt(e.message);
    return t("trash.refusedBecause", { reason: at ? at.reason : e.message });
  }
  return t(errorMessageKey(e));
}
