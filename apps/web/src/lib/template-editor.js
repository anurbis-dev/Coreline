// Template admin (plan B3, ADR-0058), the pure part: a template and its items as one draft, the fields an item
// carries over to its task, and the draft back as one batch of creates, updates and deletes (one journal transaction).
// The template and item fields are ADR-0058's fixed contract; the copied fields are whatever the item type and the
// task type share (rule 1: the schema decides).

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ type: string, id: number, version: number, fields: Record<string, unknown> }} Rec
 * @typedef {{ key: string, id: number | null, version: number | null, name: string, step: number | null, upstream: string[],
 *   extra: Record<string, unknown> }} DraftItem `key`: the item's id as text, or a new item's local key
 * @typedef {{ id: number | null, version: number | null, name: string, entityType: string, auto: boolean, condition: string,
 *   projects: number[], items: DraftItem[] }} Draft
 */

/** The template's fields (ADR-0058). */
export const TEMPLATE = /** @type {const} */ ({ name: "name", entityType: "entity_type", condition: "condition", auto: "auto", projects: "projects" });
/** The item's fields (ADR-0058). */
export const ITEM = /** @type {const} */ ({ template: "template", name: "name", step: "step", upstream: "upstream", order: "order" });
/** Item fields an editor can show as plain inputs. */
const EDITABLE = new Set(["text", "number", "percent", "duration", "currency", "enum", "checkbox", "date"]);

/**
 * The item fields copied to the task: the item type's other fields whose key and type the task type also has.
 * @param {EntityType} itemType
 * @param {EntityType} taskType
 * @returns {Field[]}
 */
export function copiedFields(itemType, taskType) {
  const fixed = new Set(Object.values(ITEM));
  return itemType.fields.filter((f) => !f.builtin && f.enabled !== false && !fixed.has(/** @type {any} */ (f.key)) && EDITABLE.has(f.type) && taskType.fields.some((t) => t.key === f.key && t.type === f.type));
}

