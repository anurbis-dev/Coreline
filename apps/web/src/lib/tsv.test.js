import { test } from "node:test";
import assert from "node:assert/strict";
import { toTsv, tsvCell } from "./tsv.js";

test("cells keep plain text and turn tabs and line breaks into spaces", () => {
  assert.equal(tsvCell("SH010"), "SH010");
  assert.equal(tsvCell("a\tb\r\nc"), "a b c");
});

test("text a spreadsheet would run as a formula gets an apostrophe; numbers do not", () => {
  assert.equal(tsvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(tsvCell("+cmd"), "'+cmd");
  assert.equal(tsvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(tsvCell("-x"), "'-x");
  assert.equal(tsvCell("-5"), "-5");
  assert.equal(tsvCell("+1.5"), "+1.5");
});

test("a cell with a double quote is quoted with its quotes doubled", () => {
  assert.equal(tsvCell('"Hero" pass 2'), '"""Hero"" pass 2"');
});

test("rows join with tabs and line breaks", () => {
  assert.equal(toTsv([["Code", "Status"], ["SH010", "In progress"]]), "Code\tStatus\nSH010\tIn progress");
});
