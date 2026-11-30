// Coreline imports Sight's vendored modules (ADR-0037); the copy moves automatically (.github/workflows/sync-sight.yml).
// This test loads every vendored script and checks that each name Coreline imports from it is still exported, so a
// Sight change that renames or drops one fails CI instead of breaking the review screen at runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const src = dirname(fileURLToPath(import.meta.url));
const vendor = join(src, "vendor", "sight");

/** @param {string} dir @returns {string[]} */
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return path === join(src, "vendor") ? [] : files(path);
    return e.name.endsWith(".js") && !e.name.endsWith(".test.js") ? [path] : [];
  });
}

/** @param {string} dir @returns {string[]} */
function vendored(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return vendored(path);
    return e.name.endsWith(".js") ? [path] : [];
  });
}

test("every vendored Sight module loads", async () => {
  for (const file of vendored(vendor)) await import(pathToFileURL(file).href);
});

test("every name Coreline imports from Sight's modules is exported", async () => {
  const uses = [];
  for (const file of files(src)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']*vendor\/sight\/[^"']+)["']/g)) {
      const names = m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean);
      uses.push({ from: relative(src, file), module: resolve(dirname(file), m[2]), names });
    }
  }
  assert.ok(uses.length > 0, "no imports from vendor/sight found");
  for (const u of uses) {
    const mod = await import(pathToFileURL(u.module).href);
    for (const name of u.names) assert.ok(name in mod, `${u.from} imports ${name} from ${relative(src, u.module)}, which no longer exports it`);
  }
});
