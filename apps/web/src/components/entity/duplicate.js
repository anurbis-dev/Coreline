// Duplicating records (stage p27): one request makes copies of the selected records in one journal transaction; the
// toast offers to undo it. "Duplicate with…" (ADR-0086) first asks which linked records go with them.

import { t } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import { MAX_DUPLICATE_TOTAL, RESET_GROUPS, chosenPairs, duplicateRefusal, relatedChoices } from "../../lib/duplicate.js";
import { FormError, openForm } from "../../lib/form.js";
import { showError, showMessage, showUndo } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/schema.js").EntityType} EntityType
 * @typedef {import("../../lib/duplicate.js").RelatedPair} RelatedPair
 * @typedef {{ with?: Array<{ type: string, link: string }>, keepLinks?: boolean, reset?: string[], total?: number }} DuplicateOptions
 */

/** A wait shorter than this shows no "Duplicating…" notice (docs/ui-states.md, no flicker). */
const NOTICE_AFTER = 300;

/**
 * Duplicates the records and offers to undo. While a long request runs a notice says so; a refusal is shown, and
 * nothing was created then.
 * @param {EntityType} type
 * @param {number[]} ids
 * @param {Map<number, string>} names the records' names, for a refusal
 * @param {DuplicateOptions} [options] related records and how they are copied (ADR-0086)
 * @param {EntityType[]} [types] the schema's types, to name a refused related record
 * @returns {Promise<number[] | null>} the copies' ids in the order of `ids`, or null when refused
 */
export async function duplicateRecords(type, ids, names, options = {}, types = []) {
  const total = options.total ?? ids.length;
  const notice = setTimeout(() => showMessage(t("duplicate.running", { count: total }), 0), NOTICE_AFTER);
  try {
    const extra = { ...(options.with ? { with: options.with } : {}), ...(options.keepLinks === false ? { keepLinks: false } : {}), ...(options.reset?.length ? { reset: options.reset } : {}) };
    const res = /** @type {{ tx: number | null, ids: number[], related?: Record<string, number> }} */ (
      await api("POST", "/bulk/duplicate", { type: type.key, ids, expectedCount: ids.length, suffix: t("duplicate.suffix"), numbered: t("duplicate.numbered"), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...extra })
    );
    clearTimeout(notice);
    const made = Object.values(res.related ?? {}).reduce((n, c) => n + c, 0);
    const label = made ? t("duplicate.doneWith", { count: res.ids.length, related: made }) : t("duplicate.done", { count: res.ids.length });
    const tx = res.tx;
    if (tx === null) showMessage(label);
    else showUndo(label, () => api("POST", "/undo", { tx }));
    return res.ids;
  } catch (e) {
    clearTimeout(notice);
    showError(duplicateRefusal(ids, names, type.fields, e, types));
    return null;
  }
}

/**
 * "Duplicate with…" (ADR-0086): reads what is linked under the records, asks which of it to copy, whether links among
 * the copies are kept and which fields start afresh, then duplicates. Nothing to copy with them is said as such.
 * @param {{ entityTypes: EntityType[] }} schema
 * @param {EntityType} type
 * @param {number[]} ids
 * @param {Map<number, string>} names
 * @returns {Promise<number[] | null>} the copies' ids, or null when cancelled or refused
 */
export async function duplicateWithRelated(schema, type, ids, names) {
  const notice = setTimeout(() => showMessage(t("duplicate.reading"), 0), NOTICE_AFTER);
  /** @type {RelatedPair[]} */
  let related;
  try {
    related = /** @type {{ related: RelatedPair[] }} */ (await api("POST", "/bulk/duplicate/related", { type: type.key, ids })).related;
  } catch (e) {
    clearTimeout(notice);
    showError(e);
    return null;
  }
  clearTimeout(notice);
  const choices = relatedChoices(schema, related);
  if (!choices.length) {
    showMessage(t("duplicate.nothingRelated", { count: ids.length }));
    return null;
  }
  const one = ids.length === 1 ? names.get(ids[0] ?? 0) : undefined;
  /** @type {DuplicateOptions | null} */
  let options = null;
  const done = await openForm({
    title: one ? t("duplicate.withTitleOne", { name: one }) : t("duplicate.withTitle", { count: ids.length }),
    submitLabel: t("duplicate.actionOne"),
    fields: [
      { key: "with", label: t("duplicate.withLabel"), type: "checks", options: choices.map((c) => ({ value: c.value, label: c.label })), value: choices.filter((c) => c.suggested || choices.length === 1).map((c) => c.value) },
      { key: "keepLinks", label: t("duplicate.keepLinks"), type: "checkbox", value: true, hint: t("duplicate.keepLinksHint") },
      { key: "reset", label: t("duplicate.resetLabel"), type: "checks", options: RESET_GROUPS.map((g) => ({ value: g, label: t(`duplicate.reset.${g}`) })), value: [], hint: t("duplicate.resetHint") },
    ],
    submit: async (values) => {
      const picked = chosenPairs(/** @type {string[]} */ (values.with), related, ids.length);
      if (picked.total > MAX_DUPLICATE_TOTAL) throw new FormError(t("duplicate.tooManyRelated", { total: picked.total, max: MAX_DUPLICATE_TOTAL }));
      options = { with: picked.with, keepLinks: Boolean(values.keepLinks), reset: /** @type {string[]} */ (values.reset), total: picked.total };
    },
  });
  // The dialog closes at once; the copy runs under the page's notice and ends in a toast with Undo, as a plain one does.
  if (!done || !options) return null;
  return duplicateRecords(type, ids, names, options, schema.entityTypes);
}