/** @param {unknown} ref @returns {number | null} */
const idOf = (ref) => {
  const id = Number(/** @type {{ id?: unknown } | null} */ (ref)?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/**
 * A template and its items as a draft, items in their order.
 * @param {Rec | null} template null for a new template
 * @param {Rec[]} items
 * @param {Field[]} copied
 * @param {string} entityType the type a new template is for
 * @returns {Draft}
 */
export function draftOf(template, items, copied, entityType) {
  const sorted = [...items].sort((a, b) => Number(a.fields[ITEM.order] ?? Infinity) - Number(b.fields[ITEM.order] ?? Infinity) || a.id - b.id);
  const f = template?.fields ?? {};
  const condition = f[TEMPLATE.condition];
  return {
    id: template?.id ?? null,
    version: template?.version ?? null,
    name: typeof f[TEMPLATE.name] === "string" ? /** @type {string} */ (f[TEMPLATE.name]) : "",
    entityType: typeof f[TEMPLATE.entityType] === "string" ? /** @type {string} */ (f[TEMPLATE.entityType]) : entityType,
    auto: f[TEMPLATE.auto] === true,
    condition: typeof condition === "string" ? condition : "",
    projects: Array.isArray(f[TEMPLATE.projects]) ? /** @type {unknown[]} */ (f[TEMPLATE.projects]).map(idOf).filter((id) => id !== null) : [],
    items: sorted.map((r) => ({
      key: String(r.id),
      id: r.id,
      version: r.version,
      name: typeof r.fields[ITEM.name] === "string" ? /** @type {string} */ (r.fields[ITEM.name]) : "",
      step: idOf(r.fields[ITEM.step]),
      upstream: Array.isArray(r.fields[ITEM.upstream]) ? /** @type {unknown[]} */ (r.fields[ITEM.upstream]).map(idOf).filter((id) => id !== null).map(String) : [],
      extra: Object.fromEntries(copied.map((c) => [c.key, r.fields[c.key] ?? null])),
    })),
  };
}

/**
 * Problems a draft has, as translation keys with their parameters; empty when it can be saved.
 * @param {Draft} draft
 * @returns {{ key: string, params?: Record<string, string | number> }[]}
 */
export function draftProblems(draft) {
  /** @type {{ key: string, params?: Record<string, string | number> }[]} */
  const out = [];
  if (!draft.name.trim()) out.push({ key: "templateAdmin.needName" });
  draft.items.forEach((item, i) => {
    if (!item.name.trim()) out.push({ key: "templateAdmin.needItemName", params: { n: i + 1 } });
  });
  if (draft.condition.trim()) {
    try {
      const parsed = JSON.parse(draft.condition);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) out.push({ key: "templateAdmin.badCondition" });
    } catch {
      out.push({ key: "templateAdmin.badCondition" });
    }
  }
  if (hasCycle(draft.items)) out.push({ key: "templateAdmin.cycle" });
  return out;
}

/**
 * Whether the items' "after" links go round (a task would wait for itself once applied).
 * @param {DraftItem[]} items
 */
export function hasCycle(items) {
  const after = new Map(items.map((i) => [i.key, i.upstream.filter((k) => items.some((x) => x.key === k))]));
  /** @type {Map<string, number>} 1 visiting, 2 done */
  const state = new Map();
  /** @param {string} key @returns {boolean} */
  const visit = (key) => {
    if (state.get(key) === 2) return false;
    if (state.get(key) === 1) return true;
    state.set(key, 1);
    for (const k of after.get(key) ?? []) if (visit(k)) return true;
    state.set(key, 2);
    return false;
  };
  return items.some((i) => visit(i.key));
}

/**
 * The draft as one batch: the template created or updated, items created, updated (with their versions) or deleted,
 * the order from their place, "after" links to existing items by id and to new ones by reference.
 * @param {Draft} draft
 * @param {Draft | null} before the draft as loaded, to delete the items removed since
 * @param {{ template: string, item: string, step: string | null }} types the template, item and step types
 * @returns {object[]}
 */
export function draftOps(draft, before, types) {
  /** @type {object[]} */
  const ops = [];
  const templateRef = draft.id ? { type: types.template, id: draft.id } : { type: types.template, ref: "template" };
  const condition = draft.condition.trim();
  const templateFields = {
    [TEMPLATE.name]: draft.name.trim(),
    [TEMPLATE.entityType]: draft.entityType,
    [TEMPLATE.auto]: draft.auto,
    [TEMPLATE.condition]: condition || null,
    [TEMPLATE.projects]: draft.projects.map((id) => ({ type: "project", id })),
  };
  if (draft.id) ops.push({ op: "update", type: types.template, id: draft.id, version: draft.version, fields: templateFields });
  else ops.push({ op: "create", type: types.template, ref: "template", fields: templateFields });
  const refOf = (/** @type {string} */ key) => {
    const item = draft.items.find((i) => i.key === key);
    if (!item) return null;
    return item.id ? { type: types.item, id: item.id } : { type: types.item, ref: `item-${key}` };
  };
  /** @param {DraftItem} item @param {number} i */
  const itemFields = (item, i) => ({
    [ITEM.template]: templateRef,
    [ITEM.name]: item.name.trim(),
    // Without a step type the editor shows no steps: the items keep theirs.
    ...(types.step ? { [ITEM.step]: item.step ? { type: types.step, id: item.step } : null } : {}),
    [ITEM.order]: i + 1,
    ...item.extra,
    [ITEM.upstream]: item.upstream.map(refOf).filter((r) => r !== null),
  });
  // New items are created in "after" order, so each links only to items created before it (no cycles: see
  // draftProblems); existing items are updated after them, so they may link to new ones.
  const fresh = draft.items.filter((item) => !item.id);
  /** @type {Set<string>} */
  const created = new Set();
  while (created.size < fresh.length) {
    const next = fresh.find((item) => !created.has(item.key) && item.upstream.every((k) => created.has(k) || !fresh.some((f) => f.key === k)));
    if (!next) break;
    created.add(next.key);
    ops.push({ op: "create", type: types.item, ref: `item-${next.key}`, fields: itemFields(next, draft.items.indexOf(next)) });
  }
  draft.items.forEach((item, i) => {
    if (item.id) ops.push({ op: "update", type: types.item, id: item.id, version: item.version, fields: itemFields(item, i) });
  });
  for (const old of before?.items ?? []) if (old.id && !draft.items.some((i) => i.id === old.id)) ops.push({ op: "delete", type: types.item, id: old.id, version: old.version });
  return ops;
}
