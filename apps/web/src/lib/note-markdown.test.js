import { test } from "node:test";
import assert from "node:assert/strict";
import { inline, noteBlocks, safeHref } from "./note-markdown.js";

test("note blocks: headings, lists, paragraphs (ADR-0074)", () => {
  assert.deepEqual(noteBlocks("# Title\nfirst line\nsecond\n\n- one\n- two\n1. a\n2) b\n### Small"), [
    { t: "h", level: 1, c: [{ t: "text", v: "Title" }] },
    { t: "p", c: [{ t: "text", v: "first line second" }] },
    { t: "ul", items: [[{ t: "text", v: "one" }], [{ t: "text", v: "two" }]] },
    { t: "ol", items: [[{ t: "text", v: "a" }], [{ t: "text", v: "b" }]] },
    { t: "h", level: 3, c: [{ t: "text", v: "Small" }] },
  ]);
  assert.deepEqual(noteBlocks("#### four\n#nospace"), [{ t: "p", c: [{ t: "text", v: "#### four #nospace" }] }], "only #, ## and ### with a space");
  assert.deepEqual(noteBlocks("- item\n  continued"), [{ t: "ul", items: [[{ t: "text", v: "item" }, { t: "text", v: " " }, { t: "text", v: "continued" }]] }]);
  assert.deepEqual(noteBlocks(""), []);
  assert.deepEqual(noteBlocks(null), []);
  assert.deepEqual(noteBlocks("a\r\n\r\nb").length, 2);
});

test("inline: bold, italic, links; unclosed marks and escapes stay text", () => {
  assert.deepEqual(inline("a **b** *c* _d_"), [
    { t: "text", v: "a " },
    { t: "b", c: [{ t: "text", v: "b" }] },
    { t: "text", v: " " },
    { t: "i", c: [{ t: "text", v: "c" }] },
    { t: "text", v: " " },
    { t: "i", c: [{ t: "text", v: "d" }] },
  ]);
  assert.deepEqual(inline("**bold _and italic_**")[0], { t: "b", c: [{ t: "text", v: "bold " }, { t: "i", c: [{ t: "text", v: "and italic" }] }] });
  assert.deepEqual(inline("2 * 3 * 4"), [{ t: "text", v: "2 * 3 * 4" }]);
  assert.deepEqual(inline("Check sh010_comp_v002 now"), [{ t: "text", v: "Check sh010_comp_v002 now" }], "underscores inside words stay");
  assert.deepEqual(inline("_sh010_comp_ done"), [{ t: "i", c: [{ t: "text", v: "sh010_comp" }] }, { t: "text", v: " done" }]);
  assert.deepEqual(inline("**open"), [{ t: "text", v: "**open" }]);
  assert.deepEqual(inline("\\*not\\*"), [{ t: "text", v: "*not*" }]);
  assert.deepEqual(inline("see [docs](https://example.com/a?b=1)"), [
    { t: "text", v: "see " },
    { t: "a", href: "https://example.com/a?b=1", c: [{ t: "text", v: "docs" }] },
  ]);
  assert.deepEqual(inline("[shots](/projects/1/shot)")[0], { t: "a", href: "/projects/1/shot", c: [{ t: "text", v: "shots" }] });
});

test("only safe links are links; markup is text", () => {
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("JAVASCRIPT:alert(1)"), null);
  assert.equal(safeHref("data:text/html,x"), null);
  assert.equal(safeHref("//evil.example"), null);
  assert.equal(safeHref("/\\evil.example/login"), null, "browsers read /\\ as //");
  assert.equal(safeHref("/projects/1?x=a\\b"), null);
  assert.equal(safeHref("mailto:a@b.c"), "mailto:a@b.c");
  assert.deepEqual(inline("[x](javascript:alert(1))"), [{ t: "text", v: "[x](javascript:alert(1))" }]);
  assert.deepEqual(inline("[click](javascript:void)"), [{ t: "text", v: "click" }]);
  assert.deepEqual(inline("<img src=x onerror=alert(1)>"), [{ t: "text", v: "<img src=x onerror=alert(1)>" }]);
});
