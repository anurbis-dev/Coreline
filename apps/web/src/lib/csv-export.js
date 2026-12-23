// CSV export of a grid (ADR-0084): the request for what the page shows (its filter, sort, visible columns, groups
// flattened into the sort), and the download, read as it streams so progress is honest and the person can stop it.

import { ApiError, UNAUTHORIZED_EVENT } from "./api.js";

/** Field types the server cannot sort by (lists, files, text over links): a group of them is left out of the sort. */
const UNSORTABLE = new Set(["entity", "multi_entity", "tags", "multi_enum", "file", "image", "date_ranges", "link_terms", "longtext", "step_tasks", "rollup", "thumbnail"]);
/** Columns that are not values of the record: pictures, step and rollup columns. */
const NOT_EXPORTED = new Set(["thumbnail", "step_tasks", "rollup"]);
/** The server's limit on sort keys of an export. */
const MAX_SORT = 8;

/**
 * @typedef {{ field: string, dir?: "asc" | "desc" }} SortKey
 * @typedef {{ key: string, type: string }} ColumnField
 */

/**
 * The sort of a grouped grid, flattened: the group levels first (those the server can sort by), then the page's own
 * sort, so each group's rows stay together as on screen.
 * @param {{ field: string, dir?: "asc" | "desc" }[]} groups
 * @param {SortKey[]} sort
 * @param {(key: string) => { type: string } | undefined} fieldOf
 * @returns {SortKey[]}
 */
export function flattenSort(groups, sort, fieldOf) {
  /** @type {SortKey[]} */
  const out = [];
  for (const g of groups) {
    const f = fieldOf(g.field);
    if (f && !UNSORTABLE.has(f.type) && !out.some((s) => s.field === g.field)) out.push({ field: g.field, dir: g.dir ?? "asc" });
  }
  for (const s of sort) if (!out.some((x) => x.field === s.field)) out.push(s);
  return out.slice(0, MAX_SORT);
}

/**
 * The keys of the columns to export, in the order on screen: field keys and paths through links; pictures, step
 * and rollup columns are left out, as are columns whose field is gone.
 * @param {{ key: string }[]} shown the visible columns, in order
 * @param {(key: string) => ColumnField | undefined} fieldOf
 * @returns {string[]}
 */
export function exportColumns(shown, fieldOf) {
  return shown
    .map((c) => fieldOf(c.key))
    .filter((f) => f !== undefined && !NOT_EXPORTED.has(f.type))
    .map((f) => /** @type {ColumnField} */ (f).key);
}

/**
 * Counts the records in CSV text as it arrives, a piece at a time: line ends outside quotes.
 * @returns {(text: string) => number} takes the next piece, returns the line ends seen so far
 */
export function lineCounter() {
  let quoted = false;
  let lines = 0;
  return (text) => {
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 34) quoted = !quoted;
      else if (ch === 10 && !quoted) lines++;
    }
    return lines;
  };
}

/**
 * The file name the server suggests, from `Content-Disposition`.
 * @param {string | null} header
 * @param {string} fallback
 */
export function fileNameOf(header, fallback) {
  if (!header) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1] ?? "");
    } catch {
      // fall through
    }
  }
  return /filename="([^"]+)"/i.exec(header)?.[1] ?? fallback;
}

/**
 * Asks the server for the CSV and reads it to its end. `onProgress` gets the records received so far (the header row
 * not counted). Resolves with the file and its record count; a stop through `signal` rejects with an AbortError, and
 * a connection cut mid-file rejects, so a partial file is never offered.
 * @param {object} body the `POST /api/export/csv` body
 * @param {{ signal?: AbortSignal, onProgress?: (rows: number) => void }} [options]
 * @returns {Promise<{ blob: Blob, name: string, rows: number }>}
 */
export async function fetchCsv(body, options = {}) {
  let res;
  try {
    res = await fetch("/api/export/csv", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "text/csv, application/json" },
      body: JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiError(0, "network", e instanceof Error ? e.message : String(e));
  }
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => null);
    if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    const error = data?.error ?? {};
    throw new ApiError(res.status, String(error.code ?? "internal"), String(error.message ?? res.statusText), error.details);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const count = lineCounter();
  /** @type {Uint8Array[]} */
  const parts = [];
  let lines = 0;
  // A stop ends the read at once, whatever the body's source does with the fetch's signal.
  const stop = () => void reader.cancel().catch(() => {});
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (options.signal?.aborted) throw new DOMException("The export was stopped", "AbortError");
      if (done) break;
      parts.push(value);
      lines = count(decoder.decode(value, { stream: true }));
      options.onProgress?.(Math.max(0, lines - 1));
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    // The server or the connection stopped mid-file: what arrived is not the whole view.
    throw new ApiError(0, "interrupted", e instanceof Error ? e.message : String(e));
  } finally {
    options.signal?.removeEventListener("abort", stop);
  }
  return {
    blob: new Blob(/** @type {BlobPart[]} */ (parts), { type: "text/csv;charset=utf-8" }),
    name: fileNameOf(res.headers.get("content-disposition"), "Export.csv"),
    rows: Math.max(0, lines - 1),
  };
}

/**
 * Saves a file through the browser's download.
 * @param {Blob} blob
 * @param {string} name
 */
export function saveFile(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  // Long enough for the browser to start reading it.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
