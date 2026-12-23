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
/** The most copies one request makes, related records included (the server's `MAX_DUPLICATE_TOTAL`, ADR-0086). */
export const MAX_DUPLICATE_TOTAL = 5000;
/** Field groups the copies may take defaults for (ADR-0086). */
export const RESET_GROUPS = /** @type {const} */ (["status", "dates", "people"]);

/**
 * A related pair (ADR-0086): records of `type` under the selected ones through its single link field `link`, with how
 * many there are (`count`) and whether the server suggests it (the task model's link).
 * @typedef {{ type: string, link: string, count: number, suggested?: boolean }} RelatedPair
 */

/**
 * Whether the reader may duplicate records of the type: they may create its records, and it is not the project type
 * (a project copies its settings from another when it is created).
 * @param {EntityType} type
 */
export function canDuplicate(type) {
  return type.creatable === true && type.key !== "project";
}

/**
 * Whether records of another type may be copied with records of `type` (the server decides which, with counts):
 * a type the reader may create with a single link field they may set that may point at `type`.
 * @param {{ entityTypes: EntityType[] }} schema
 * @param {EntityType} type
 */
export function hasRelated(schema, type) {
  if (!canDuplicate(type)) return false;
  return schema.entityTypes.some((t) => t.key !== "project" && t.creatable === true && t.fields.some((f) => f.type === "entity" && !f.builtin && !f.computed && f.settable === true && (f.targets ?? f.settings?.targets ?? []).includes(type.key)));
}

/**
 * The dialog's choices: pairs with records under the selection, labelled by the type's plural name and the count; the
 * link's label is added when the type links to the selection in more than one way. Suggested pairs come first.
 * @param {{ entityTypes: EntityType[] }} schema
 * @param {RelatedPair[]} related
 * @returns {Array<{ value: string, label: string, count: number, suggested: boolean }>}
 */
export function relatedChoices(schema, related) {
  const shown = related.filter((p) => p.count > 0);
  return shown
    .map((p) => {
      const type = schema.entityTypes.find((x) => x.key === p.type);
      const name = type ? type.labelPlural || type.label : p.type;
      const link = type?.fields.find((f) => f.key === p.link)?.label ?? p.link;
      const ways = shown.filter((o) => o.type === p.type).length;
      return { value: `${p.type}.${p.link}`, label: ways > 1 ? t("duplicate.withChoiceVia", { type: name, link, count: p.count }) : t("duplicate.withChoice", { type: name, count: p.count }), count: p.count, suggested: p.suggested === true };
    })
    .sort((a, b) => Number(b.suggested) - Number(a.suggested));
}

/**
 * The request's pairs from the chosen values (type and link joined by a dot), and how many copies it makes in all.
 * @param {string[]} chosen
 * @param {RelatedPair[]} related
 * @param {number} selected how many records are selected
 */
export function chosenPairs(chosen, related, selected) {
  const pairs = related.filter((p) => chosen.includes(`${p.type}.${p.link}`));
  return { with: pairs.map((p) => ({ type: p.type, link: p.link })), total: selected + pairs.reduce((n, p) => n + p.count, 0) };
}

/**
 * Why the server refused the copies, naming the record whose copy it stopped at (`operation N` is the N-th id) and the
 * field when it named one. Nothing was created in any case.
 * @param {number[]} ids
 * @param {Map<number, string>} names the records' names as the person saw them
 * @param {Field[]} fields the type's fields, for the field's label
 * @param {unknown} e
 * @param {EntityType[]} [types] the schema's types, to name related records (ADR-0086)
 */
export function duplicateRefusal(ids, names, fields, e, types = []) {
  if (!(e instanceof ApiError)) return errorText(e);
  const details = /** @type {{ missing?: unknown, total?: unknown, loop?: { type: string, field: string }, related?: { type: string, id: number, field?: string, reason: string }, notCopiedType?: string } | undefined} */ (e.details);
  const typeLabel = (/** @type {string} */ key) => types.find((x) => x.key === key)?.label ?? key;
  const fieldLabel = (/** @type {string} */ type, /** @type {string} */ key) => types.find((x) => x.key === type)?.fields.find((f) => f.key === key)?.label ?? key;
  if (details?.related) {
    const r = details.related;
    const record = `${typeLabel(r.type)} #${r.id}`;
    if (e.status === 403) return t("duplicate.relatedForbidden", { record });
    return r.field ? t("duplicate.refusedField", { record, field: fieldLabel(r.type, r.field), reason: r.reason }) : t("duplicate.refused", { record, reason: r.reason });
  }
  if (e.status === 403) return t("duplicate.forbidden");
  if (typeof details?.total === "number") return t("duplicate.tooManyRelated", { total: details.total, max: MAX_DUPLICATE_TOTAL });
  if (details?.loop) return t("duplicate.loop", { type: typeLabel(details.loop.type), field: fieldLabel(details.loop.type, details.loop.field) });
  if (typeof details?.notCopiedType === "string" && typeof (/** @type {any} */ (details).notCopied) === "string")
    return t("duplicate.notCopiedRelated", { type: typeLabel(details.notCopiedType), field: fieldLabel(details.notCopiedType, /** @type {any} */ (details).notCopied) });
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
