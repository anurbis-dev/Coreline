// Time logs on submit (ADR-0059, plan B6): when a task's status is set to one of `tasks.model.timeLogs.askOn`, the
// person is asked for the time spent, and the log is created in the same batch as the status change. Everything the
// client needs to know comes from the setting; no type or field is named here.

import { t } from "../i18n/index.js";
import { FormError, openForm } from "./form.js";
import { loadUiSettings } from "./ui-settings.js";

/**
 * @typedef {{ type: string, task: string, person: string, date: string, duration: string, description?: string | null, askOn: string[] }} TimeLogs
 * @typedef {{ type: string, status: string | null, timeLogs?: TimeLogs | null }} TasksModel
 */

/**
 * Seconds from "1h30m", "90m", "45s", "1.5h" or a plain number of minutes; null for an empty text.
 * @param {string} text
 * @returns {number | null}
 * @throws {Error} when the text is not a duration of at least a minute
 */
export function parseDuration(text) {
  const s = text.trim().toLowerCase();
  if (!s) return null;
  // A bare number is minutes: what people type when asked how long something took.
  const plain = /^\d+(?:[.,]\d+)?$/.test(s) ? Number(s.replace(",", ".")) * 60 : null;
  const m = plain === null ? /^(?:(\d+(?:[.,]\d+)?)\s*h)?\s*(?:(\d+(?:[.,]\d+)?)\s*m(?:in)?)?$/.exec(s) : null;
  const seconds = plain ?? (m && (m[1] || m[2]) ? Number((m[1] ?? "0").replace(",", ".")) * 3600 + Number((m[2] ?? "0").replace(",", ".")) * 60 : NaN);
  if (!Number.isFinite(seconds) || seconds < 60) throw new Error("not a duration");
  return Math.round(seconds);
}

/**
 * The time log setting when setting `field` of `record` to `value` asks for the time spent, else null.
 * @param {TasksModel | null | undefined} model
 * @param {{ type: string }} record
 * @param {string} fieldKey
 * @param {unknown} value
 * @returns {TimeLogs | null}
 */
export function asksForTime(model, record, fieldKey, value) {
  const tl = model?.timeLogs;
  if (!model || !tl || !model.status || record.type !== model.type || fieldKey !== model.status) return null;
  return typeof value === "string" && tl.askOn.includes(value) ? tl : null;
}

/**
 * The create operation of a time log for a task (person and date from the type's defaults: me, today).
 * @param {TimeLogs} tl
 * @param {{ id: number, projectId: number | null }} task
 * @param {string} taskType
 * @param {number} seconds
 * @param {string} note
 */
export function timeLogOp(tl, task, taskType, seconds, note) {
  /** @type {Record<string, unknown>} */
  const fields = { [tl.task]: { type: taskType, id: task.id }, [tl.duration]: seconds };
  if (task.projectId !== null) fields.project = { type: "project", id: task.projectId };
  if (tl.description && note.trim()) fields[tl.description] = note.trim();
  return { op: "create", type: tl.type, fields };
}

/** Asked and cancelled: the status is not changed either. */
export const CANCELLED = Symbol("cancelled");

/**
 * Asks for the time spent when this change calls for it (a dialog: the time, an optional note; empty time saves the
 * change without a log; Cancel changes nothing).
 * @param {{ type: string, id: number, projectId: number | null }} record
 * @param {string} fieldKey
 * @param {unknown} value
 * @param {string} statusLabel the new status as shown
 * @returns {Promise<object | null | typeof CANCELLED>} the create operation to add to the batch, null for none
 */
export async function askTimeLog(record, fieldKey, value, statusLabel) {
  const settings = await loadUiSettings();
  const model = /** @type {TasksModel | null} */ (settings['tasks.model'] ?? null);
  const tl = asksForTime(model, record, fieldKey, value);
  if (!tl || !model) return null;
  /** @type {object | null} */
  let op = null;
  const done = await openForm({
    title: t("timeLog.title"),
    submitLabel: t("timeLog.save", { status: statusLabel }),
    fields: [
      { key: "time", label: t("timeLog.time"), hint: t("timeLog.timeHint"), type: "text", placeholder: "1h30m" },
      ...(tl.description ? [{ key: "note", label: t("timeLog.note"), type: /** @type {"text"} */ ("text") }] : []),
    ],
    submit: async (values) => {
      let seconds;
      try {
        seconds = parseDuration(String(values.time ?? ""));
      } catch {
        throw new FormError(t("timeLog.invalid"));
      }
      op = seconds === null ? null : timeLogOp(tl, record, model.type, seconds, String(values.note ?? ""));
    },
  });
  return done ? op : CANCELLED;
}
