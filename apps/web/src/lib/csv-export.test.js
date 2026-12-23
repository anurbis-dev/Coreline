import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "./api.js";
import { exportColumns, fetchCsv, fileNameOf, flattenSort, lineCounter } from "./csv-export.js";

const fields = /** @type {Record<string, { key: string, type: string }>} */ ({
  code: { key: "code", type: "text" },
  status: { key: "status", type: "status" },
  sequence: { key: "sequence", type: "entity" },
  "sequence.code": { key: "sequence.code", type: "text" },
  "@thumbnail": { key: "@thumbnail", type: "thumbnail" },
  "step:4": { key: "step:4", type: "step_tasks" },
  due: { key: "due", type: "date" },
});
const fieldOf = (/** @type {string} */ k) => fields[k];

test("a grouped grid's sort: groups the server can sort by first, then the page's sort, no key twice", () => {
  assert.deepEqual(
    flattenSort(
      [
        { field: "status", dir: "desc" },
        { field: "sequence", dir: "asc" },
      ],
      [{ field: "due" }, { field: "status", dir: "asc" }],
      fieldOf,
    ),
    [{ field: "status", dir: "desc" }, { field: "due" }],
  );
  assert.deepEqual(flattenSort([{ field: "sequence.code" }], [], fieldOf), [{ field: "sequence.code", dir: "asc" }]);
  assert.deepEqual(flattenSort([], [{ field: "code" }], fieldOf), [{ field: "code" }]);
});

test("the visible columns in order, without pictures, step columns and fields that are gone", () => {
  assert.deepEqual(exportColumns([{ key: "@thumbnail" }, { key: "code" }, { key: "step:4" }, { key: "gone" }, { key: "sequence.code" }], fieldOf), ["code", "sequence.code"]);
});

test("records counted as the text arrives, line breaks inside quotes not counted", () => {
  const count = lineCounter();
  count('Code,Note\r\nsh010,"two');
  assert.equal(count('\nlines"\r\nsh0'), 2);
  assert.equal(count("20,x\r\n"), 3);
});

test("the server's file name", () => {
  assert.equal(fileNameOf(`attachment; filename="Shots-2026.csv"; filename*=UTF-8''%D0%A8%D0%BE%D1%82%D1%8B-2026.csv`, "x.csv"), "Шоты-2026.csv");
  assert.equal(fileNameOf(`attachment; filename="Shots.csv"`, "x.csv"), "Shots.csv");
  assert.equal(fileNameOf(null, "x.csv"), "x.csv");
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A response whose body arrives in pieces, optionally cut before its end. */
function streamed(/** @type {string[]} */ pieces, cut = false) {
  const enc = new TextEncoder();
  return new ReadableStream({
    pull(controller) {
      const next = pieces.shift();
      if (next !== undefined) controller.enqueue(enc.encode(next));
      else if (cut) controller.error(new TypeError("network error"));
      else controller.close();
    },
  });
}

test("the file is read to its end with progress; a cut connection is an error, not a short file", async () => {
  /** @type {any} */
  let sent = null;
  globalThis.fetch = /** @type {any} */ (
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      sent = { url, body: JSON.parse(String(init.body)) };
      return new Response(streamed(["\uFEFFCode\r\n", "sh010\r\nsh0", "20\r\n"]), { headers: { "content-disposition": `attachment; filename="Shots.csv"` } });
    }
  );
  const progress = /** @type {number[]} */ ([]);
  const got = await fetchCsv({ type: "shot", columns: ["code"] }, { onProgress: (n) => progress.push(n) });
  assert.deepEqual(sent, { url: "/api/export/csv", body: { type: "shot", columns: ["code"] } });
  assert.deepEqual([got.name, got.rows, progress], ["Shots.csv", 2, [0, 1, 2]]);
  const bytes = new Uint8Array(await got.blob.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "the byte order mark is kept for Excel");
  assert.equal(new TextDecoder().decode(bytes), "Code\r\nsh010\r\nsh020\r\n");

  globalThis.fetch = /** @type {any} */ (async () => new Response(streamed(["Code\r\n", "sh010\r\n"], true)));
  await assert.rejects(fetchCsv({ type: "shot" }), (e) => e instanceof ApiError && e.code === "interrupted");
});

test("a stop ends the read even when the body ignores the fetch's signal", async () => {
  const enc = new TextEncoder();
  let n = 0;
  globalThis.fetch = /** @type {any} */ (
    async () =>
      new Response(
        new ReadableStream({
          async pull(c) {
            await new Promise((r) => setTimeout(r, 5));
            c.enqueue(enc.encode(`row${n++}\r\n`));
          },
        }),
      )
  );
  const controller = new AbortController();
  const got = fetchCsv({ type: "shot" }, { signal: controller.signal, onProgress: (rows) => rows >= 3 && controller.abort() });
  await assert.rejects(got, (e) => e instanceof DOMException && e.name === "AbortError");
  const at = n;
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(n <= at + 1, "the body is no longer read");
});

test("an error answer comes back as an ApiError with the server's code", async () => {
  globalThis.fetch = /** @type {any} */ (async () => new Response(JSON.stringify({ error: { code: "busy", message: "other exports are running" } }), { status: 429 }));
  await assert.rejects(fetchCsv({ type: "shot" }), (e) => e instanceof ApiError && e.status === 429 && e.code === "busy");
  globalThis.fetch = /** @type {any} */ (
    async () => {
      throw new TypeError("Failed to fetch");
    }
  );
  await assert.rejects(fetchCsv({ type: "shot" }), (e) => e instanceof ApiError && e.status === 0);
});
