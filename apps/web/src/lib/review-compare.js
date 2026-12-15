// Version compare on the review screen (ADR-0043): Sight's compare.js, vendored unchanged, hosted here. This module is
// the pure part: which records are "other takes" of an item, and the asset compare.js gets for a review.
// Nothing names a version or a shot (rule 1): the other takes of a record are the records of its type that share its
// first filled single link (in the type's field order) to another type that is not a person, such as a version's
// task, else its shot or asset.

import { extOf, mediaKind } from "./review-store.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ type: string, id: number }} Ref
 */

/** How many other takes compare offers, newest first. */
export const SIBLINGS = 12;

/**
 * The link that makes records of this type takes of one thing, and its value on this record: the first single link
 * field (schema order) that is filled, points at another type than this one, and not at people. Null when none.
 * @param {Schema} schema
 * @param {string} typeKey
 * @param {Record<string, unknown>} fields the record's values
 * @returns {{ field: Field, value: Ref } | null}
 */
export function siblingLink(schema, typeKey, fields) {
  const type = schema.entityTypes.find((t) => t.key === typeKey);
  if (!type) return null;
  for (const field of type.fields) {
    if (field.type !== "entity" || field.builtin || field.enabled === false || !field.filterable) continue;
    const targets = field.targets ?? field.settings?.targets ?? [];
    if (targets.includes(typeKey) || targets.includes("person")) continue;
    const v = /** @type {any} */ (fields[field.key]);
    if (v && typeof v === "object" && typeof v.type === "string" && Number.isInteger(v.id)) return { field, value: { type: v.type, id: v.id } };
  }
  return null;
}

/**
 * The query for the other takes of a record (newest first), or null when its type has no such link.
 * @param {Schema} schema
 * @param {Ref & { fields: Record<string, unknown> }} record
 */
export function siblingsQuery(schema, record) {
  const link = siblingLink(schema, record.type, record.fields);
  if (!link) return null;
  return {
    type: record.type,
    filter: { and: [{ field: link.field.key, op: "is", value: link.value }, { field: "id", op: "is_not", value: record.id }] },
    sort: [{ field: "created_at", dir: "desc" }],
    limit: SIBLINGS,
  };
}

/**
 * The query for the newest takes made before a record (the partner compare opens with, ADR-0066), or null. With the
 * reviewed file field, only takes that have a file in it count (when the field can be filtered on; else a dozen takes
 * back are tried), so the previous take with something to show is found past takes without one.
 * @param {Schema} schema
 * @param {Ref & { fields: Record<string, unknown>, createdAt?: string }} record
 * @param {string | null} [mediaField] the file field under review
 * @param {number} [limit]
 */
export function olderQuery(schema, record, mediaField = null, limit = 3) {
  const q = siblingsQuery(schema, record);
  if (!q || !record.createdAt) return null;
  const media = mediaField ? schema.entityTypes.find((t) => t.key === record.type)?.fields.find((f) => f.key === mediaField) : null;
  const fileField = media && (media.type === "file" || media.type === "image");
  const hasFile = fileField && media.filterable !== false ? [{ field: media.key, op: "is_not_null" }] : [];
  // A file field that cannot be filtered on: more takes back, read one by one until one has something to show.
  const n = fileField && !hasFile.length ? Math.max(limit, SIBLINGS) : limit;
  return { ...q, filter: { and: [...q.filter.and, { field: "created_at", op: "lt", value: record.createdAt }, ...hasFile] }, limit: n };
}

/**
 * The takes compare tries beside an item, best first: the newest ones made before it, then the newest other takes,
 * then its neighbours in the list on screen (before it, then after). Each once; the first that has a picture or a
 * video is opened.
 * @param {Ref} item
 * @param {{ id: number }[]} older newest first
 * @param {{ id: number }[]} siblings newest first
 * @param {Ref[]} list the screening's items ([] on a one-file review)
 * @returns {Ref[]}
 */
export function partnerCandidates(item, older, siblings, list) {
  /** @type {Ref[]} */
  const out = [];
  const add = (/** @type {Ref | undefined} */ r) => {
    if (r && !(r.type === item.type && r.id === item.id) && !out.some((x) => x.type === r.type && x.id === r.id)) out.push(r);
  };
  for (const s of older) add({ type: item.type, id: s.id });
  for (const s of siblings) add({ type: item.type, id: s.id });
  const i = list.findIndex((x) => x.type === item.type && x.id === item.id);
  if (i >= 0) {
    add(list[i - 1]);
    add(list[i + 1]);
  }
  return out;
}

/**
 * The screening items "+ Add" offers: at most `n` around the item (the list can hold 1,000; each one is a review read).
 * @param {Ref} item
 * @param {Ref[]} list
 * @param {number} [n]
 * @returns {Ref[]}
 */
export function nearby(item, list, n = SIBLINGS) {
  const i = Math.max(0, list.findIndex((x) => x.type === item.type && x.id === item.id));
  const from = Math.max(0, Math.min(i - Math.floor(n / 2), list.length - n));
  return list.slice(from, from + n);
}

/**
 * The asset compare.js shows for a review's file (Sight's asset shape: id, kind, name, ext, size).
 * @param {string} aid
 * @param {any} file the review's file (`GET /api/review/...` `file`)
 * @param {string | null} [name] the record's name, shown on the layer's chip (else the file's name)
 * @returns {{ id: string, kind: string, name: string, ext: string, width: number, height: number, duration: number } | null}
 */
export function compareAsset(aid, file, name = null) {
  if (!file) return null;
  const kind = mediaKind(file);
  if (kind !== "image" && kind !== "video") return null;
  return {
    id: aid,
    kind,
    name: name || String(file.name ?? ""),
    ext: extOf(file.name),
    width: Number(file.width) || 0,
    height: Number(file.height) || 0,
    duration: Number(file.duration) || 0,
  };
}
