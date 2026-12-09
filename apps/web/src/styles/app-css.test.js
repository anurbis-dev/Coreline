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
