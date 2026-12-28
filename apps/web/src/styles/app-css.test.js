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

// On a phone Sight's two drawing toolbars once covered two-thirds of the frame, so a first stroke in the middle landed
// on a toolbar (ADR-0042 amendment). Below the annotator's breakpoint (.an-narrow) they are docked above the picture,
// one row each that scrolls sideways, every control at least 40 px; wider frames keep Sight's floating toolbars.
test("app.css: on a narrow frame the drawing toolbars dock above the picture in scrolling rows", () => {
  const text = readFileSync(new URL("./app.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // Selectors split at top-level commas only (`:is(a, b)` stays one selector).
  /** @param {string} list */
  const split = (list) => {
    const out = [""];
    let depth = 0;
    for (const ch of list) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      if (ch === "," && depth === 0) out.push("");
      else out[out.length - 1] += ch;
    }
    return out.map((s) => s.trim());
  };
  const rules = [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: split(m[1]), body: m[2] }));
  /** @param {string} selector */
  const rulesOf = (selector) => rules.filter((r) => r.selectors.includes(selector)).map((r) => r.body).join(";");
  const top = ".ct-review__light.an-host.an-narrow > .an-top";
  // Only under .an-narrow: no rule outside it touches Sight's toolbars, so the desktop layout is Sight's own.
  for (const r of rules) {
    for (const s of r.selectors) if (/\.an-(top|bar|props|tool)\b/.test(s) && !s.startsWith(".ct-review__bar")) assert.match(s, /\.an-narrow\b/, `${s} applies on narrow frames only`);
  }
  assert.match(rulesOf(top), /position:\s*static/, "the toolbars leave the picture (a flex row of the frame)");
  assert.match(rulesOf(top), /order:\s*-1/, "above the stage");
  assert.match(rulesOf(".ct-review__light.an-narrow > .ct-review__bar"), /order:\s*-2/, "under the frame's own bar");
  assert.match(rulesOf(`${top}[hidden]`), /display:\s*none/, "hidden while not drawing");
  const row = rulesOf(`${top} > :is(.an-bar, .an-props)`);
  assert.match(row, /flex-wrap:\s*nowrap/, "each toolbar is one row");
  assert.match(row, /overflow-x:\s*auto/, "that scrolls sideways");
  assert.match(rulesOf(".ct-review__light"), /--ct-an-tool:\s*max\(2\.5rem,\s*var\(--ct-touch\)\)/, "a control is at least 40 px");
  for (const part of [".an-tool", ".an-pc", ".an-sw i"]) {
    const body = rulesOf(`${top} ${part}`);
    assert.match(body, /width:\s*var\(--ct-an-tool\)/, `${part} is a finger wide`);
    assert.match(body, /height:\s*var\(--ct-an-tool\)/, `${part} is a finger tall`);
  }
  for (const part of [".an-num", ".an-tg", ".an-psel select", ".an-seg button"]) {
    assert.match(rulesOf(`${top} :is(.an-num, .an-tg, .an-psel select, .an-seg button)`), /min-height:\s*var\(--ct-an-tool\)/, `${part} is a finger tall`);
  }
  // The version compare's annotator (ADR-0111): every docking rule holds there too, under the compare's own bar.
  const cmpTop = ".ct-compare > .cmp.an-host.an-narrow > .an-top";
  for (const r of rules) {
    for (const s of r.selectors) if (s.startsWith(top)) assert.ok(r.selectors.includes(cmpTop + s.slice(top.length)), `${s} also docks the compare's toolbars`);
  }
  assert.match(rulesOf(".ct-compare > .cmp.an-narrow > .cmp-bar"), /order:\s*-2/, "the compare's bar stays on top");
});

test("client.css: the client's phone frame grows by the docked toolbars while drawing", () => {
  const text = readFileSync(new URL("./client.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const m = text.match(/\.ct-client-review__frame\.an-narrow:has\(> \.an-top:not\(\[hidden\]\)\)\s*\{([^}]*)\}/);
  assert.ok(m, "the rule exists");
  assert.match(m[1], /height:\s*calc\(56\.25vw \+ 2 \* var\(--ct-touch\) \+ 2 \* \(var\(--ct-an-tool\) \+ 5px\)\)/, "the picture keeps its 16:9 size");
});

// A 3D model's canvas follows its frame's width (ADR-0102): the docked toolbars' rows must never widen the frame, or
// the frame stops being narrow, the toolbars float again, and the layout loops (seen on an iPhone 13).
test("client.css: the docked toolbars never widen the client's phone layout", () => {
  const text = readFileSync(new URL("./client.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const phone = text.slice(text.indexOf("@media (max-width: 48rem)"));
  assert.match(phone.match(/\.ct-client-review\s*\{([^}]*)\}/)?.[1] ?? "", /min-width:\s*0/);
  assert.match(phone.match(/\.ct-client-review__frame\s*\{([^}]*)\}/)?.[1] ?? "", /max-width:\s*100%/);
});

// The query field drill-down list (ADR-0104): rows once sized their own columns, so statuses did not line up and long
// ones were cut. The list is one grid as wide as its columns, and each row a subgrid of it.
test("app.css: the drill-down list's rows share the list's columns", () => {
  const text = readFileSync(new URL("./app.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector) => text.slice(text.indexOf(`${selector} {`), text.indexOf("}", text.indexOf(`${selector} {`)));
  assert.match(rule(".ct-drill__list"), /width: max-content;/);
  assert.match(rule(".ct-drill__list > .ct-record__linked-row"), /grid-template-columns: subgrid;/);
});
