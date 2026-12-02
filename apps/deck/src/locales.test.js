// Every t("...") key used in Deck, in the window's JavaScript and in the Rust shell, exists in en.json.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const app = fileURLToPath(new URL("..", import.meta.url));
const en = JSON.parse(readFileSync(join(app, "src", "locales", "en.json"), "utf8"));

/**
 * @param {string} dir
 * @param {string} ext
 * @returns {string[]}
 */
function sources(dir, ext) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path, ext);
    return entry.name.endsWith(ext) && !entry.name.endsWith(".test.js") ? [path] : [];
  });
}

test("every translation key used in the window and the shell is in en.json", () => {
  const used = new Set();
  for (const file of [...sources(join(app, "src"), ".js"), ...sources(join(app, "src-tauri", "src"), ".rs")]) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(match[1]);
  }
  const missing = [...used].filter((key) => !(key in en));
  assert.deepEqual(missing, []);
  // The tray menu and the window title come from the shell.
  for (const key of ["app.title", "tray.open", "tray.quit", "window.placeholder"]) assert.ok(used.has(key), key);
});
