// Which rows are selected after a click: plain selects one, Ctrl toggles one, Shift selects the range from the last click.

/**
 * @param {ReadonlySet<number>} selected
 * @param {readonly number[]} order the rows in display order
 * @param {number} id
 * @param {{ ctrl?: boolean, shift?: boolean }} modifiers
 * @param {number | null} anchor the row of the last plain or Ctrl click
 * @returns {{ selected: Set<number>, anchor: number }}
 */
export function clickSelection(selected, order, id, modifiers, anchor) {
  if (modifiers.shift && anchor !== null && order.includes(anchor)) {
    const a = order.indexOf(anchor);
    const b = order.indexOf(id);
    const range = order.slice(Math.min(a, b), Math.max(a, b) + 1);
    return { selected: new Set(modifiers.ctrl ? [...selected, ...range] : range), anchor };
  }
  if (modifiers.ctrl) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return { selected: next, anchor: id };
  }
  return { selected: new Set([id]), anchor: id };
}

/**
 * The result of dragging over rows with Ctrl: toggles them, or only adds with Shift too.
 * @param {ReadonlySet<number>} selected
 * @param {readonly number[]} rows
 * @param {boolean} additive
 * @returns {Set<number>}
 */
export function marqueeSelection(selected, rows, additive) {
  const next = new Set(selected);
  for (const id of rows) {
    if (!additive && next.has(id)) next.delete(id);
    else next.add(id);
  }
  return next;
}

/**
 * The selection a context menu acts on (Finder, Airtable): a row inside the selection keeps it; a row outside it is
 * selected alone first. Returns the same set when it is kept.
 * @param {Set<number>} selected
 * @param {number} id the row the menu opened on
 * @returns {Set<number>}
 */
export function contextSelection(selected, id) {
  return selected.has(id) ? selected : new Set([id]);
}
