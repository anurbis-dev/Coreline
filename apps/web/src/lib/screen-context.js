// What a screening's dailies note is on (ADR-0113): the item's type and name, the records it belongs to (a version's
// shot or asset and task), its take among the records of its kind, the place in the list and the frame on screen.
// Nothing names a version or a shot (rule 1): the parents are the item's filled single links to other types that are
// not people or the project, in the type's field order; the take is counted over the same link compare uses for
// "other takes" (lib/review-compare.js).

import { siblingLink } from "./review-compare.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {{ type: string, id: number }} Ref
 * @typedef {{ field: string, ref: Ref }} Parent `field` is the link field's label
 */

/** At most this many parents are named (a version: its shot or asset, and its task). */
export const MAX_PARENTS = 2;

/** @param {unknown} v @returns {v is Ref} */
const isRef = (v) => !!v && typeof v === "object" && typeof (/** @type {any} */ (v).type) === "string" && Number.isInteger(/** @type {any} */ (v).id);

/**
 * The records an item belongs to, as its type's filled single links name them: not to people, the project or its own
 * type, at most MAX_PARENTS, in field order. Fields the reader cannot see are not in the record, so never named.
 * @param {Schema} schema
 * @param {string} typeKey
 * @param {Record<string, unknown>} fields
 * @returns {Parent[]}
 */
export function parentsOf(schema, typeKey, fields) {
  const type = schema.entityTypes.find((t) => t.key === typeKey);
  if (!type) return [];
  /** @type {Parent[]} */
  const out = [];
  for (const f of type.fields) {
    if (out.length >= MAX_PARENTS) break;
    if (f.type !== "entity" || f.builtin || f.enabled === false || f.key === "project") continue;
    const targets = f.targets ?? f.settings?.targets ?? [];
    if (targets.includes(typeKey) || targets.includes("person") || targets.includes("project")) continue;
    const v = fields[f.key];
    if (isRef(v)) out.push({ field: f.label ?? f.key, ref: { type: v.type, id: v.id } });
  }
  return out;
}

/**
 * The count that gives an item's take: the records of its type under the same parent made before it (its take is
 * that count plus one). Made before means a lower id: ids follow creation, and records made in one batch share their
 * creation time. Null when its type has no such link.
 * @param {Schema} schema
 * @param {Ref & { fields: Record<string, unknown> }} record
 * @returns {{ type: string, filter: unknown } | null}
 */
export function takeCountQuery(schema, record) {
  const link = siblingLink(schema, record.type, record.fields);
  if (!link) return null;
  return {
    type: record.type,
    filter: { and: [{ field: link.field.key, op: "is", value: link.value }, { field: "id", op: "lt", value: record.id }] },
  };
}

/**
 * The frame a video time falls on, as Sight numbers frames (from 0, `Math.round(t * fps)`), and the short form a note
 * quotes. Null when the time or the rate is unusable.
 * @param {number} time seconds
 * @param {number} fps
 * @returns {{ frame: number, tag: string } | null}
 */
export function frameAt(time, fps) {
  if (!Number.isFinite(time) || time < 0) return null;
  const rate = Number.isFinite(fps) && fps > 0 ? fps : 25;
  const frame = Math.round(time * rate);
  return { frame, tag: `f${frame}` };
}

/**
 * Text with `insert` put at the caret (or over the selection), with a space between it and a word before or after,
 * and the caret after it.
 * @param {string} text
 * @param {number} start
 * @param {number} end
 * @param {string} insert
 */
export function insertAt(text, start, end, insert) {
  const a = Math.max(0, Math.min(start, text.length));
  const b = Math.max(a, Math.min(end, text.length));
  const before = text.slice(0, a);
  const after = text.slice(b);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const tail = !after || !/^\s/.test(after) ? " " : "";
  const value = `${before}${lead}${insert}${tail}${after}`;
  return { value, caret: before.length + lead.length + insert.length + tail.length };
}

/**
 * Which links of a list a compact cell shows: the first `max` the reader may see, in order, and the links after them,
 * which the cell counts without naming. Only links up to the last one shown are asked about, so a long list does not
 * load every name. A link the server said the reader may not see is skipped; one not known yet is shown as loading.
 * @param {Ref[]} items
 * @param {(ref: Ref) => boolean} isHidden
 * @param {number} max
 * @returns {{ shown: Ref[], rest: Ref[] }}
 */
export function cellLinks(items, isHidden, max) {
  /** @type {Ref[]} */
  const shown = [];
  let i = 0;
  for (; i < items.length && shown.length < max; i++) {
    const ref = /** @type {Ref} */ (items[i]);
    if (!isHidden(ref)) shown.push(ref);
  }
  return { shown, rest: items.slice(i) };
}

/**
 * The count queries for how many of some links the reader may see, one per linked type.
 * @param {Ref[]} refs
 * @returns {{ type: string, filter: unknown }[]}
 */
export function visibleCountQueries(refs) {
  /** @type {Map<string, number[]>} */
  const byType = new Map();
  for (const r of refs) {
    const ids = byType.get(r.type) ?? [];
    ids.push(r.id);
    byType.set(r.type, ids);
  }
  return [...byType].map(([type, ids]) => ({ type, filter: { field: "id", op: "in", value: [...new Set(ids)] } }));
}
