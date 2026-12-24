// Field paths through links (ADR-0020, ADR-0048), the client's side: `entity:shot.sequence.status` read as the
// fields it goes through, a label people can read ("Link ▸ Shot ▸ Sequence ▸ Status"), and the steps a nested
// field picker offers. Pure, so it is tested without a browser. The server checks permissions on every hop; here
// a hop the reader cannot see is simply not offered.

import { usedFields } from "./project-settings.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ key: string, type?: string }} PathSegment `type`: the linked type a polymorphic link is read as
 * @typedef {{ field: Field, owner: EntityType, label: string, hops: number }} ResolvedPath
 */

/** How many links the picker follows; the server stays generic. */
export const MAX_HOPS = 3;

/** The separator in path labels. */
export const PATH_SEPARATOR = " ▸ ";

/**
 * @param {string} path
 * @returns {PathSegment[]}
 */
export function parsePath(path) {
  return path.split(".").map((part) => {
    const [key = "", type] = part.split(":");
    return type ? { key, type } : { key };
  });
}

/**
 * The type a link field leads to: the hint, or its only target.
 * @param {Field} field
 * @param {string | undefined} hint
 * @returns {string | null}
 */
function targetOf(field, hint) {
  const targets = field.targets ?? field.settings?.targets ?? [];
  if (hint) return targets.includes(hint) ? hint : null;
  return targets.length === 1 ? /** @type {string} */ (targets[0]) : null;
}

/**
 * Reads a path against the schema: the final field, the type that holds it, and a label. Null when a segment is
 * unknown, switched off, hidden, or a link without a single target (a polymorphic link needs its `:type`).
 * Only single links are followed; a multi-value field may only be last.
 * @param {Schema} schema
 * @param {string} typeKey
 * @param {string} path
 * @returns {ResolvedPath | null}
 */
export function resolvePath(schema, typeKey, path) {
  const segments = parsePath(path);
  let owner = schema.entityTypes.find((t) => t.key === typeKey);
  /** @type {string[]} */
  const labels = [];
  for (const [i, seg] of segments.entries()) {
    if (!owner) return null;
    const field = usedFields(owner.fields).find((f) => f.key === seg.key);
    if (!field) return null;
    const last = i === segments.length - 1;
    if (last && !seg.type) {
      labels.push(field.label);
      return { field, owner, label: labels.join(PATH_SEPARATOR), hops: segments.length - 1 };
    }
    // A computed link (a query field's latest record, ADR-0097) is no hop: the server refuses paths through it.
    if (field.type !== "entity" || field.computed) return null;
    const target = targetOf(field, seg.type);
    if (!target) return null;
    const next = schema.entityTypes.find((t) => t.key === target);
    if (!next) return null;
    // A polymorphic link names the type it is read as: "Link ▸ Shot ▸ Sequence".
    labels.push(field.label);
    if (seg.type) labels.push(next.label);
    if (last) return null;
    owner = next;
  }
  return null;
}

/**
 * @typedef {{ path: string, field: Field, label: string, next?: { path: string, type: EntityType }[] }} PathChoice
 *   `next`: the types a link can be followed into (one, or one per target of a polymorphic link)
 */

/**
 * The fields a nested picker offers at one level: the type's fields, and for single links the way into the linked
 * types. `prefix` is the path so far ("" at the top).
 * @param {Schema} schema
 * @param {EntityType} type
 * @param {string} prefix
 * @param {number} hops links already followed
 * @returns {PathChoice[]}
 */
export function pathChoices(schema, type, prefix, hops) {
  const join = (/** @type {string} */ key) => (prefix ? `${prefix}.${key}` : key);
  return usedFields(type.fields)
    // System fields (the project a record is in, who created it) are not offered: a page is already in its project.
    .filter((f) => !f.builtin)
    .map((field) => {
      /** @type {PathChoice} */
      const choice = { path: join(field.key), field, label: field.label };
      if (field.type === "entity" && !field.computed && hops < MAX_HOPS) {
        const targets = field.targets ?? field.settings?.targets ?? [];
        const types = targets.map((k) => schema.entityTypes.find((t) => t.key === k)).filter((t) => t !== undefined);
        // One target: the link itself is followed. Several: each is named, `entity:shot`.
        const next = types.map((t) => ({ path: targets.length === 1 ? join(field.key) : join(`${field.key}:${t.key}`), type: t }));
        if (next.length) choice.next = next;
      }
      return choice;
    });
}

/**
 * @typedef {{ type: string, id: number, version: number, deleted?: boolean, fields: Record<string, unknown> }} HopRecord
 */

/**
 * Follows a path from a record to the record that holds its last field, hop by hop. `fetch` reads one record with
 * the reader's permissions (GET /api/records). Returns null when a link is empty, of another type than the path
 * names, or leads to a deleted record (the server's path columns stop there too); errors from `fetch` propagate.
 * @param {HopRecord} start
 * @param {string} path
 * @param {(type: string, id: number) => Promise<HopRecord>} fetch
 * @returns {Promise<HopRecord | null>}
 */
export async function followPath(start, path, fetch) {
  /** @type {HopRecord} */
  let current = start;
  for (const seg of parsePath(path).slice(0, -1)) {
    const ref = /** @type {{ type?: unknown, id?: unknown } | null | undefined} */ (current.fields[seg.key]);
    if (!ref || typeof ref !== "object" || typeof ref.type !== "string" || typeof ref.id !== "number") return null;
    if (seg.type && ref.type !== seg.type) return null;
    current = await fetch(ref.type, ref.id);
    if (!current || current.deleted) return null;
  }
  return current;
}

/**
 * Whether a row's first link on a path leads anywhere (of the type the path names): a cell the path cannot reach
 * from this row is not offered for editing.
 * @param {{ fields: Record<string, unknown> }} row
 * @param {string} path
 */
export function pathStarts(row, path) {
  const [first] = parsePath(path);
  if (!first) return false;
  const ref = /** @type {{ type?: unknown } | null | undefined} */ (row.fields[first.key]);
  return Boolean(ref) && typeof ref === "object" && (!first.type || ref?.type === first.type);
}
