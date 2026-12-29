// The import page's pure parts (ADR-0063): a file read into a table, columns mapped to fields by their names, the
// field that finds existing records. The server converts and checks every cell; nothing here guesses values.

import { fromHtml, parseTsv, toTsv } from "./grid-cells.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ header: string[], rows: string[][] }} Table
 */

/** Field types the server cannot import (ADR-0063). */
const NOT_IMPORTABLE = new Set(["file", "image", "date_ranges", "link_terms"]);

/** The most rows one import takes (the server's MAX_IMPORT_ROWS). */
export const MAX_ROWS = 5000;

/** @param {string} name a file name */
export const isEdl = (name) => /\.edl$/i.test(name);

/**
 * A parsed CSV as a table: its first row is the header. Trailing blank lines are no rows; blank lines between rows
 * stay, so the server's row N is the Nth row after the header (a spreadsheet's row N + 1).
 * @param {string[][]} cells
 * @returns {Table}
 */
export function csvTable(cells) {
  const [header = [], ...rows] = cells;
  while (rows.at(-1)?.every((c) => !c.trim())) rows.pop();
  return { header: header.map((h) => h.trim()), rows };
}

/**
 * The fields a column can be mapped to: not built in, not files, used in the project.
 * @param {EntityType} type
 * @returns {Field[]}
 */
export function importableFields(type) {
  return type.fields.filter((f) => !f.builtin && !NOT_IMPORTABLE.has(f.type) && f.enabled !== false && f.editable !== false);
}

/** @param {string} s */
const norm = (s) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_|_$/g, "");

/**
 * A field per column whose header names it (its key, label or any translation of it, ignoring case and punctuation), each field once; an
 * EDL's "name" goes to the type's display field.
 * @param {string[]} header
 * @param {EntityType} type
 * @param {boolean} [edl]
 * @returns {(string | null)[]}
 */
export function autoMap(header, type, edl = false) {
  const fields = importableFields(type);
  /** @type {Set<string>} */
  const used = new Set();
  return header.map((h) => {
    const n = norm(h);
    if (!n) return null;
    const wanted = edl && n === "name" && type.displayField ? type.displayField : null;
    const free = fields.filter((x) => !used.has(x.key));
    // An EDL's name first, then a field's key, then its label, then any other of its names (the stored one or a
    // translation, ADR-0119): "code" is the field code even after one labelled Code.
    const f =
      free.find((x) => x.key === wanted) ??
      free.find((x) => norm(x.key) === n) ??
      free.find((x) => norm(x.label) === n) ??
      free.find((x) => [x.primaryLabel ?? "", ...Object.values(x.names ?? {})].some((name) => norm(name) === n));
    if (!f) return null;
    used.add(f.key);
    return f.key;
  });
}

/**
 * The field that finds the records rows update: the display field when a column is mapped to it, else none.
 * @param {(string | null)[]} columns
 * @param {EntityType} type
 */
export function defaultMatch(columns, type) {
  return type.displayField && columns.includes(type.displayField) ? type.displayField : "";
}

/**
 * A column's first values that are not empty, for the mapping list.
 * @param {Table} table
 * @param {number} column
 * @param {number} [count]
 */
export function samples(table, column, count = 3) {
  /** @type {string[]} */
  const out = [];
  for (const row of table.rows) {
    const v = (row[column] ?? "").trim();
    if (v) out.push(v);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * Cells pasted from a spreadsheet: Excel, Google Sheets and Numbers put tab-separated text on the clipboard, a single
 * column too, so the text is always read as TSV, with the grid's reader of ADR-0083 (quoted line breaks, Excel's
 * unquoted `5" plate`; rows padded to the widest). Trailing blank lines are no rows. A CSV goes through the file
 * button: a comma inside a copied cell is text, not a separator.
 * @param {string} text
 * @returns {string[][]}
 */
export function pastedCells(text) {
  const cells = parseTsv(text);
  while (cells.at(-1)?.every((c) => !c.trim())) cells.pop();
  return cells;
}

/**
 * The text a paste puts in the box: a copy from Coreline's own grid carries the exact values in its HTML part (ISO
 * dates, choice keys, `type:#id` links), which the import reads back where the shown text ("24 Dec 2026", "$1,200")
 * would be refused; anything else is the plain text.
 * @param {string} text the clipboard's text/plain
 * @param {string} html the clipboard's text/html
 */
export function clipboardText(text, html) {
  const exact = html ? fromHtml(html) : null;
  return exact && exact.rows.length ? toTsv(exact.rows) : text;
}

/**
 * Whether a pasted block's first row is a header: at least one of its cells names a field of the type (as `autoMap`
 * finds it) and the block has more rows. A copied range often has no header; then nothing is guessed.
 * @param {string[][]} cells
 * @param {EntityType} type
 */
export function looksLikeHeader(cells, type) {
  return cells.length > 1 && autoMap(cells[0] ?? [], type).some(Boolean);
}

/**
 * A pasted block as a table: with a header, like a CSV file; without one, every row is data and the columns have no
 * names (the page calls them Column 1, 2, …).
 * @param {string[][]} cells
 * @param {boolean} header
 * @returns {Table}
 */
export function pastedTable(cells, header) {
  if (header) return csvTable(cells);
  return { header: (cells[0] ?? []).map(() => ""), rows: cells };
}
