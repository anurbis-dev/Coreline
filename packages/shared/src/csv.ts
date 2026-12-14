// CSV as spreadsheets write it (RFC 4180, ADR-0063): quoted fields with "" inside, line breaks in quotes, a
// separator guessed from the first line (comma, semicolon or tab), a byte order mark ignored.

/** The separator a file most likely uses: the one of `,`, `;` and tab seen most in its first line (outside quotes). */
export function guessSeparator(text: string): string {
  const first = text.replace(/^﻿/, "").split(/\r?\n/, 1)[0] ?? "";
  let best = ",";
  let most = 0;
  for (const sep of [",", ";", "\t"]) {
    let n = 0;
    let quoted = false;
    for (const ch of first) {
      if (ch === '"') quoted = !quoted;
      else if (ch === sep && !quoted) n++;
    }
    if (n > most) {
      most = n;
      best = sep;
    }
  }
  return best;
}

/** Rows of cells; an empty last line is left out. */
export function parseCsv(text: string, separator = guessSeparator(text)): string[][] {
  const s = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === separator) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
