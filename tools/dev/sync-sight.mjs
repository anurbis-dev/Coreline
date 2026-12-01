#!/usr/bin/env node
// Copies the files Coreline shares with Sight from a pinned Sight commit (ADR-0037).
//
// Sight (https://github.com/anurbis-dev/sight-media-viewer) is the source of the review format's shared code: the
// merge rules and drawing primitives in review-core.js, and its merge test cases. Coreline keeps exact copies, never
// edited here, and records the commit and each file's SHA-256 in apps/web/src/vendor/sight/VERSION:
//   npm run sync:sight -- --from <Sight checkout> [--commit <sha>]   copy the files at that commit (default: the
//                                                                    pinned one) and rewrite VERSION
//   npm run sync:sight -- --check                                    exit 1 when a copy is missing or was edited
// The checkout's working tree does not matter: files are read with `git show <commit>:<path>`.
// No dependencies.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const VERSION_FILE = "apps/web/src/vendor/sight/VERSION";
const VENDOR_DIR = "apps/web/src/vendor/sight";

/**
 * [path in Sight, path in Coreline]: the files asked for. The sync also copies every module a copied script imports,
 * by a relative path (`./x.js`, `../x.js`) or a bare name in IMPORT_MAP (`three/addons/x.js`), at the same place
 * under the vendor folder, so a new import in Sight is picked up without editing this list; VERSION records the
 * whole set.
 */
export const FILES = [
  ["app/static/review-core.js", "apps/web/src/vendor/sight/review-core.js"],
  // The annotator and the 2D viewers (PLAN-coreline R2), with every module they import, in Sight's own layout so
  // their relative imports resolve unchanged.
  ...[
    "annotate.js",
    "caption-plate.js",
    // Version compare (ADR-0043): stack / swipe / tiles with one clock, hosted by the review screen.
    "compare.js",
    "cursors.js",
    "key-help.js",
    "keys.js",
    "labels.js",
    "video-cache-bar.js",
    "viewer-input.js",
    "viewers/image.js",
    "viewers/model3d.js",
    "viewers/scrub-audio.js",
    "viewers/video-bar.js",
    "viewers/video-cache.js",
    "viewers/video.js",
    "viewers/view2d.js",
    "viewers/viewer.js",
  ].map((f) => [`app/static/${f}`, `apps/web/src/vendor/sight/${f}`]),
  // The 3D viewer's runtime files that no import names: the DRACO decoder, which DRACOLoader fetches from its folder
  // (model3d.js dracoPath) and runs in a worker. The WebAssembly build only; every browser Coreline supports has it.
  ...["jsm/libs/draco/gltf/draco_decoder.wasm", "jsm/libs/draco/gltf/draco_wasm_wrapper.js"].map((f) => [`app/static/vendor/${f}`, `apps/web/src/vendor/sight/vendor/${f}`]),
  ["tests/fixtures/merge_cases.json", "apps/server/src/review/fixtures/merge_cases.json"],
];

/**
 * Bare module names in Sight's scripts and where they live under app/static/ (Sight's import map: three.js, its
 * addons and Spark, vendored by Sight in app/static/vendor/). The sync follows these imports like relative ones;
 * Coreline's index.html maps the same names to the same files under /vendor/sight/ (ADR-0040, checked by
 * apps/web/src/vendor-sight.test.js). A key ending in "/" maps a prefix, as an import map does.
 */
export const IMPORT_MAP = {
  three: "vendor/three.module.js",
  "three/addons/": "vendor/jsm/",
  "@sparkjsdev/spark": "vendor/spark.module.js",
};

/** The file under app/static/ a bare name resolves to through IMPORT_MAP, or null when the map does not name it. */
export function resolveBare(spec) {
  if (Object.hasOwn(IMPORT_MAP, spec) && !spec.endsWith("/")) return IMPORT_MAP[spec];
  let best = null;
  for (const key of Object.keys(IMPORT_MAP)) if (key.endsWith("/") && spec.startsWith(key) && (!best || key.length > best.length)) best = key;
  return best ? IMPORT_MAP[best] + spec.slice(best.length) : null;
}

const HEADER = [
  "# Files copied from Sight (https://github.com/anurbis-dev/sight-media-viewer), never edited here (ADR-0037).",
  "# Update: npm run sync:sight -- --from <Sight checkout> --commit <sha>. Check: npm run sync:sight -- --check.",
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** The pinned commit and the recorded files: { commit, files: [{ from, to, sha256 }] }. */
export function readVersion() {
  const text = readFileSync(join(REPO, VERSION_FILE), "utf8");
  let commit = null;
  const files = [];
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === "commit") commit = parts[1] ?? null;
    else if (parts[0] === "file" && parts.length === 5 && parts[3] === "sha256") files.push({ from: parts[1], to: parts[2], sha256: parts[4] });
  }
  return { commit, files };
}

/**
 * Every module name a script imports or re-exports, relative or bare (`./x.js`, `three/addons/x.js`; not URLs):
 * `import … from "x"`, `import "x"`, `import("x")`, `export … from "x"`. A `?query` or `#hash` is dropped. Lines
 * that are comments (starting with `//`, `/*` or a JSDoc `*`) are skipped, so a documented example such as three's
 * `@three_import` lines is not followed; a trailing comment on a code line is not parsed. A missed import fails
 * apps/web/src/vendor-sight.test.js, which loads every module.
 */
