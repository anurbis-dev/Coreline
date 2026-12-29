import { test } from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./grid-cells.js";
import { autoMap, csvTable, defaultMatch, importableFields, isEdl, clipboardText, looksLikeHeader, pastedCells, pastedTable, samples } from "./import-map.js";

/** @param {Partial<import("./schema.js").Field> & { key: string }} f */
const field = (f) => /** @type {import("./schema.js").Field} */ ({ label: f.key, type: "text", required: false, filterable: true, unique: false, builtin: false, description: "", ...f });
const shot = /** @type {import("./schema.js").EntityType} */ ({
  key: "shot",
  displayField: "code",
  fields: [
    field({ key: "id", builtin: true }),
    field({ key: "code", label: "Shot code" }),
    field({ key: "cut_in", label: "Cut In", type: "number" }),
    field({ key: "status", label: "Status", type: "status" }),
    field({ key: "thumbnail", type: "image" }),
    field({ key: "budget", enabled: false }),
  ],
});

test("importable fields: no built-in, file, or switched-off fields", () => {
  assert.deepEqual(importableFields(shot).map((f) => f.key), ["code", "cut_in", "status"]);
});

test("columns find their fields by key or label, each once; an EDL's name is the display field", () => {
  assert.deepEqual(autoMap(["Shot Code", "cut in", "STATUS", "status", "Thumbnail", "", "Notes"], shot), ["code", "cut_in", "status", null, null, null, null]);
  assert.deepEqual(autoMap(["order", "name", "cut_in"], shot, true), [null, "code", "cut_in"]);
  assert.equal(defaultMatch(["code", null], shot), "code");
  // A key beats an earlier field's label.
  const named = { ...shot, fields: [field({ key: "name", label: "Code" }), ...shot.fields] };
  assert.deepEqual(autoMap(["code", "Code"], named), ["code", "name"]);
  assert.equal(defaultMatch([null, "cut_in"], shot), "");
});

test("a CSV table, samples, EDL files by name", () => {
  const table = csvTable([[" Code ", "Cut"], ["sh010", "1001"], ["", ""], ["sh020", ""], ["", " "]]);
  assert.deepEqual(table, { header: ["Code", "Cut"], rows: [["sh010", "1001"], ["", ""], ["sh020", ""]] });
  assert.deepEqual(samples(table, 0), ["sh010", "sh020"]);
  assert.deepEqual(samples(table, 1, 1), ["1001"]);
  assert.deepEqual(csvTable([]), { header: [], rows: [] });
  assert.equal(isEdl("cut_v3.EDL"), true);
  assert.equal(isEdl("shots.csv"), false);
});

test("pasted cells: a spreadsheet range as TSV, quoted cells, one column with commas, no trailing blank rows", () => {
  // Excel: a cell with a line break is quoted, a lone quote inside a cell is text, a last line break ends the row.
  assert.deepEqual(pastedCells('sh010\t"two\nlines"\t5" plate\r\nsh020\t\t\r\n\t\t\r\n'), [
    ["sh010", "two\nlines", '5" plate'],
    ["sh020", "", ""],
  ]);
  // One column has no tab: still TSV, so a comma or a leading quote stays in its cell.
  assert.deepEqual(pastedCells('Fire, smoke\n"Hero" shot\nRain; wind\n'), [["Fire, smoke"], ['"Hero" shot'], ["Rain; wind"]]);
  assert.deepEqual(pastedCells("a\nb\tc"), [
    ["a", ""],
    ["b", "c"],
  ]);
  assert.deepEqual(pastedCells("sh010"), [["sh010"]]);
  assert.deepEqual(pastedCells("\n\n"), []);
});

test("a pasted header is found by field names; without one every row is data", () => {
  assert.equal(looksLikeHeader([["Shot code", "Cut in"], ["sh010", "1001"]], shot), true);
  assert.equal(looksLikeHeader([["sh010", "1001"], ["sh020", "1002"]], shot), false);
  // One row is always data: a lone header would import nothing.
  assert.equal(looksLikeHeader([["code", "status"]], shot), false);
  assert.deepEqual(pastedTable([[" code ", "x"], ["sh010", "1"]], true), { header: ["code", "x"], rows: [["sh010", "1"]] });
  assert.deepEqual(pastedTable([["sh010", "1"], ["sh020", "2"]], false), {
    header: ["", ""],
    rows: [
      ["sh010", "1"],
      ["sh020", "2"],
    ],
  });
});

test("a copy from Coreline's grid pastes its exact values; other clipboards their text", () => {
  const html = toHtml([["sh010", "24 Dec 2026"]], [["sh010", "2026-12-24"]], ["text", "date"]);
  assert.equal(clipboardText("sh010\t24 Dec 2026", html), "sh010\t2026-12-24");
  assert.equal(clipboardText("a\tb", "<table><tr><td>a</td></tr></table>"), "a\tb");
  assert.equal(clipboardText("a\tb", ""), "a\tb");
});

test("a column header in another language finds its field by a translation or the stored name (ADR-0119)", () => {
  const translated = {
    ...shot,
    fields: [
      field({ key: "code", label: "Код шота", primaryLabel: "Shot code", names: { ru: "Код шота" } }),
      field({ key: "cut_in", label: "Cut In", names: { ru: "Начало" } }),
    ],
  };
  assert.deepEqual(autoMap(["Shot code", "начало", "Something"], translated), ["code", "cut_in", null]);
});
