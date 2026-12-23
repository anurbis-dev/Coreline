// The stylesheet parses as written: braces balance and no rule starts inside another (outside @media and the like).
// A merge that cuts a rule in half breaks every rule after it, silently: this catches it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("app.css: every rule is closed before the next one starts", () => {
  const text = readFileSync(new URL("./app.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
  /** @type {string[]} */
  const stack = [];
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    const top = stack.length === 0 || stack.every((s) => s.startsWith("@"));
    // A selector at the start of a line opens a rule: allowed at the top level or directly inside an at-rule.
    if (/^\S/.test(line) && !line.startsWith("}") && !line.startsWith("@") && !line.startsWith(",") && line.includes("{")) {
      assert.ok(top, `line ${i + 1} starts a rule inside another: ${line.trim()}`);
    }
    for (const ch of line) {
      if (ch === "{") stack.push(line.trim().startsWith("@") ? "@" : "rule");
      else if (ch === "}") {
        assert.ok(stack.length, `line ${i + 1} closes more than it opened`);
        stack.pop();
      }
    }
  }
  assert.equal(stack.length, 0, "every block is closed");
});

// A phone's grid toolbar once ran past the screen's edge, so Filter and Fields could not be reached: an input keeps
// its own minimum width under `flex: 1`, and the toolbar's parts did not wrap. These rules keep every control on screen.
test("app.css: on a phone the toolbar wraps and its search can shrink", () => {
  const text = readFileSync(new URL("./app.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // Every block of the phone media query (the stylesheet has several), each up to the brace that closes it.
  let block = "";
  for (let start = text.indexOf("@media (max-width: 40rem)"); start >= 0; start = text.indexOf("@media (max-width: 40rem)", start + 1)) {
    let depth = 0;
    for (let i = text.indexOf("{", start); i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) {
        block += text.slice(text.indexOf("{", start) + 1, i) + "\n";
        break;
      }
    }
  }
  assert.ok(block, "the phone media query exists");
  /** @param {string} selector */
  const rulesOf = (selector) =>
    [...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(",").some((s) => s.trim() === selector)).map((m) => m[2]).join(";");
  for (const part of [".ct-toolbar__left", ".ct-toolbar__right", ".ct-toolbar__tools"]) {
    assert.match(rulesOf(part), /flex-wrap:\s*wrap/, `${part} wraps on a phone`);
  }
  assert.match(rulesOf(".ct-toolbar__search"), /min-width:\s*0/, "the search may shrink below its own width");
});
