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

// --- Writing (CSV export, ADR-0084) --------------------------------------------------------------------------

/** The byte order mark that tells Excel a CSV file is UTF-8. */
export const CSV_BOM = "\uFEFF";
export const CSV_SEPARATORS = [",", ";", "\t"] as const;
export type CsvSeparator = (typeof CSV_SEPARATORS)[number];

/** One cell, quoted when it holds the separator, a quote or a line break (RFC 4180). */
export function csvCell(text: string, separator: string = ","): string {
  return text.includes(separator) || /["\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One line of cells, ending with CRLF as RFC 4180 and Excel write it. */
export function csvLine(cells: readonly string[], separator: string = ","): string {
  return `${cells.map((c) => csvCell(c, separator)).join(separator)}\r\n`;
}

/**
 * Text that a spreadsheet would run as a formula ("=HYPERLINK(...)", "+1+2", "@SUM") starts with an apostrophe, which
 * spreadsheets hide and treat as "this is text" (CSV injection, OWASP). Only for free text: numbers keep their sign.
 */
export function defuseFormula(text: string): string {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

/** What the export formatter needs besides the value. */
export interface ExportTextContext {
  /** Choice labels by key (enum, multi_enum, status). */
  choices?: ReadonlyMap<string, string>;
  /** The name of a linked record, or undefined when the reader may not see it (the cell is then empty). */
  linkName?: (ref: { type: string; id: number }) => string | undefined;
  /** Frames per second of a timecode field (default 24). */
  fps?: number;
}

/** Frames as HH:MM:SS:FF, as the import reads them back. */
export function framesToTimecode(frames: number, fps: number): string {
  const rate = Math.max(1, Math.round(fps));
  const sign = frames < 0 ? "-" : "";
  let rest = Math.abs(Math.trunc(frames));
  const ff = rest % rate;
  rest = Math.floor(rest / rate);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${sign}${pad(Math.floor(rest / 3600))}:${pad(Math.floor(rest / 60) % 60)}:${pad(rest % 60)}:${pad(ff)}`;
}

/**
 * A field value as a CSV cell's text, in a form spreadsheets and the CSV import (ADR-0063) read back: numbers as plain
 * numbers (no grouping, a point for decimals, durations in seconds), dates as YYYY-MM-DD, date-times as ISO 8601 UTC,
 * checkboxes as true/false, choices and links by their names, lists joined with ", ", files by their names.
 */
export function exportText(type: string, value: unknown, ctx: ExportTextContext = {}): string {
  if (value === null || value === undefined || value === "") return type === "checkbox" ? "false" : "";
  const list = Array.isArray(value) ? value : [];
  const choice = (v: unknown) => ctx.choices?.get(String(v)) ?? String(v);
  const link = (v: unknown) => (v && typeof v === "object" && "type" in v && "id" in v ? (ctx.linkName?.(v as { type: string; id: number }) ?? "") : "");
  switch (type) {
    case "number":
    case "percent":
    case "duration":
    case "currency":
      return typeof value === "number" ? String(value) : String(Number(value));
    case "timecode":
      return framesToTimecode(Number(value), ctx.fps ?? 24);
    case "checkbox":
      return value ? "true" : "false";
    case "date":
      return String(value).slice(0, 10);
    case "datetime": {
      const d = new Date(String(value));
      return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
    }
    case "enum":
    case "status":
      return choice(value);
    case "multi_enum":
      return list.map(choice).join(", ");
    case "tags":
      return defuseFormula(list.map(String).join(", "));
    case "entity":
      return defuseFormula(link(value));
    case "multi_entity":
      return defuseFormula(
        list
          .map(link)
          .filter((s) => s !== "")
          .join(", "),
      );
    case "date_ranges":
      return list
        .filter((r): r is { from: string; to: string } => !!r && typeof r === "object" && typeof r.from === "string" && typeof r.to === "string")
        .map((r) => (r.from === r.to ? r.from : `${r.from}/${r.to}`))
        .join(", ");
    case "link_terms":
      return list
        .map((v: { id?: unknown; kind?: unknown; lag?: unknown }) => {
          const kind = typeof v?.kind === "string" && v.kind !== "fs" ? ` ${v.kind.toUpperCase()}` : "";
          const lag = Number(v?.lag) || 0;
          return `#${String(v?.id)}${kind}${lag > 0 ? ` +${lag}` : lag < 0 ? ` ${lag}` : ""}`;
        })
        .join(", ");
    case "file":
    case "image": {
      const name = (value as { name?: unknown }).name;
      return typeof name === "string" ? defuseFormula(name) : "";
    }
    default:
      return defuseFormula(typeof value === "object" ? JSON.stringify(value) : String(value));
  }
}
