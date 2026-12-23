import assert from "node:assert/strict";
import { test } from "node:test";
import { fromHtml, importText, moveCell, parseTsv, pasteSize, toHtml, toTsv } from "./grid-cells.js";

const dims = { rows: 10, cols: 4, page: 3 };

test("arrows, Ctrl+arrows, Home/End, pages, Tab wrapping and leaving the grid", () => {
  const at = { row: 5, col: 1 };
  assert.deepEqual(moveCell(at, { key: "ArrowDown" }, dims), { row: 6, col: 1 });
  assert.deepEqual(moveCell(at, { key: "ArrowUp" }, dims), { row: 4, col: 1 });
  assert.deepEqual(moveCell(at, { key: "ArrowLeft" }, dims), { row: 5, col: 0 });
  assert.deepEqual(moveCell(at, { key: "ArrowRight", ctrl: true }, dims), { row: 5, col: 3 });
  assert.deepEqual(moveCell(at, { key: "ArrowDown", ctrl: true }, dims), { row: 9, col: 1 });
  assert.deepEqual(moveCell({ row: 9, col: 1 }, { key: "ArrowDown" }, dims), { row: 9, col: 1 }, "stays at the edge");
  assert.deepEqual(moveCell({ row: 0, col: 0 }, { key: "ArrowLeft" }, dims), { row: 0, col: 0 });
  assert.deepEqual(moveCell(at, { key: "Home" }, dims), { row: 5, col: 0 });
  assert.deepEqual(moveCell(at, { key: "End", ctrl: true }, dims), { row: 9, col: 3 });
  assert.deepEqual(moveCell(at, { key: "PageDown" }, dims), { row: 8, col: 1 });
  assert.deepEqual(moveCell(at, { key: "PageDown" }, { ...dims, page: 50 }), { row: 9, col: 1 });
  assert.deepEqual(moveCell(at, { key: "PageUp" }, { ...dims, page: 50 }), { row: 0, col: 1 });
  assert.deepEqual(moveCell({ row: 5, col: 3 }, { key: "Tab" }, dims), { row: 6, col: 0 });
  assert.deepEqual(moveCell({ row: 5, col: 0 }, { key: "Tab", shift: true }, dims), { row: 4, col: 3 });
  assert.equal(moveCell({ row: 9, col: 3 }, { key: "Tab" }, dims), null);
  assert.equal(moveCell({ row: 0, col: 0 }, { key: "Tab", shift: true }, dims), null);
  assert.deepEqual(moveCell(at, { key: "Enter", shift: true }, dims), { row: 4, col: 1 });
  assert.equal(moveCell(at, { key: "x" }, dims), null);
  assert.equal(moveCell(at, { key: "ArrowDown" }, { rows: 0, cols: 4, page: 1 }), null);
});

test("group rows are stepped over", () => {
  const groups = new Set([0, 3, 4, 9]);
  const skip = (/** @type {number} */ r) => groups.has(r);
  assert.deepEqual(moveCell({ row: 2, col: 0 }, { key: "ArrowDown" }, dims, skip), { row: 5, col: 0 });
  assert.deepEqual(moveCell({ row: 5, col: 0 }, { key: "ArrowUp" }, dims, skip), { row: 2, col: 0 });
  assert.deepEqual(moveCell({ row: 8, col: 0 }, { key: "ArrowDown" }, dims, skip), { row: 8, col: 0 }, "nothing below: stays");
  assert.deepEqual(moveCell({ row: 1, col: 0 }, { key: "Home", ctrl: true }, dims, skip), { row: 1, col: 0 });
  assert.deepEqual(moveCell({ row: 2, col: 3 }, { key: "Tab" }, dims, skip), { row: 5, col: 0 });
});

test("TSV out and back: tabs, line breaks and quotes survive; a last line break adds no row", () => {
  const rows = [
    ["a", "b\tc", 'say "hi"'],
    ["line\nbreak", "", "x"],
  ];
  const text = toTsv(rows);
  assert.equal(text, 'a\t"b\tc"\t"say ""hi"""\n"line\nbreak"\t\tx');
  assert.deepEqual(parseTsv(text), rows);
  assert.deepEqual(parseTsv("1\t2\r\n3\t4\r\n"), [["1", "2"], ["3", "4"]]);
  assert.deepEqual(parseTsv("one"), [["one"]]);
  assert.deepEqual(parseTsv("a\tb\nc"), [["a", "b"], ["c", ""]], "padded to the widest row");
  assert.deepEqual(parseTsv(""), []);
  assert.deepEqual(parseTsv('5" tall\tx'), [['5" tall', "x"]], "a quote inside a cell is text");
  assert.deepEqual(parseTsv('"Hero" shot\n5" plate'), [['"Hero" shot'], ['5" plate']], "a leading quote that does not close the cell is text");
  assert.deepEqual(parseTsv('"\tb\nc\td'), [['"', "b"], ["c", "d"]], "a lone quote swallows nothing");
});

test("how much of a paste lands: one cell fills, a divisor repeats, else once from the corner, cut at the edges", () => {
  assert.deepEqual(pasteSize({ rows: 1, cols: 1 }, { rows: 4, cols: 2 }, { rows: 9, cols: 3 }), { rows: 4, cols: 2, cutRows: 0, cutCols: 0 });
  assert.deepEqual(pasteSize({ rows: 2, cols: 1 }, { rows: 6, cols: 2 }, { rows: 10, cols: 4 }), { rows: 6, cols: 2, cutRows: 0, cutCols: 0 });
  assert.deepEqual(pasteSize({ rows: 4, cols: 3 }, { rows: 1, cols: 1 }, { rows: 2, cols: 2 }), { rows: 2, cols: 2, cutRows: 2, cutCols: 1 });
  assert.deepEqual(pasteSize({ rows: 3, cols: 1 }, { rows: 4, cols: 1 }, { rows: 10, cols: 4 }), { rows: 3, cols: 1, cutRows: 0, cutCols: 0 });
});

test("values as the import reads them back", () => {
  assert.equal(importText("text", "x"), "x");
  assert.equal(importText("number", 1.5), "1.5");
  assert.equal(importText("checkbox", false), "no");
  assert.equal(importText("status", "ip"), "ip");
  assert.equal(importText("entity", { type: "shot", id: 12 }), "shot:#12");
  assert.equal(importText("multi_entity", [{ type: "person", id: 1 }, { type: "group", id: 2 }]), "person:#1; group:#2");
  assert.equal(importText("tags", ["Smith, John", "b"]), '["Smith, John","b"]');
  assert.equal(importText("tags", []), "");
  assert.equal(importText("multi_enum", ["a", "b"]), "a; b");
  assert.equal(importText("date", null), "");
});

test("the HTML part carries exact values back, and only Coreline's", () => {
  const html = toHtml([["Shot <1>", "In progress"]], [["shot:#1", "ip"]], ["entity", "status"]);
  assert.ok(html.includes("<td>Shot &lt;1&gt;</td>"));
  assert.deepEqual(fromHtml(`<meta charset="utf-8">${html}`), { types: ["entity", "status"], rows: [["shot:#1", "ip"]] });
  assert.equal(fromHtml("<table><tr><td>x</td></tr></table>"), null);
  assert.equal(fromHtml('<table data-coreline-cells="{oops">'), null);
});
