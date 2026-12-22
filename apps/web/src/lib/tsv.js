// Rows as tab-separated text for pasting into a spreadsheet (Excel, Google Sheets, LibreOffice).

/**
 * One cell: line breaks and tabs become spaces; a cell with a double quote is quoted with its quotes doubled (else a
 * spreadsheet reads it as a quoted field running into the next cells); text a spreadsheet would run as a formula
 * (starting with an equals, plus, minus or at sign) gets a leading apostrophe, numbers such as "-5" excepted.
 * @param {string} value
 */
export function tsvCell(value) {
  let s = value.replace(/[\t\r\n]+/g, " ");
  if (/^[=+\-@]/.test(s) && !/^[-+]?\d+([.,]\d+)?$/.test(s)) s = `'${s}`;
  if (s.includes('"')) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * @param {string[][]} rows the first one usually the column names
 */
export function toTsv(rows) {
  return rows.map((r) => r.map(tsvCell).join("\t")).join("\n");
}
