// Time logs on submit (ADR-0059, plan B6): when a task's status is set to one of `tasks.model.timeLogs.askOn`, the
// person is asked for the time spent, and the log is created in the same batch as the status change. Everything the
// client needs to know comes from the setting; no type or field is named here.

import { t } from "../i18n/index.js";
import { errorText, FormError, openForm } from "./form.js";

/**
 * @typedef {{ type: string, task: string, person: string, date: string, duration: string, description?: string | null, askOn: string[] }} TimeLogs
 * @typedef {{ type: string, status: string | null, timeLogs?: TimeLogs | null }} TasksModel
 */

/** More than this in one log is refused: a day's work is logged per day. */
export const MAX_SECONDS = 24 * 3600;

/**
 * Seconds from what people type: "1h30m", "1h30", "1:30", "1.5h", "45m", "90s", or a plain number of minutes; null
 * for an empty text.
 * @param {string} text
 * @returns {number | null}
 * @throws {Error} when the text is not a duration from one minute to a day
 */
export function parseDuration(text) {
  const s = text.trim().toLowerCase().replace(/,/g, ".");
  if (!s) return null;
  /** @type {number} */
  let seconds = NaN;
  const clock = /^(\d+):([0-5]\d)$/.exec(s);
  const units = /^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+(?:\.\d+)?)\s*(m|min)?)?\s*(?:(\d+)\s*s)?$/.exec(s);
  // A bare number is minutes: what people type when asked how long something took.
  const onlySeconds = /^(\d+)\s*s$/.exec(s);
  if (/^\d+(?:\.\d+)?$/.test(s)) seconds = Number(s) * 60;
  else if (onlySeconds) seconds = Number(onlySeconds[1]);
  else if (clock) seconds = Number(clock[1]) * 3600 + Number(clock[2]) * 60;
  else if (units && (units[1] || units[2] || units[4])) {
    // "1h30": minutes after hours need no unit.
    seconds = Number(units[1] ?? 0) * 3600 + Number(units[2] ?? 0) * 60 + Number(units[4] ?? 0);
  }
  if (!Number.isFinite(seconds) || seconds < 60 || seconds > MAX_SECONDS) throw new Error("not a duration");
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

/**
 * Asks for the time spent (a dialog: the time, an optional note) and saves through `save`, inside the dialog: it stays
 * open while saving, and a refused save shows its error there with what was typed kept. An empty time saves the
 * change without a log. Resolves true when saved, false when cancelled (nothing changes then).
 * @param {{ type: string, id: number, projectId: number | null }} record
 * @param {TimeLogs} tl
 * @param {string} taskType
 * @param {string} statusLabel the new status as shown
 * @param {(log: object | null) => Promise<void>} save
 * @returns {Promise<boolean>}
 */
export function askTimeLog(record, tl, taskType, statusLabel, save) {
  return openForm({
    title: t("timeLog.title"),
    submitLabel: t("timeLog.save", { status: statusLabel }),
    fields: [
      { key: "time", label: t("timeLog.time"), hint: t("timeLog.timeHint"), type: "text", placeholder: t("timeLog.timePlaceholder") },
      ...(tl.description ? [{ key: "note", label: t("timeLog.note"), type: /** @type {"text"} */ ("text") }] : []),
    ],
    submit: async (values) => {
      let seconds;
      try {
        seconds = parseDuration(String(values.time ?? ""));
      } catch {
        throw new FormError(t("timeLog.invalid"));
      }
      try {
        await save(seconds === null ? null : timeLogOp(tl, record, taskType, seconds, String(values.note ?? "")));
      } catch (e) {
        throw new FormError(errorText(e));
      }
    },
  });
}
