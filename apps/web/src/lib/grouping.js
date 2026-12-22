// Nested grouping of a view's rows (ADR-0034). It needs every record's values, so the page loads the view first and
// only offers it up to GROUP_LIMIT records. Rows inside a group keep the server's order.

/** The most records a page groups. */
export const GROUP_LIMIT = 5000;

/**
 * @typedef {{ kind: "group", path: string, depth: number, field: string, label: string, count: number, collapsed: boolean, ids: number[] }} GroupRow
 *   `ids`: every record in the group, its nested groups included (the Gantt's summary bar, ADR-0075)
 * @typedef {{ kind: "record", id: number, index: number }} RecordRow
 * @typedef {GroupRow | RecordRow} Row
 * @typedef {{ field: string, dir: "asc" | "desc" }} Rule
 */

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * Flattens the view into the rows to draw.
 * @param {number[]} ids in the server's order
 * @param {Rule[]} rules outermost first
 * @param {(id: number, field: string) => { key: string, label: string }} valueOf a record's group for a field; key "" means no value
 * @param {Record<string, boolean>} collapsed by group path
 * @returns {Row[]}
 */
export function groupRows(ids, rules, valueOf, collapsed) {
  /** @type {Row[]} */
  const out = [];
  let index = 0;
  /**
   * @param {number[]} list
   * @param {number} depth
   * @param {string} parent
   */
  const walk = (list, depth, parent) => {
    const rule = rules[depth];
    if (!rule) {
      for (const id of list) out.push({ kind: "record", id, index: index++ });
      return;
    }
    /** @type {Map<string, { label: string, ids: number[] }>} */
    const groups = new Map();
    for (const id of list) {
      const { key, label } = valueOf(id, rule.field);
      const g = groups.get(key);
      if (g) g.ids.push(id);
      else groups.set(key, { label, ids: [id] });
    }
    const sign = rule.dir === "desc" ? -1 : 1;
    // Records with no value come last in either direction.
    const sorted = [...groups].sort(([ka, a], [kb, b]) => (ka === "" ? 1 : kb === "" ? -1 : sign * collator.compare(a.label, b.label)));
    for (const [key, g] of sorted) {
      const path = `${parent}/${rule.field}=${key}`;
      const isCollapsed = Boolean(collapsed[path]);
      out.push({ kind: "group", path, depth, field: rule.field, label: g.label, count: g.ids.length, collapsed: isCollapsed, ids: g.ids });
      if (!isCollapsed) walk(g.ids, depth + 1, path);
      else index += g.ids.length;
    }
  };
  walk(ids, 0, "");
  return out;
}
