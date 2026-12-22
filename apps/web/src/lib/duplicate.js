// Duplicating records (stage p27): who may, the limit, and why the server refused. The action itself is
// `components/entity/duplicate.js`; what a copy takes is decided by the server (`data/duplicate.ts`).

import { t } from "../i18n/index.js";
import { ApiError } from "./api.js";
import { refusedAt } from "./bulk-edit.js";
import { errorText } from "./form.js";

/**
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 */

/** The most records duplicated at once (the server's `MAX_DUPLICATE`). */
export const MAX_DUPLICATE = 1000;

/**
 * Whether the reader may duplicate records of the type: they may create its records, and it is not the project type
 * (a project copies its settings from another when it is created).
 * @param {EntityType} type
 */
export function canDuplicate(type) {
  return type.creatable === true && type.key !== "project";
}

/**
 * Why the server refused the copies, naming the record whose copy it stopped at (`operation N` is the N-th id) and the
 * field when it named one. Nothing was created in any case.
 * @param {number[]} ids
 * @param {Map<number, string>} names the records' names as the person saw them
 * @param {Field[]} fields the type's fields, for the field's label
 * @param {unknown} e
 */
export function duplicateRefusal(ids, names, fields, e) {
  if (!(e instanceof ApiError)) return errorText(e);
  if (e.status === 403) return t("duplicate.forbidden");
  const details = /** @type {{ missing?: unknown } | undefined} */ (e.details);
  if (e.status === 409 && Array.isArray(details?.missing)) return t("duplicate.gone", { count: details.missing.length });
  if (e.status === 409) return t("duplicate.selectionChanged");
  const notCopied = /** @type {{ notCopied?: unknown } | undefined} */ (e.details)?.notCopied;
  if (typeof notCopied === "string") return t("duplicate.notCopied", { field: fields.find((f) => f.key === notCopied)?.label ?? notCopied });
  const at = refusedAt(e.message);
  if (!at) return errorText(e);
  const id = ids[at.index];
  const record = id === undefined ? "" : (names.get(id) ?? `#${id}`);
  const label = at.field ? (fields.find((f) => f.key === at.field)?.label ?? at.field) : null;
  return label ? t("duplicate.refusedField", { record, field: label, reason: at.reason }) : t("duplicate.refused", { record, reason: at.reason });
}
