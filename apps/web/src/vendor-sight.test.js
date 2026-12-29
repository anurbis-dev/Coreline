// Coreline imports Sight's vendored modules (ADR-0037); the copy moves automatically (.github/workflows/sync-sight.yml).
// This test loads every vendored script and checks that each name Coreline imports from it is still exported, so a
// Sight change that renames or drops one fails CI instead of breaking the review screen at runtime.
// Bare names (three.js, its addons, Spark: ADR-0040) resolve here through the import map in index.html, as in the
// browser, so the map is tested too: a name it does not map, or maps to a missing file, fails the load.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const src = dirname(fileURLToPath(import.meta.url));
const vendor = join(src, "vendor", "sight");

/**
 * A page's import map: bare name (or prefix ending in "/") → a path under apps/web/src.
 * @param {string} page
 */
function importMap(page = "index.html") {
  const html = readFileSync(join(src, page), "utf8");
  const maps = [...html.matchAll(/<script type="importmap">([\s\S]*?)<\/script>/g)];
  assert.equal(maps.length, 1, `${page} has one import map`);
  return /** @type {Record<string, string>} */ (JSON.parse(/** @type {string} */ (maps[0]?.[1])).imports);
}

// The client site opens 3D versions with the same viewer (ADR-0102): its page maps the same names to the same files.
test("client.html carries index.html's import map, before its module script", () => {
  assert.deepEqual(importMap("client.html"), importMap());
  const html = readFileSync(join(src, "client.html"), "utf8");
  assert.ok(html.indexOf('type="importmap"') < html.indexOf('type="module"'), "an import map must come before the first module script");
});

/** @param {string} spec @param {Record<string, string>} map @returns {string | null} a URL path, as the browser resolves it */
function resolveMapped(spec, map) {
  if (Object.hasOwn(map, spec) && !spec.endsWith("/")) return /** @type {string} */ (map[spec]);
  const key = Object.keys(map)
    .filter((k) => k.endsWith("/") && spec.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return key ? map[key] + spec.slice(key.length) : null;
}

const map = importMap();
registerHooks({
  resolve(spec, context, next) {
    const path = /^[@a-z]/i.test(spec) && !spec.startsWith("node:") ? resolveMapped(spec, map) : null;
    return path ? next(pathToFileURL(join(src, path)).href, context) : next(spec, context);
  },
});

/** Vendored files that are not modules: the DRACO decoder's classic worker script, run by DRACOLoader. */
const NOT_MODULES = new Set([join(vendor, "vendor", "jsm", "libs", "draco", "gltf", "draco_wasm_wrapper.js")]);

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
  for (const file of vendored(vendor)) if (!NOT_MODULES.has(file)) await import(pathToFileURL(file).href);
});

test("the import map maps every bare name Sight's viewers import, dynamic imports too, to a vendored file", async () => {
  const { IMPORT_MAP, moduleNames } = await import(pathToFileURL(resolve(src, "../../../tools/dev/sync-sight.mjs")).href);
  // The same names and files as Sight's own map, under /vendor/sight/.
  assert.deepEqual(map, Object.fromEntries(Object.entries(IMPORT_MAP).map(([k, v]) => [k, `/vendor/sight/${v}`])));
  for (const file of vendored(vendor)) {
    if (NOT_MODULES.has(file)) continue;
    for (const spec of moduleNames(readFileSync(file, "utf8"))) {
      if (spec.startsWith(".")) continue;
      const path = resolveMapped(spec, map);
      assert.ok(path, `${relative(src, file)} imports "${spec}", which index.html's import map does not map`);
      assert.ok(existsSync(join(src, path)), `"${spec}" maps to ${path}, which is not vendored`);
    }
  }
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

test("Sight still marks its notes on the bar's track as .an-mk[data-t] (note marks skip those frames, ADR-0123)", () => {
  const text = readFileSync(join(src, "vendor/sight/annotate.js"), "utf8");
  assert.match(text, /querySelector\("\.vbar \.vtrack"\)/);
  assert.match(text, /<i class="an-mk note/);
  assert.match(text, / data-t="\$\{t\}" data-note=/);
});

test("Sight's compare still takes host marks, calls onHostMark and asks store.video.scrubAudio (ADR-0123 amendment, ADR-0116)", () => {
  const text = readFileSync(join(src, "vendor/sight/compare.js"), "utf8");
  // The returned API names setHostMarks; a press hands the host's own mark objects back.
  assert.match(text, /return \{[^}]*\bsetHostMarks\b/);
  assert.match(text, /host\.onHostMark\?\.\(g\.items\.map\(\(it\) => it\.h\.m\)\)/);
  // A lane is matched as a string, so Coreline's asset ids work; times are that clip's own.
  assert.match(text, /String\(x\.id\) === String\(h\.lane\)/);
  assert.match(text, /host\.store\?\.video\?\.scrubAudio/);
});