export function moduleNames(text) {
  text = text.replace(/^[ \t]*(?:\/\/|\/\*|\*).*$/gm, "");
  const out = new Set();
  const re = /(?<![.\w$])(?:import\s*(?:[^'"`()]*?\bfrom\s*)?|import\s*\(\s*|export\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*)(['"`])((?:\.{1,2}\/|[@a-z])[^'"`$]*)\1/g;
  for (const m of text.matchAll(re)) if (!/^[a-z][a-z0-9+.-]*:/i.test(m[2])) out.add(m[2].replace(/[?#].*$/, ""));
  return [...out];
}

/**
 * The vendored files a script's imports name, as paths in Coreline (`to`) and in Sight (`src`): relative ones beside
 * it, bare ones through IMPORT_MAP. A bare name the map does not know is an error: Coreline could not load it.
 */
export function importedFiles(text, to, src) {
  return moduleNames(text).map((spec) => {
    if (/^\.{1,2}\//.test(spec)) return { spec, to: posix.join(posix.dirname(to), spec), src: src && posix.join(posix.dirname(src), spec) };
    const file = resolveBare(spec);
    if (!file) throw new Error(`${src ?? to} imports "${spec}", which IMPORT_MAP in tools/dev/sync-sight.mjs does not map`);
    return { spec, to: posix.join(VENDOR_DIR, file), src: posix.join("app/static", file) };
  });
}

/** Vendored files on disk: everything under the vendor folder but Coreline's own `*.d.ts` beside them. */
function vendoredFiles(dir = VENDOR_DIR) {
  if (!existsSync(join(REPO, dir))) return [];
  return readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = posix.join(dir, e.name);
    if (e.isDirectory()) return vendoredFiles(rel);
    return e.name.endsWith(".d.ts") || e.name === "VERSION" ? [] : [rel];
  });
}

/** Problems with the copies, as messages; empty when every copy is exactly what VERSION records. */
export function check() {
  const problems = [];
  if (!existsSync(join(REPO, VERSION_FILE))) return [`${VERSION_FILE} is missing`];
  const v = readVersion();
  if (!v.commit || !/^[0-9a-f]{40}$/.test(v.commit)) problems.push(`${VERSION_FILE} names no full commit hash`);
  const recorded = new Map(v.files.map((f) => [f.to, f]));
  for (const [from, to] of FILES) {
    const r = recorded.get(to);
    if (!r || r.from !== from) problems.push(`${to}: not recorded in ${VERSION_FILE} (run the sync)`);
  }
  for (const f of v.files) {
    if (!existsSync(join(REPO, f.to))) {
      problems.push(`${f.to}: missing`);
      continue;
    }
    const bytes = readFileSync(join(REPO, f.to));
    if (sha256(bytes) !== f.sha256) problems.push(`${f.to}: differs from Sight ${v.commit} (vendored files are never edited; run the sync)`);
    if (!f.to.endsWith(".js")) continue;
    let deps = [];
    try {
      deps = importedFiles(bytes.toString("utf8"), f.to, f.from);
    } catch (e) {
      problems.push(`${f.to}: ${e.message}`);
    }
    for (const d of deps) if (!recorded.has(d.to)) problems.push(`${f.to}: imports ${d.spec}, which is not vendored (run the sync)`);
  }
  for (const file of vendoredFiles()) if (!recorded.has(file)) problems.push(`${file}: not recorded in ${VERSION_FILE} (left over from an older sync? run the sync)`);
  return problems;
}

/** Copies every file at `commit` from a Sight checkout, with the modules they import, and rewrites VERSION. Returns the full commit hash. */
export function sync(from, commit) {
  const git = (...args) => execFileSync("git", ["-C", from, ...args], { maxBuffer: 256 * 1024 ** 2 });
  const full = git("rev-parse", "--verify", `${commit}^{commit}`).toString().trim();
  const pairs = new Map(FILES.map(([src, to]) => [to, src]));
  const queue = [...pairs.keys()];
  const copied = [];
  while (queue.length) {
    const to = queue.shift();
    const src = pairs.get(to);
    const bytes = git("show", `${full}:${src}`);
    copied.push([src, to, bytes]);
    if (!to.endsWith(".js")) continue;
    for (const { spec, to: dep, src: depSrc } of importedFiles(bytes.toString("utf8"), to, src)) {
      if (pairs.has(dep)) continue;
      if (!dep.startsWith(VENDOR_DIR + "/") || !depSrc.startsWith("app/static/")) throw new Error(`${src} imports ${spec}, outside the folders Coreline vendors`);
      pairs.set(dep, depSrc);
      queue.push(dep);
    }
  }
  copied.sort((a, b) => (a[1] < b[1] ? -1 : 1));
  const keep = new Set(copied.map(([, to]) => to));
  for (const file of vendoredFiles()) if (!keep.has(file)) rmSync(join(REPO, file));
  const lines = [...HEADER, `commit ${full}`];
  for (const [src, to, bytes] of copied) {
    mkdirSync(dirname(join(REPO, to)), { recursive: true });
    writeFileSync(join(REPO, to), bytes);
    lines.push(`file ${src} ${to} sha256 ${sha256(bytes)}`);
  }
  writeFileSync(join(REPO, VERSION_FILE), lines.join("\n") + "\n");
  return full;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes("--check")) {
    const problems = check();
    for (const p of problems) console.error(p);
    if (problems.length) process.exit(1);
    console.log(`Sight files match ${readVersion().commit}`);
  } else if (opt("--from")) {
    const pinned = existsSync(join(REPO, VERSION_FILE)) ? readVersion().commit : null;
    const commit = opt("--commit") ?? pinned;
    if (!commit) {
      console.error("no pinned commit yet: pass --commit <sha>");
      process.exit(2);
    }
    console.log(`copied Sight ${sync(resolve(opt("--from")), commit)}`);
  } else {
    console.error("usage: sync-sight.mjs --from <Sight checkout> [--commit <sha>] | --check");
    process.exit(2);
  }
}
