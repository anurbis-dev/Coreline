// Saving one field of one record, with the version the reader has, and offering to undo it. A failed save is shown by
// the caller's error handler; the realtime view brings the current value either way.

import { t } from "../i18n/index.js";
import { showError, showMessage, showUndo } from "../ui/toast.js";
import { ApiError, api } from "./api.js";
import { choicesOf, loadSchema } from "./schema.js";
import { askTimeLog, asksForTime } from "./time-log.js";
import { loadUiSettings } from "./ui-settings.js";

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
  // Submitting work (a status of `tasks.model.timeLogs.askOn`) asks for the time spent first (ADR-0059). The setting
  // is held already; other saves do not wait for anything.
  const settings = await loadUiSettings().catch(() => /** @type {Record<string, unknown>} */ ({}));
  const model = /** @type {import("./time-log.js").TasksModel | null} */ (settings['tasks.model'] ?? null);
  const tl = asksForTime(model, record, field.key, value);
  if (tl && model) {
    /** @type {import("./schema.js").Schema | null} */
    let schema = null;
    try {
      schema = await loadSchema(record.projectId);
    } catch {
      // Without the schema the question is still asked, with the status as stored.
    }
    // Where time logs are off (a project that has not switched the type on), the status is saved without asking.
    if (schema?.entityTypes.find((x) => x.key === tl.type)?.enabled !== false) {
      const label = (schema && choicesOf(schema, field).find((c) => c.key === value)?.label) ?? String(value);
      return askTimeLog(record, tl, model.type, label, (log) => saveFromDialog(record, field, value, log, onSaved));
    }
  }
  const before = record.fields[field.key] ?? null;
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
 * The status change from the time dialog, with its time log when one was given, in one batch (ADR-0059); undo takes
 * back both, by the batch's transaction (ADR-0017). The dialog may have been open a while: the record's current version
 * is read just before, so a change to another field meanwhile is not a conflict. Throws for the dialog to show.
 * @param {RecordData} record
 * @param {Field} field
 * @param {unknown} value
 * @param {object | null} log the time log's create operation
 * @param {(record: RecordData) => void} [onSaved]
 */
async function saveFromDialog(record, field, value, log, onSaved) {
  const current = (await api("POST", "/query", { type: record.type, filter: { field: "id", op: "is", value: record.id }, limit: 1 })).records?.[0];
  if (!current) throw new ApiError(409, "conflict", "the record is gone");
  const res = await api("POST", "/batch", {
    ops: [{ op: "update", type: record.type, id: record.id, version: current.version, fields: { [field.key]: value } }, ...(log ? [log] : [])],
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const saved = res.records?.[0];
  if (saved) onSaved?.(saved);
  const tx = res.seq?.first;
  showUndo(t(log ? "timeLog.saved" : "undo.fieldChanged", { field: field.label }), async () => {
    if (tx === undefined || tx === null) return;
    await api("POST", "/undo", { tx });
    // The record as it is after the undo, shown at once (the delta follows).
    const back = (await api("POST", "/query", { type: record.type, filter: { field: "id", op: "is", value: record.id }, limit: 1 })).records?.[0];
    if (back) onSaved?.(back);
  });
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
    await saveBulkChanges(type, ids, set);
    return true;
  } catch (e) {
    showError(saveErrorText(e));
    return false;
  }
}

/**
 * Sets and computes fields on many records in one journal transaction (ADR-0017); the toast offers to undo it. Throws
 * when the server refuses, for the caller to show (nothing was written then).
 * @param {string} type
 * @param {number[]} ids
 * @param {Record<string, unknown>} set
 * @param {Record<string, object>} [compute] changes from each record's value: `{ add }`, `{ append }`, `{ remove }`
 */
export async function saveBulkChanges(type, ids, set, compute = {}) {
  const body = { type, ids, expectedCount: ids.length, ...(Object.keys(set).length ? { set } : {}), ...(Object.keys(compute).length ? { compute } : {}) };
  const { tx, changed } = await api("POST", "/bulk/update", body);
  // Nothing changed (every record already had the value): there is no transaction to undo.
  if (tx === null || tx === undefined || !changed) showMessage(t("undo.nothingChanged"));
  else showUndo(t("undo.bulkChanged", { count: changed }), () => api("POST", "/undo", { tx }));
}

/**
 * Writes versioned updates as one batch: one journal transaction, so the toast's undo takes all of them back
 * (ADR-0017). A record changed by someone meanwhile refuses the whole batch (409); the realtime view shows its value.
 * @param {object[]} ops `/api/batch` operations, each with the version it was made against
 * @param {string} message the toast's text on success
 * @returns {Promise<RecordData[] | null>} the saved records, or null when the batch was refused
 */
export async function saveBatch(ops, message) {
  try {
    const res = await api("POST", "/batch", { ops, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const tx = res.seq?.first;
    if (tx === null || tx === undefined) showMessage(message);
    else showUndo(message, () => api("POST", "/undo", { tx }));
    return res.records ?? [];
  } catch (e) {
    showError(saveErrorText(e));
    return null;
  }
}
