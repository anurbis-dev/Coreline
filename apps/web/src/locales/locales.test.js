// Every t("...") key used in the client exists in en.json, and every language file has the same keys.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { CONFIG_PROBLEM_CODES } from "../../../../packages/shared/src/paths/problems.ts";

const src = fileURLToPath(new URL("..", import.meta.url));
const en = JSON.parse(readFileSync(join(src, "locales", "en.json"), "utf8"));

/** @param {string} dir */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    // Vendored Sight files (ADR-0037) carry Sight's own strings, not Coreline's translation keys.
    if (e.isDirectory()) return path === join(src, "vendor") ? [] : sources(path);
    return e.name.endsWith(".js") && !e.name.endsWith(".test.js") ? [path] : [];
  });
}

test("every translation key used in the source is in en.json", () => {
  const used = new Set();
  for (const file of sources(src)) {
    for (const m of readFileSync(file, "utf8").matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(m[1]);
    // Keys chosen at runtime (t(cond ? "a" : "b"), functions that return keys): every "word.word" string literal.
    for (const m of readFileSync(file, "utf8").matchAll(/"([a-z][A-Za-z]*(?:\.[a-z][A-Za-z]*)+)"/g)) used.add(m[1]);
  }
  const missing = [...used].filter((k) => !(k in en));
  assert.deepEqual(missing, []);
  assert.ok(used.size > 10);
});

test("other languages have exactly the English keys", () => {
  for (const file of readdirSync(join(src, "locales")).filter((f) => f.endsWith(".json") && f !== "en.json")) {
    const other = JSON.parse(readFileSync(join(src, "locales", file), "utf8"));
    assert.deepEqual(Object.keys(other).sort(), Object.keys(en).sort(), file);
  }
});

test("every configuration problem code has an English text (ADR-0051)", () => {
  const missing = CONFIG_PROBLEM_CODES.filter((code) => typeof en[`configProblem.${code}`] !== "string");
  assert.deepEqual(missing, []);
  const extra = Object.keys(en).filter((k) => k.startsWith("configProblem.") && !CONFIG_PROBLEM_CODES.includes(/** @type {any} */ (k.slice("configProblem.".length))));
  assert.deepEqual(extra, []);
});
