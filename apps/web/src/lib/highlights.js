// Conditional formatting of an entity page (ADR-0089): rules "filter → colour", for the whole row or one cell, kept
// in the page config and carried by saved views. Rules are evaluated in the browser with the one shared filter
// evaluator (packages/shared, rule 4), on the rows being drawn only, so a realtime delta recolours its row when the row
// is drawn again and a 100,000-row grid costs no more than the rows on screen. Pure, tested without a browser.

import { evaluateFilter } from "/shared/filter/evaluate.ts";
import { validateFilter } from "/shared/filter/validate.ts";

/**
 * The colours a rule can take: names, not values. Each is a theme token (`--ct-hl-<name>`, app.css) with a light and
 * a dark value; the page mixes it into the row's own background, so text keeps its contrast in either scheme.
 */
export const HIGHLIGHT_COLORS = /** @type {const} */ (["red", "orange", "yellow", "green", "teal", "blue", "purple", "gray"]);
/** Most rules one page keeps: more is hard to read on screen, and each is evaluated per drawn row. */
export const MAX_HIGHLIGHTS = 20;
/** The target that colours the whole row. */
export const ROW_TARGET = "row";

/**
 * @typedef {(typeof HIGHLIGHT_COLORS)[number]} HighlightColor
 * @typedef {{ filter: Record<string, unknown>, color: HighlightColor, target: string, bold?: boolean }} HighlightRule
 *   `target`: "row" or the column key whose cell is coloured; `bold`: the text is set in bold too
 * @typedef {{ color: HighlightColor, bold: boolean }} Mark
 * @typedef {{ row: Mark | null, cells: Map<string, Mark> }} Marks
 * @typedef {{ resolved: import("/shared/filter/validate.ts").ResolvedFilter, color: HighlightColor, target: string, bold: boolean }} CompiledRule
 * @typedef {{ rules: CompiledRule[], broken: Set<number>, waiting: boolean, at: number }} CompiledHighlights `broken`:
 *   indexes of rules that no longer fit the schema (a field removed or hidden) or follow a link, skipped and flagged in
 *   the editor; `waiting`: a rule needs the reader's projects, not given yet, and is skipped until they are
 */

/** @param {unknown} v */
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Stored rules, cleaned: bad entries dropped, at most MAX_HIGHLIGHTS. A rule whose cell column is gone stays out; a
 * filter is kept as stored (it is checked against the schema when compiled, so one that stops fitting is flagged, not lost).
 * @param {unknown} raw
 * @param {(key: string) => boolean} hasColumn
 * @returns {HighlightRule[]}
 */
export function cleanHighlights(raw, hasColumn) {
  if (!Array.isArray(raw)) return [];
  /** @type {HighlightRule[]} */
  const out = [];
  for (const r of raw) {
    if (out.length >= MAX_HIGHLIGHTS) break;
    if (!isObject(r) || !isObject(r.filter)) continue;
    if (!HIGHLIGHT_COLORS.includes(r.color)) continue;
    const target = typeof r.target === "string" ? r.target : ROW_TARGET;
    if (target !== ROW_TARGET && !hasColumn(target)) continue;
    out.push({ filter: r.filter, color: r.color, target, ...(r.bold === true ? { bold: true } : {}) });
  }
  return out;
}

/**
 * The web schema in the shared package's shape, for the shared validator.
 * @param {import("./schema.js").Schema} schema
 * @returns {import("/shared/schema.ts").Schema}
 */
export function sharedSchema(schema) {
  /** @type {Record<string, import("/shared/schema.ts").EntityTypeDef>} */
  const out = {};
  for (const t of schema.entityTypes) {
    out[t.key] = {
      key: t.key,
      fields: t.fields.map((f) => {
        const targets = f.targets ?? f.settings?.targets;
        // Choice values are left out on purpose: a value removed from the list then simply never matches.
        return { key: f.key, type: /** @type {import("/shared/schema.ts").FieldType} */ (f.type), ...(targets ? { targets } : {}), ...(f.computed ? { computed: true } : {}) };
      }),
    };
  }
  return out;
}

