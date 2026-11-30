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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const VERSION_FILE = "apps/web/src/vendor/sight/VERSION";

/** [path in Sight, path in Coreline]. Add a pair here and run the sync to vendor another file. */
export const FILES = [
  ["app/static/review-core.js", "apps/web/src/vendor/sight/review-core.js"],
  // The annotator and the 2D viewers (PLAN-coreline R2), with every module they import, in Sight's own layout so
  // their relative imports resolve unchanged.
  ...[
    "annotate.js",
    "caption-plate.js",
    "cursors.js",
    "key-help.js",
    "keys.js",
    "labels.js",
    "video-cache-bar.js",
    "viewer-input.js",
    "viewers/image.js",
    "viewers/scrub-audio.js",
    "viewers/video-bar.js",
    "viewers/video-cache.js",
    "viewers/video.js",
    "viewers/view2d.js",
    "viewers/viewer.js",
  ].map((f) => [`app/static/${f}`, `apps/web/src/vendor/sight/${f}`]),
  ["tests/fixtures/merge_cases.json", "apps/server/src/review/fixtures/merge_cases.json"],
];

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

/** Problems with the copies, as messages; empty when every copy is exactly what VERSION records. */
export function check() {
  const problems = [];
  if (!existsSync(join(REPO, VERSION_FILE))) return [`${VERSION_FILE} is missing`];
  const v = readVersion();
  if (!v.commit || !/^[0-9a-f]{40}$/.test(v.commit)) problems.push(`${VERSION_FILE} names no full commit hash`);
  const recorded = new Map(v.files.map((f) => [f.to, f]));
  for (const [from, to] of FILES) {
    const r = recorded.get(to);
    if (!r || r.from !== from) {
      problems.push(`${to}: not recorded in ${VERSION_FILE} (run the sync)`);
      continue;
    }
    if (!existsSync(join(REPO, to))) problems.push(`${to}: missing`);
    else if (sha256(readFileSync(join(REPO, to))) !== r.sha256) problems.push(`${to}: differs from Sight ${v.commit} (vendored files are never edited; run the sync)`);
  }
  for (const f of v.files) if (!FILES.some(([, to]) => to === f.to)) problems.push(`${f.to}: recorded in ${VERSION_FILE} but no longer synced`);
  return problems;
}

/** Copies every file at `commit` from a Sight checkout and rewrites VERSION. Returns the full commit hash. */
export function sync(from, commit) {
  const git = (...args) => execFileSync("git", ["-C", from, ...args], { maxBuffer: 256 * 1024 ** 2 });
  const full = git("rev-parse", "--verify", `${commit}^{commit}`).toString().trim();
  const lines = [...HEADER, `commit ${full}`];
  for (const [src, to] of FILES) {
    const bytes = git("show", `${full}:${src}`);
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
