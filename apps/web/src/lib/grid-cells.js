// Spreadsheet-grade keyboard work in the table (ADR-0083): the active cell and its range, moves by key, the clipboard
// as TSV, how a pasted block lands on a range, and a value as the import's text. Pure functions; the table draws them.

/**
 * A cell by its display row and column index.
 * @typedef {{ row: number, col: number }} Pos
 * A rectangle of cells, inclusive.
 * @typedef {{ top: number, bottom: number, left: number, right: number }} Rect
 * The grid's size and how many rows a page holds.
 * @typedef {{ rows: number, cols: number, page: number }} Dims
 */

/**
 * @param {Pos} a
 * @param {Pos} b
 * @returns {Rect}
 */
export function rectOf(a, b) {
  return { top: Math.min(a.row, b.row), bottom: Math.max(a.row, b.row), left: Math.min(a.col, b.col), right: Math.max(a.col, b.col) };
}

/** @param {Rect} r */
export function rectSize(r) {
  return { rows: r.bottom - r.top + 1, cols: r.right - r.left + 1 };
}

/**
 * Whether a key moves the cell, and where to: arrows by one (to the edge with Ctrl or Cmd), Home and End along the row
 * (to the grid's corners with Ctrl or Cmd), PageUp and PageDown by a page. Tab and Shift+Tab move along the row and
 * wrap to the next or previous row; past the last or first cell they return null, so the focus may leave the grid.
 * Rows that cannot hold the cell (group rows) are stepped over with `skip`.
 * @param {Pos} at
 * @param {{ key: string, ctrl?: boolean, shift?: boolean }} k
 * @param {Dims} dims
 * @param {(row: number) => boolean} [skip]
 * @returns {Pos | null}
 */
export function moveCell(at, k, dims, skip = () => false) {
  const lastRow = dims.rows - 1;
  const lastCol = dims.cols - 1;
  if (lastRow < 0 || lastCol < 0) return null;
  const clampCol = (/** @type {number} */ c) => Math.max(0, Math.min(lastCol, c));
  /** The nearest row that holds cells from `row`, going `dir`; else from `row` the other way. */
  const land = (/** @type {number} */ row, /** @type {number} */ dir) => {
    let r = Math.max(0, Math.min(lastRow, row));
    for (let i = r; i >= 0 && i <= lastRow; i += dir) if (!skip(i)) return i;
    for (let i = r; i >= 0 && i <= lastRow; i -= dir) if (!skip(i)) return i;
    return at.row;
  };
  switch (k.key) {
    case "ArrowDown":
      return { row: k.ctrl ? land(lastRow, -1) : land(Math.min(lastRow, at.row + 1), 1), col: at.col };
    case "ArrowUp":
      return { row: k.ctrl ? land(0, 1) : land(Math.max(0, at.row - 1), -1), col: at.col };
    case "ArrowRight":
      return { row: at.row, col: k.ctrl ? lastCol : clampCol(at.col + 1) };
    case "ArrowLeft":
      return { row: at.row, col: k.ctrl ? 0 : clampCol(at.col - 1) };
    case "Home":
      return k.ctrl ? { row: land(0, 1), col: 0 } : { row: at.row, col: 0 };
    case "End":
      return k.ctrl ? { row: land(lastRow, -1), col: lastCol } : { row: at.row, col: lastCol };
    case "PageDown":
      return { row: land(at.row + Math.max(1, dims.page), 1), col: at.col };
    case "PageUp":
      return { row: land(at.row - Math.max(1, dims.page), -1), col: at.col };
    case "Tab": {
      if (!k.shift) {
        if (at.col < lastCol) return { row: at.row, col: at.col + 1 };
        for (let r = at.row + 1; r <= lastRow; r++) if (!skip(r)) return { row: r, col: 0 };
        return null;
      }
      if (at.col > 0) return { row: at.row, col: at.col - 1 };
      for (let r = at.row - 1; r >= 0; r--) if (!skip(r)) return { row: r, col: lastCol };
      return null;
    }
    case "Enter":
      // After an edit: down, or up with Shift; the cell stays at the grid's edge.
      return { row: k.shift ? land(Math.max(0, at.row - 1), -1) : land(Math.min(lastRow, at.row + 1), 1), col: at.col };
  }
  return null;
}

/**
 * Cells as tab-separated text, as spreadsheets put them on the clipboard: a cell holding a tab, a line break or a
 * quote is quoted, quotes doubled.
 * @param {string[][]} rows
 */
