// How a record page is laid out for a type (ADR-0034): named views, each a list of header fields and tabs, kept per type
// in this browser. Shared layouts are metadata and need server storage (see the ADR's consequences). Pure apart from load and save.

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ id: string, name: string | null, headerFields: string[], tabs: string[] }} RecordView
 * @typedef {{ active: string, views: RecordView[] }} RecordLayouts
 */

/** Tab keys: the two fixed tabs; a linking type's tab is `link:type:field`. */
export const TAB_ACTIVITY = "activity";
export const TAB_FIELDS = "fields";

const NOT_IN_HEADER = new Set(["longtext", "file", "image", "status"]);

/**
 * @param {string} type
 * @param {string} field
 */
export function linkTab(type, field) {
  return `link:${type}:${field}`;
}

/**
 * The fields that make sense in the header strip.
 * @param {EntityType} type
 */
export function headerCandidates(type) {
  return type.fields.filter((f) => !f.builtin && f.key !== type.displayField && !NOT_IN_HEADER.has(f.type));
}

/**
 * @param {EntityType} type
 * @param {string[]} linkTabs tab keys of the types linking to this one
 * @returns {RecordLayouts}
 */
export function defaultLayouts(type, linkTabs) {
  return {
    active: "default",
    views: [{ id: "default", name: null, headerFields: headerCandidates(type).slice(0, 4).map((f) => f.key), tabs: [TAB_ACTIVITY, ...linkTabs, TAB_FIELDS] }],
  };
}

/**
 * Makes a stored value fit today's schema; a tab or field that is gone drops out, a new tab appears in the default view.
 * @param {unknown} saved
 * @param {EntityType} type
 * @param {string[]} linkTabs
 * @returns {RecordLayouts}
 */
export function normalizeLayouts(saved, type, linkTabs) {
  const base = defaultLayouts(type, linkTabs);
  const raw = /** @type {Partial<RecordLayouts> | null} */ (saved);
  if (!raw || !Array.isArray(raw.views)) return base;
  const fields = new Set(headerCandidates(type).map((f) => f.key));
  const tabs = new Set([TAB_ACTIVITY, TAB_FIELDS, ...linkTabs]);
  /** @type {RecordView[]} */
  const views = [];
  for (const v of raw.views) {
    if (!v || typeof v.id !== "string") continue;
    const keptTabs = (Array.isArray(v.tabs) ? v.tabs : []).filter((x) => tabs.has(x));
    views.push({
      id: v.id,
      name: typeof v.name === "string" ? v.name : null,
      headerFields: (Array.isArray(v.headerFields) ? v.headerFields : []).filter((x) => fields.has(x)),
      tabs: keptTabs.length ? keptTabs : /** @type {RecordView} */ (base.views[0]).tabs,
    });
  }
  if (!views.some((v) => v.id === "default")) views.unshift(/** @type {RecordView} */ (base.views[0]));
  const def = views.find((v) => v.id === "default");
  if (def) for (const tab of linkTabs) if (!def.tabs.includes(tab)) def.tabs.push(tab);
  return { active: views.some((v) => v.id === raw.active) ? /** @type {string} */ (raw.active) : "default", views };
}

/**
 * Moves an item of a list by one place.
 * @param {string[]} list
 * @param {string} item
 * @param {-1 | 1} by
 * @returns {string[]}
 */
export function moveItem(list, item, by) {
  const i = list.indexOf(item);
  const j = i + by;
  if (i === -1 || j < 0 || j >= list.length) return list;
  const next = [...list];
  next[i] = /** @type {string} */ (next[j]);
  next[j] = item;
  return next;
}

/** @param {string} typeKey */
const storageKey = (typeKey) => `ct-record-${typeKey}`;

/**
 * @param {EntityType} type
 * @param {string[]} linkTabs
 */
export function loadLayouts(type, linkTabs) {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(storageKey(type.key)) ?? "null");
  } catch {
    saved = null;
  }
  return normalizeLayouts(saved, type, linkTabs);
}

/**
 * @param {string} typeKey
 * @param {RecordLayouts} layouts
 */
export function saveLayouts(typeKey, layouts) {
  try {
    localStorage.setItem(storageKey(typeKey), JSON.stringify(layouts));
  } catch {
    // Private windows may refuse storage; the layout then lasts for this page only.
  }
}
