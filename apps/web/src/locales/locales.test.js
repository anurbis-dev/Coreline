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

/** Every language file but English: [file name, messages]. */
const others = readdirSync(join(src, "locales"))
  .filter((f) => f.endsWith(".json") && f !== "en.json")
  .map((f) => /** @type {[string, Record<string, any>]} */ ([f, JSON.parse(readFileSync(join(src, "locales", f), "utf8"))]));

// Sight's labels (ADR-0037, ADR-0115) have their English text in Sight's own labels.js, not in en.json: a language
// file translates them as `sight.<key>`, and a label it lacks shows in Sight's English.
const SIGHT = "sight.";

/** @param {string} text */
const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

/** The `{name}`s of a message; for a plural one, those of its `other` form, which every form must have. */
const wanted = (/** @type {any} */ message) => placeholders(typeof message === "string" ? message : message.other);

test("other languages have exactly the English keys, plus Sight's", () => {
  assert.ok(others.length > 0);
  for (const [file, other] of others) {
    const own = Object.keys(other).filter((k) => !k.startsWith(SIGHT));
    assert.deepEqual(own.filter((k) => !(k in en)), [], `${file}: keys English does not have`);
    assert.deepEqual(Object.keys(en).filter((k) => !(k in other)), [], `${file}: English keys it lacks`);
  }
});

test("translations keep every placeholder and plural shape of the English", () => {
  for (const [file, other] of others) {
    const language = file.replace(/\.json$/, "");
    const forms = new Intl.PluralRules(language).resolvedOptions().pluralCategories;
    const problems = [];
    for (const [key, source] of Object.entries(en)) {
      const message = other[key];
      if (message === undefined) continue;
      if (typeof source === "string") {
        if (typeof message !== "string") problems.push(`${key}: a plural for a plain message`);
        else if (placeholders(message) !== placeholders(source)) problems.push(`${key}: {${placeholders(message)}} instead of {${placeholders(source)}}`);
        continue;
      }
      // A plural message has every form the language's plural rules can pick; each form names the same {count}
      // and the rest as English's `other` (21 is "one" in Russian, so a form cannot drop the number).
      if (typeof message === "string") problems.push(`${key}: a plain message for a plural`);
      else {
        for (const form of forms) if (typeof message[form] !== "string") problems.push(`${key}: no "${form}" form`);
        for (const [form, text] of Object.entries(message)) if (placeholders(text) !== wanted(source)) problems.push(`${key}.${form}: {${placeholders(text)}} instead of {${wanted(source)}}`);
      }
    }
    assert.deepEqual(problems, [], file);
  }
});

test("translated Sight labels exist in the vendored Sight and keep their placeholders", async () => {
  const { LABELS } = await import("../vendor/sight/labels.js");
  /** @param {string} key */
  const sightSource = (key) => (key in LABELS ? LABELS[key] : key + "_other" in LABELS ? { other: LABELS[key + "_other"] } : undefined);
  for (const [file, other] of others) {
    const problems = [];
    for (const [key, message] of Object.entries(other)) {
      if (!key.startsWith(SIGHT)) continue;
      const source = sightSource(key.slice(SIGHT.length));
      if (source === undefined) problems.push(`${key}: not a Sight label any more`);
      else for (const text of typeof message === "string" ? [message] : Object.values(message)) if (placeholders(text) !== wanted(source)) problems.push(`${key}: {${placeholders(text)}} instead of {${wanted(source)}}`);
    }
    assert.deepEqual(problems, [], file);
  }
});

// Literal user-facing text outside the translation layer (rule 7): text children of h(), and title, placeholder,
// aria-label, alt and label values, written as string literals. Translation keys pass; so do the deliberate literals
// below (technical examples in placeholders, product names), each one a real exception rather than missing text.
const NOT_TRANSLATED = new Set([
  "#RRGGBB",
  "https://",
  "Node.js",
  "Python",
  "projects",
  "variant",
  "blend, ma",
  "shot",
  "shot_comp",
  "render",
  "comper",
  "task_assigned",
  "@shot_root/comp/{shot.code}_v{version}.{ext}",
  "OCIO=/studio/ocio/config.ocio",
  "https://login.microsoftonline.com/<tenant>/v2.0",
]);

test("no user-facing literal text outside the translation layer", () => {
  const patterns = [
    /\b(?:title|placeholder|"aria-label"|alt|label)\s*:\s*"([^"]*[A-Za-z]{2,}[^"]*)"/g,
    /\.(?:textContent|title|placeholder|ariaLabel|innerText)\s*=\s*"([^"]*[A-Za-z]{2,}[^"]*)"/g,
    /setAttribute\(\s*"(?:title|aria-label|placeholder|alt)"\s*,\s*"([^"]*[A-Za-z]{2,}[^"]*)"/g,
    /\bh\(\s*"[a-z0-9]+"\s*,\s*(?:\{[^{}]*\}|null)\s*,\s*"([^"]*[A-Za-z]{2,}[^"]*)"/g,
  ];
  const found = [];
  for (const file of sources(src)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
      for (const re of patterns)
        for (const m of line.matchAll(re)) if (!(m[1] in en) && !NOT_TRANSLATED.has(m[1])) found.push(`${file.slice(src.length)}:${i + 1} ${m[1]}`);
    });
  }
  assert.deepEqual(found, []);
});

test("every configuration problem code has an English text (ADR-0051)", () => {
  const missing = CONFIG_PROBLEM_CODES.filter((code) => typeof en[`configProblem.${code}`] !== "string");
  assert.deepEqual(missing, []);
  const extra = Object.keys(en).filter((k) => k.startsWith("configProblem.") && !CONFIG_PROBLEM_CODES.includes(/** @type {any} */ (k.slice("configProblem.".length))));
  assert.deepEqual(extra, []);
});
