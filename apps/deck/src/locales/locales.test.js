// Every t("...") key used in Deck exists in en.json, and so does every status label the tray and window build.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const src = fileURLToPath(new URL("..", import.meta.url));
const en = JSON.parse(readFileSync(join(src, "locales", "en.json"), "utf8"));

/** @param {string} dir */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return (entry.name.endsWith(".js") || entry.name.endsWith(".cjs")) && !entry.name.endsWith(".test.js") ? [path] : [];
  });
}

test("every translation key used in the source is in en.json", () => {
  const used = new Set();
  for (const file of sources(src)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(match[1]);
  }
  const missing = [...used].filter((key) => !(key in en));
  assert.deepEqual(missing, []);
  assert.ok(used.size > 10);
});

test("every status has a label", () => {
  for (const status of ["online", "connecting", "offline", "signedOut"]) assert.equal(typeof en[`status.${status}`], "string", status);
});

test("Russian has exactly English's keys and the same placeholders (ADR-0115)", () => {
  const ru = JSON.parse(readFileSync(join(src, "locales", "ru.json"), "utf8"));
  assert.deepEqual(Object.keys(ru).sort(), Object.keys(en).sort());
  /** @param {string} text */
  const names = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of Object.keys(en)) assert.deepEqual(names(ru[key]), names(en[key]), key);
});