export function toTsv(rows) {
  const cell = (/** @type {string} */ s) => (/[\t\n\r"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return rows.map((r) => r.map(cell).join("\t")).join("\n");
}

/**
 * Tab-separated text into cells: quoted cells may hold tabs, line breaks and doubled quotes; a last line break (as
 * spreadsheets add) ends the last row rather than starting an empty one. Rows are padded to the widest.
 * @param {string} text
 * @returns {string[][]}
 */
export function parseTsv(text) {
  const s = text.replace(/\r\n?/g, "\n");
  /** @type {string[][]} */
  const rows = [];
  /** @type {string[]} */
  let row = [];
  let cell = "";
  let i = 0;
  let quoted = false;
  let atStart = true;
  while (i < s.length) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && atStart && closesCell(s, i)) {
      quoted = true;
      atStart = false;
      i++;
      continue;
    }
    if (ch === "\t") {
      row.push(cell);
      cell = "";
      atStart = true;
      i++;
      continue;
    }
    if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      atStart = true;
      i++;
      continue;
    }
    cell += ch;
    atStart = false;
    i++;
  }
  if (cell !== "" || row.length || (!rows.length && s.length)) {
    row.push(cell);
    rows.push(row);
  }
  const width = Math.max(0, ...rows.map((r) => r.length));
  for (const r of rows) while (r.length < width) r.push("");
  return rows;
}

/**
 * Whether the quote at `at` opens a quoted cell: its closing quote is followed by a tab, a line break or the end.
 * Otherwise the quote is text (Excel writes `5" plate` unquoted).
 * @param {string} s
 * @param {number} at
 */
function closesCell(s, at) {
  for (let j = at + 1; j < s.length; j++) {
    if (s[j] !== '"') continue;
    if (s[j + 1] === '"') {
      j++;
      continue;
    }
    const next = s[j + 1];
    return next === undefined || next === "\t" || next === "\n";
  }
  return false;
}

/**
 * How much of a copied block lands (Google Sheets' rules): one cell fills the whole range; a block whose size divides
 * the range's is repeated over it; otherwise it is pasted once from the range's top left corner. `room` is how many
 * rows (records) and columns there are from that corner to the grid's end; what falls past it is cut off and counted.
 * @param {{ rows: number, cols: number }} clip
 * @param {{ rows: number, cols: number }} range
 * @param {{ rows: number, cols: number }} room
 * @returns {{ rows: number, cols: number, cutRows: number, cutCols: number }}
 */
export function pasteSize(clip, range, room) {
  const fits = range.rows % clip.rows === 0 && range.cols % clip.cols === 0;
  const rows = fits ? range.rows : clip.rows;
  const cols = fits ? range.cols : clip.cols;
  return { rows: Math.min(rows, room.rows), cols: Math.min(cols, room.cols), cutRows: Math.max(0, rows - room.rows), cutCols: Math.max(0, cols - room.cols) };
}

/**
 * The value of a field as the import reads it back exactly (ADR-0063 converters): choices by key, links as
 * `type:#id`, dates in ISO form, numbers plain. "" for no value.
 * @param {string} type the field type
 * @param {unknown} value
 * @returns {string}
 */
export function importText(type, value) {
  if (value === null || value === undefined) return "";
  const ref = (/** @type {any} */ v) => (v && typeof v === "object" && typeof v.type === "string" && Number.isInteger(v.id) ? `${v.type}:#${v.id}` : "");
  switch (type) {
    case "checkbox":
      return value ? "yes" : "no";
    case "entity":
      return ref(value);
    case "multi_entity":
      return Array.isArray(value) ? value.map(ref).filter(Boolean).join("; ") : "";
    case "multi_enum":
      return Array.isArray(value) ? value.map(String).join("; ") : "";
    case "tags":
      // As JSON, so a tag holding a comma or a semicolon stays one tag.
      return Array.isArray(value) && value.length ? JSON.stringify(value.map(String)) : "";
    default:
      return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
}

/** The attribute that carries the exact values in the HTML part of a copy. */
const MARK = "data-coreline-cells";

/** @param {string} s */
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The HTML part of a copy: a table of the shown text (what other apps paste), carrying the exact values and their
 * field types for a paste back into Coreline.
 * @param {string[][]} shown
 * @param {string[][]} exact
 * @param {string[]} types the field type per column
 */
export function toHtml(shown, exact, types) {
  const data = escapeHtml(JSON.stringify({ types, rows: exact }));
  const body = shown.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("");
  return `<table ${MARK}="${data}">${body}</table>`;
}

/**
 * The exact values from the HTML part of a copy made in Coreline, or null for anything else.
 * @param {string} html
 * @returns {{ types: string[], rows: string[][] } | null}
 */
export function fromHtml(html) {
  const m = new RegExp(`${MARK}="([^"]*)"`).exec(html);
  if (!m) return null;
  const text = (m[1] ?? "").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  try {
    const v = JSON.parse(text);
    const ok = v && Array.isArray(v.types) && Array.isArray(v.rows) && v.rows.every((/** @type {unknown} */ r) => Array.isArray(r) && r.every((c) => typeof c === "string"));
    return ok ? { types: v.types.map(String), rows: v.rows } : null;
  } catch {
    return null;
  }
}
