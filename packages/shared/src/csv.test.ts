import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { CSV_BOM, csvLine, exportText, guessSeparator, parseCsv } from "./csv.ts";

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

describe("CSV writing (ADR-0084)", () => {
  test("quotes cells with the separator, quotes or line breaks and round-trips through the parser", () => {
    const cells = ["plain", "a,b", 'say "hi"', "two\nlines", "semi;colon", ""];
    const line = csvLine(cells);
    assert.equal(line, 'plain,"a,b","say ""hi""","two\nlines",semi;colon,\r\n');
    assert.deepEqual(parseCsv(line), [cells]);
    assert.equal(csvLine(["semi;colon", "a,b"], ";"), '"semi;colon";a,b\r\n');
    assert.deepEqual(parseCsv(CSV_BOM + csvLine(cells, "\t"), "\t"), [cells]);
  });

  test("display values per field type", () => {
    const choices = new Map([["ip", "In progress"], ["fin", "Final"]]);
    const names: Record<string, string> = { "asset:1": "Tree", "asset:2": "Rock" };
    const ctx = { choices, linkName: (r: { type: string; id: number }) => names[`${r.type}:${r.id}`] };
    assert.equal(exportText("number", 1001), "1001");
    assert.equal(exportText("currency", 1234.5), "1234.5");
    assert.equal(exportText("duration", 5400), "5400");
    assert.equal(exportText("percent", -12.5), "-12.5");
    assert.equal(exportText("timecode", 24 * 3661 + 5, { fps: 24 }), "01:01:01:05");
    assert.equal(exportText("checkbox", true), "true");
    assert.equal(exportText("checkbox", null), "false");
    assert.equal(exportText("date", "2026-12-31"), "2026-12-31");
    assert.equal(exportText("datetime", "2026-12-31T09:00:00.000Z"), "2026-12-31T09:00:00.000Z");
    assert.equal(exportText("status", "ip", ctx), "In progress");
    assert.equal(exportText("status", "gone", ctx), "gone");
    assert.equal(exportText("multi_enum", ["ip", "fin"], ctx), "In progress, Final");
    assert.equal(exportText("tags", ["hero", "night"]), "hero, night");
    assert.equal(exportText("entity", { type: "asset", id: 1 }, ctx), "Tree");
    // A linked record the reader may not see leaves no trace.
    assert.equal(exportText("entity", { type: "asset", id: 9 }, ctx), "");
    assert.equal(exportText("multi_entity", [{ type: "asset", id: 1 }, { type: "asset", id: 9 }, { type: "asset", id: 2 }], ctx), "Tree, Rock");
    assert.equal(exportText("date_ranges", [{ from: "2026-01-01", to: "2026-01-01" }, { from: "2026-02-01", to: "2026-02-03" }]), "2026-01-01, 2026-02-01/2026-02-03");
    assert.equal(exportText("link_terms", [{ id: 12, kind: "ss", lag: 2 }, { id: 15, kind: "fs", lag: -1 }]), "#12 SS +2, #15 -1");
    assert.equal(exportText("file", { id: 3, name: "plate.exr", size: 1 }), "plate.exr");
    assert.equal(exportText("text", null), "");
    assert.equal(exportText("text", "plain"), "plain");
  });

  test("text that a spreadsheet would run as a formula is defused; numbers keep their sign", () => {
    assert.equal(exportText("text", "=HYPERLINK(\"x\")"), "'=HYPERLINK(\"x\")");
    assert.equal(exportText("text", "+1"), "'+1");
    assert.equal(exportText("text", "@SUM(A1)"), "'@SUM(A1)");
    assert.equal(exportText("number", -5), "-5");
    assert.equal(exportText("entity", { type: "a", id: 1 }, { linkName: () => "=cmd" }), "'=cmd");
  });
});
