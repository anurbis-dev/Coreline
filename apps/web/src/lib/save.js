// Saving one field of one record, with the version the reader has, and offering to undo it. A failed save is shown by
// the caller's error handler; the realtime view brings the current value either way.

import { t } from "../i18n/index.js";
import { showError, showMessage, showUndo } from "../ui/toast.js";
import { ApiError, api } from "./api.js";
import { choicesOf, loadSchema } from "./schema.js";
import { askTimeLog, CANCELLED } from "./time-log.js";

/**
 * @typedef {import("./live-view.js").RecordData} RecordData
 * @typedef {import("./schema.js").Field} Field
 */

/**
 * @param {string} type
 * @param {number} id
 * @param {number} version
 * @param {Record<string, unknown>} fields
 * @returns {Promise<RecordData | undefined>}
 */
async function update(type, id, version, fields) {
  const { records } = await api("POST", "/batch", { ops: [{ op: "update", type, id, version, fields }] });
  return records?.[0];
}

/** @param {unknown} e */
function saveErrorText(e) {
  if (e instanceof ApiError && e.status === 409) return t("grid.conflict");
  if (e instanceof ApiError && e.status === 403) return t("grid.forbidden");
  return e;
}

/**
 * Saves a value; afterwards the toast offers to put the old value back.
 * @param {RecordData} record
 * @param {Field} field
 * @param {unknown} value
 * @param {(record: RecordData) => void} [onSaved] gets the new record at once, before the delta arrives
 * @returns {Promise<boolean>} whether the change was saved
 */
export async function saveField(record, field, value, onSaved) {
  const before = record.fields[field.key] ?? null;
  // Submitting work (a status of `tasks.model.timeLogs.askOn`) asks for the time spent first (ADR-0059).
  let log = null;
  try {
    const label = choicesOf(await loadSchema(record.projectId), field).find((c) => c.key === value)?.label ?? String(value);
    log = await askTimeLog(record, field.key, value, label);
  } catch {
    // Without the settings or the schema the change is saved as asked, without the question.
  }
  if (log === CANCELLED) return false;
  if (log) return saveWithLog(record, field, value, log, onSaved);
  try {
    const saved = await update(record.type, record.id, record.version, { [field.key]: value });
    if (saved) onSaved?.(saved);
    showUndo(t("undo.fieldChanged", { field: field.label }), async () => {
      // Written with the version just saved, so a newer change by someone else is not overwritten.
      const undone = saved ? await update(record.type, record.id, saved.version, { [field.key]: before }) : undefined;
      if (undone) onSaved?.(undone);
    });
    return true;
  } catch (e) {
    showError(saveErrorText(e));
    return false;
  }
}

/**
 * The change and its time log in one batch (ADR-0059); undo takes back both, by the batch's transaction (ADR-0017).
 * @param {RecordData} record
 * @param {Field} field
 * @param {unknown} value
 * @param {object} log the time log's create operation
 * @param {(record: RecordData) => void} [onSaved]
 */
async function saveWithLog(record, field, value, log, onSaved) {
  try {
    const res = await api("POST", "/batch", {
      ops: [{ op: "update", type: record.type, id: record.id, version: record.version, fields: { [field.key]: value } }, log],
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    const saved = res.records?.[0];
    if (saved) onSaved?.(saved);
    const tx = res.seq?.first;
    showUndo(t("timeLog.saved", { field: field.label }), async () => {
      if (tx !== undefined && tx !== null) await api("POST", "/undo", { tx });
    });
    return true;
  } catch (e) {
    showError(saveErrorText(e));
    return false;
  }
}

/**
 * Sets fields on many records in one journal transaction (ADR-0017); the toast offers to undo the transaction.
 * @param {string} type
 * @param {number[]} ids
 * @param {Record<string, unknown>} set
 * @returns {Promise<boolean>}
 */
export async function saveBulk(type, ids, set) {
  try {
    const { tx, changed } = await api("POST", "/bulk/update", { type, ids, set, expectedCount: ids.length });
    // Nothing changed (every record already had the value): there is no transaction to undo.
    if (tx === null || tx === undefined || !changed) showMessage(t("undo.nothingChanged"));
    else showUndo(t("undo.bulkChanged", { count: changed }), () => api("POST", "/undo", { tx }));
    return true;
  } catch (e) {
    showError(saveErrorText(e));
    return false;
  }
}
