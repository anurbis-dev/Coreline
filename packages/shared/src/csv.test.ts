import { test } from "node:test";
import assert from "node:assert/strict";
import { guessSeparator, parseCsv } from "./csv.ts";

test("quotes, doubled quotes, line breaks inside quotes, CRLF, a BOM", () => {
  assert.deepEqual(parseCsv('﻿code,note\r\nsh010,"a, b"\r\nsh020,"say ""hi""\nthen go"\n'), [
    ["code", "note"],
    ["sh010", "a, b"],
    ["sh020", 'say "hi"\nthen go'],
  ]);
  assert.deepEqual(parseCsv("a,,c"), [["a", "", "c"]]);
  assert.deepEqual(parseCsv(""), []);
});

test("the separator a spreadsheet chose", () => {
  assert.equal(guessSeparator("code;status;cut in\nsh010;ip;1001"), ";");
  assert.equal(guessSeparator("code\tstatus"), "\t");
  assert.equal(guessSeparator('"a;b",c'), ",");
  assert.deepEqual(parseCsv("code;cut\nsh010;1,5"), [
    ["code", "cut"],
    ["sh010", "1,5"],
  ]);
});
