// How a record page is laid out for a type (ADR-0034): named views, each a list of header fields and tabs, kept per type
// and person in this browser. A shared layout per project and role (ADR-0069) comes from the server: its header and
// tabs fill the default view while the person has no layout of their own, and its sections group the fields. Pure
// apart from load and save.

import { readPersonal, writePersonal } from "./personal-storage.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ id: string, name: string | null, headerFields: string[], tabs: string[] }} RecordView
 * @typedef {{ active: string, views: RecordView[] }} RecordLayouts
 * @typedef {{ title: string | null, fields: string[], collapsed?: boolean }} LayoutSection
 * @typedef {{ headerFields?: string[], tabs?: string[], sections?: LayoutSection[] }} SharedLayout
 * @typedef {{ layout: SharedLayout, role: string | null, project: number | null }} SharedSlot
 * @typedef {{ page: SharedSlot | null, form: SharedSlot | null, canSet: boolean }} SharedLayouts
 * @typedef {{ title: string | null, fields: Field[], collapsed: boolean, other: boolean }} FieldGroup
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
const storageKey = (typeKey) => `coreline-record-${typeKey}`;

/**
 * Whether the person has a record layout of their own for a type: stored, and not stored only to follow the shared
 * layout ("Use the shared layout").
 * @param {string} typeKey
 */
export function hasOwnLayout(typeKey) {
  try {
    const raw = JSON.parse(readPersonal(storageKey(typeKey)) ?? "null");
    return raw !== null && typeof raw === "object" && raw.followShared !== true;
  } catch {
    return false;
  }
}

/**
 * The layouts with the shared page layout's header and tabs in the default view (each only where the shared layout
 * gives it), for a person without a layout of their own. A tab the page does not have drops out.
 * @param {RecordLayouts} layouts
 * @param {SharedLayout | null | undefined} shared
 * @param {EntityType} type
 * @param {string[]} linkTabs
 * @returns {RecordLayouts}
 */
export function withShared(layouts, shared, type, linkTabs) {
  if (!shared) return layouts;
  const fields = new Set(headerCandidates(type).map((f) => f.key));
  const known = new Set([TAB_ACTIVITY, TAB_FIELDS, ...linkTabs]);
  return {
    ...layouts,
    views: layouts.views.map((v) => {
      if (v.id !== "default") return v;
      const tabs = shared.tabs?.filter((x) => known.has(x)) ?? [];
      return { ...v, ...(shared.headerFields ? { headerFields: shared.headerFields.filter((k) => fields.has(k)) } : {}), ...(tabs.length ? { tabs } : {}) };
    }),
  };
}

/**
 * The fields of a record grouped by a layout's sections, in the sections' order; fields no section names come last
 * in one collapsed "other" group, so a layout never hides a field. Without sections, one untitled group.
 * @param {Field[]} fields the fields to show, in the page's order
 * @param {LayoutSection[] | null | undefined} sections
 * @returns {FieldGroup[]}
 */
export function fieldGroups(fields, sections) {
  if (!sections?.length) return [{ title: null, fields, collapsed: false, other: false }];
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const placed = new Set();
  /** @type {FieldGroup[]} */
  const groups = [];
  for (const s of sections) {
    const list = /** @type {Field[]} */ (s.fields.map((k) => byKey.get(k)).filter((f) => f !== undefined && !placed.has(f.key)));
    for (const f of list) placed.add(f.key);
    if (list.length) groups.push({ title: s.title, fields: list, collapsed: Boolean(s.collapsed), other: false });
  }
  const rest = fields.filter((f) => !placed.has(f.key));
  if (rest.length) groups.push({ title: null, fields: rest, collapsed: groups.length > 0, other: true });
  return groups;
}

/**
 * Required fields a form layout leaves out, which the form shows in its first group anyway (ADR-0069).
 * @param {Field[]} fields
 * @param {LayoutSection[] | null | undefined} sections
 */
export function missingRequired(fields, sections) {
  const named = new Set((sections ?? []).flatMap((s) => s.fields));
  return fields.filter((f) => /** @type {{ required?: boolean }} */ (f).required && !named.has(f.key));
}

/**
 * Puts a field in a section (at the end), taking it out of any other; `to` -1 takes it out of every section.
 * @param {LayoutSection[]} sections
 * @param {string} key
 * @param {number} to
 * @returns {LayoutSection[]}
 */
export function placeField(sections, key, to) {
  return sections.map((s, i) => {
    const fields = s.fields.filter((k) => k !== key);
    return { ...s, fields: i === to ? [...fields, key] : fields };
  });
}

/**
 * Moves a section by one place.
 * @param {LayoutSection[]} sections
 * @param {number} index
 * @param {-1 | 1} by
 */
export function moveSection(sections, index, by) {
  const j = index + by;
  if (index < 0 || index >= sections.length || j < 0 || j >= sections.length) return sections;
  const next = [...sections];
  next[index] = /** @type {LayoutSection} */ (sections[j]);
  next[j] = /** @type {LayoutSection} */ (sections[index]);
  return next;
}

/**
 * @param {EntityType} type
 * @param {string[]} linkTabs
 */
export function loadLayouts(type, linkTabs) {
  let saved = null;
  try {
    saved = JSON.parse(readPersonal(storageKey(type.key)) ?? "null");
  } catch {
    saved = null;
  }
  return normalizeLayouts(saved, type, linkTabs);
}

/**
 * Stores the layouts as the person's own; `follow` stores them still following the shared layout (only the open view
 * changed, so no shared header or tabs may be in them).
 * @param {string} typeKey
 * @param {RecordLayouts} layouts
 * @param {{ follow?: boolean }} [options]
 */
export function saveLayouts(typeKey, layouts, options = {}) {
  writePersonal(storageKey(typeKey), JSON.stringify(options.follow ? { ...layouts, followShared: true } : layouts));
}

/**
 * "Use the shared layout": the named views stay, the default view is open again and follows the shared layout until
 * the person changes it.
 * @param {EntityType} type
 * @param {string[]} linkTabs
 * @param {RecordLayouts} layouts
 * @returns {RecordLayouts} the layouts as stored, before the shared layout is applied
 */
export function followShared(type, linkTabs, layouts) {
  const base = /** @type {RecordView} */ (defaultLayouts(type, linkTabs).views[0]);
  const next = { active: "default", views: layouts.views.map((v) => (v.id === "default" ? base : v)) };
  writePersonal(storageKey(type.key), JSON.stringify({ ...next, followShared: true }));
  return next;
}
