// Ordered lists of records, playlists among them (ADR-0043): which list fields can take a type's records, which lists
// can be screened, and the list changes the server computes on the current list (`append` / `move` with `before`).
// Nothing here names a playlist or a version: a list is any multi_entity field, and what it plays is the linked type's
// first file field other than its picture (rule 1).

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ type: string, id: number }} Ref
 */

/** The most links one list takes (LIMITS.listItems on the server). */
export const MAX_LIST_ITEMS = 1000;

/** @param {Field} field */
export const targetsOf = (field) => field.targets ?? field.settings?.targets ?? [];

/**
 * List fields of other types (and of this one) that can hold records of `typeKey`: multi_entity fields the user may
 * edit, on types and fields switched on in the project (ADR-0031). The add-to-list choices for a grid.
 * @param {Schema} schema
 * @param {string} typeKey
 * @returns {{ type: EntityType, field: Field }[]}
 */
export function listFieldsFor(schema, typeKey) {
  /** @type {{ type: EntityType, field: Field }[]} */
  const out = [];
  for (const type of schema.entityTypes) {
    if (type.enabled === false) continue;
    for (const field of type.fields) {
      if (field.type !== "multi_entity" || field.builtin || field.enabled === false || field.editable === false) continue;
      if (targetsOf(field).includes(typeKey)) out.push({ type, field });
    }
  }
  return out;
}

/**
 * The field a record of this type is screened by: its first file field that is not the type's own picture (the first
 * thumbnail source, ADR-0028, such as a shot's `thumbnail`), or null. A version's `media`, not its thumbnail.
 * @param {Schema} schema
 * @param {string} typeKey
 * @returns {Field | null}
 */
export function mediaFieldOf(schema, typeKey) {
  const type = schema.entityTypes.find((t) => t.key === typeKey);
  if (!type) return null;
  const sources = type.thumbnailSources ?? type.thumbnail ?? [];
  const first = /** @type {any} */ (sources[0]);
  const picture = first && typeof first === "object" && "field" in first ? String(first.field) : null;
  return type.fields.find((f) => f.type === "file" && f.enabled !== false && f.key !== picture) ?? null;
}

/**
 * Whether a list field can be screened: it links to one type, and that type has a media field.
 * @param {Schema} schema
 * @param {Field} field
 */
export function isScreenable(schema, field) {
  const targets = targetsOf(field);
  return field.type === "multi_entity" && targets.length === 1 && !!mediaFieldOf(schema, /** @type {string} */ (targets[0]));
}

/**
 * The screening address of a list (`/screen/:type/:id/:list`), with the item on screen.
 * @param {Ref} list
 * @param {string} field
 * @param {Ref | null} [at]
 */
export function screenHref(list, field, at = null) {
  const base = `/screen/${encodeURIComponent(list.type)}/${list.id}/${encodeURIComponent(field)}`;
  return at ? `${base}?at=${encodeURIComponent(`${at.type}:${at.id}`)}` : base;
}

/**
 * A `TYPE:ID` reference from the address, or null.
 * @param {string | null | undefined} text
 * @returns {Ref | null}
 */
export function parseRef(text) {
  const m = /^([a-z][a-z0-9_]*):([1-9][0-9]*)$/.exec(String(text ?? ""));
  return m ? { type: /** @type {string} */ (m[1]), id: Number(m[2]) } : null;
}

/** @param {Ref | null | undefined} a @param {Ref | null | undefined} b */
export const sameRef = (a, b) => !!a && !!b && a.type === b.type && a.id === b.id;

/**
 * The links of a list value, in order (anything that is not a link is dropped).
 * @param {unknown} value
 * @returns {Ref[]}
 */
export function itemsOf(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((x) => x && typeof x === "object" && typeof x.type === "string" && Number.isInteger(x.id)).map((x) => ({ type: x.type, id: x.id }));
}

/**
 * The item `delta` steps from `at` (-1 previous, +1 next), or null at either end. An item no longer in the list
 * (removed while on screen) steps from where it was: `lastIndex`.
 * @param {Ref[]} items
 * @param {Ref | null} at
 * @param {number} delta
 * @param {number} [lastIndex]
 * @returns {Ref | null}
 */
export function stepFrom(items, at, delta, lastIndex = -1) {
  if (!items.length) return null;
  const i = items.findIndex((x) => sameRef(x, at));
  if (i >= 0) return items[i + delta] ?? null;
  // Gone from the list: the item that took its place is "next", the one before it "previous".
  const from = Math.min(Math.max(lastIndex, 0), items.length);
  return items[delta > 0 ? from : from - 1] ?? null;
}

/**
 * The computed change that moves the item at `from` so that it ends up at `to` (both positions in `items`), or null
 * when it stays. `before` names the item it lands in front of (null: the end), so a move made against an older copy of
 * the list still lands next to the same neighbour.
 * @param {Ref[]} items
 * @param {number} from
 * @param {number} to
 * @returns {{ move: Ref[], before: Ref | null } | null}
 */
export function moveChange(items, from, to) {
  if (from === to || from < 0 || from >= items.length || to < 0 || to >= items.length) return null;
  const item = /** @type {Ref} */ (items[from]);
  const rest = items.filter((_, i) => i !== from);
  return { move: [item], before: rest[to] ?? null };
}

/**
 * The bulk update that applies a computed list change to one record (ADR-0043).
 * @param {Ref} list
 * @param {string} field
 * @param {Record<string, unknown>} change
 */
export function listUpdate(list, field, change) {
  return { type: list.type, ids: [list.id], compute: { [field]: change } };
}

/**
 * Records in the order given, as links of the list's target type, at most MAX_LIST_ITEMS (null when there are more).
 * @param {string} type
 * @param {number[]} ids
 * @returns {Ref[] | null}
 */
export function refsOf(type, ids) {
  const unique = [...new Set(ids)];
  return unique.length > MAX_LIST_ITEMS ? null : unique.map((id) => ({ type, id }));
}

/** How many lists "Add to a list" offers: the newest changed, or the newest that match a search. */
export const LIST_CHOICES = 50;

/**
 * The query for the lists "Add to a list" offers (ADR-0113): records of the list's type, in the project when the type
 * is project-scoped, matching the search text when there is one (the filter language's `search`, compiled and
 * permission-checked on the server like a grid's search box), newest changed first. A project-scoped type is offered
 * only on a project's grid (`openAddToList` drops it elsewhere), so it always has a project here.
 * @param {EntityType} type
 * @param {number | null} projectId
 * @param {string} [text]
 */
export function listChoicesQuery(type, projectId, text = "") {
  /** @type {unknown[]} */
  const parts = [];
  if (type.projectScoped && projectId !== null) parts.push({ field: "project", op: "is", value: { type: "project", id: projectId } });
  const q = text.trim();
  if (q) parts.push({ search: q });
  const filter = parts.length > 1 ? { and: parts } : parts[0];
  return { type: type.key, ...(filter ? { filter } : {}), sort: [{ field: "updated_at", dir: "desc" }], limit: LIST_CHOICES };
}