/**
 * Rules checked against the schema once (when the rules, the schema or the minute change), ready for every row.
 * @param {HighlightRule[]} rules
 * @param {import("/shared/schema.ts").Schema} schema
 * @param {string} type
 * @param {import("/shared/filter/validate.ts").ValidationContext} context `me`, `myProjects`, `now` and `timeZone`
 * @returns {CompiledHighlights}
 */
export function compileHighlights(rules, schema, type, context) {
  /** @type {CompiledRule[]} */
  const compiled = [];
  const broken = new Set();
  let waiting = false;
  rules.forEach((r, i) => {
    // "My projects" without the list would stand for no project, and "not in my projects" would then match every row.
    if (context.myProjects === undefined && usesMyProjects(r.filter)) {
      waiting = true;
      return;
    }
    const result = validateFilter(r.filter, schema, type, context);
    // A condition through a link cannot be evaluated here (the linked record is not held): flagged, never guessed.
    if (result.ok && !followsLink(result.filter)) compiled.push({ resolved: result.filter, color: r.color, target: r.target, bold: r.bold === true });
    else broken.add(i);
  });
  return { rules: compiled, broken, waiting, at: context.now ?? Date.now() };
}

/**
 * Whether a filter names "my projects" anywhere.
 * @param {unknown} node
 * @returns {boolean}
 */
export function usesMyProjects(node) {
  if (Array.isArray(node)) return node.some(usesMyProjects);
  if (!isObject(node)) return false;
  const n = /** @type {Record<string, unknown>} */ (node);
  if (n.myProjects === true) return true;
  return Object.values(n).some((v) => typeof v === "object" && v !== null && usesMyProjects(v));
}

/**
 * Whether a resolved filter has a condition through a link or on related records.
 * @param {import("/shared/filter/validate.ts").ResolvedFilter} f
 * @returns {boolean}
 */
function followsLink(f) {
  if (f.kind === "and" || f.kind === "or") return f.children.some(followsLink);
  if (f.kind === "not") return followsLink(f.child);
  // Related records (ADR-0087) are not held either; the validator only accepts them where a caller allows them.
  // A review source node (ADR-0110) is server-made and never reaches a client; counted as not held all the same.
  if (f.kind === "related" || f.kind === "reviewSource") return true;
  return f.steps.length > 0;
}

/** No rule matched. @type {Marks} */
export const NO_MARKS = Object.freeze({ row: null, cells: new Map() });

/**
 * What a record's row shows: the first matching rule for the row and the first for each cell (rules are in order,
 * as in a spreadsheet). Links are not followed: a rule's conditions are on the record's own fields.
 * @param {CompiledHighlights | null} compiled
 * @param {{ type: string, id: number, fields: Record<string, unknown> }} record
 * @returns {Marks}
 */
export function marksOf(compiled, record) {
  if (!compiled || !compiled.rules.length) return NO_MARKS;
  /** @type {Mark | null} */
  let row = null;
  /** @type {Map<string, Mark> | null} */
  let cells = null;
  for (const r of compiled.rules) {
    if (r.target === ROW_TARGET ? row : cells?.has(r.target)) continue;
    if (!evaluateFilter(r.resolved, record, noLookup)) continue;
    const mark = { color: r.color, bold: r.bold };
    if (r.target === ROW_TARGET) row = mark;
    else (cells ??= new Map()).set(r.target, mark);
  }
  return row || cells ? { row, cells: cells ?? NO_MARKS.cells } : NO_MARKS;
}

/** Links are not followed on the client: the linked record is unknown. */
const noLookup = () => undefined;

/** How long relative dates ("in the last 7 days") may go before the rules are compiled again. */
export const RECOMPILE_MS = 60_000;

/**
 * Moves a rule up or down by one place.
 * @param {HighlightRule[]} rules
 * @param {number} i
 * @param {-1 | 1} by
 */
export function moveHighlight(rules, i, by) {
  const j = i + by;
  if (j < 0 || j >= rules.length) return rules;
  const next = [...rules];
  [next[i], next[j]] = [/** @type {HighlightRule} */ (next[j]), /** @type {HighlightRule} */ (next[i])];
  return next;
}
