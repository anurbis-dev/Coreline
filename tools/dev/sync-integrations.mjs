#!/usr/bin/env node
// Copies the shared DCC code into the hosts that load it from their own folder (ADR-0032).
//
// UXP panels (Photoshop, Premiere) can only import files inside the plugin folder, and Blender
// installs an add-on by copying its folder, so those hosts carry copies of integrations/common.
// The copies are committed and must stay byte for byte equal to the source:
//   npm run sync:integrations            write the copies
//   npm run sync:integrations -- --check list stale copies and exit 1 (client.test.js runs this check too)
// No dependencies.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMMON = join(REPO, "integrations", "common");
const PY_PACKAGE = join(COMMON, "coreline_common");
const BLENDER_COPY = join(REPO, "integrations", "blender", "coreline", "coreline_common");
const UXP_FILES = ["client.js", "actions.js", "strings.js"];
const UXP_HOSTS = ["photoshop", "premiere"];

function packageFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(py|json)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** Every [source, copy] pair, absolute paths. */
export function copies() {
  const pairs = [];
  for (const host of UXP_HOSTS) {
    for (const name of UXP_FILES) pairs.push([join(COMMON, name), join(REPO, "integrations", host, name)]);
  }
  for (const name of packageFiles(PY_PACKAGE)) pairs.push([join(PY_PACKAGE, name), join(BLENDER_COPY, name)]);
  return pairs;
}

/** Copies that are missing or differ, and files in the Blender copy that no longer have a source. Repo-relative. */
export function stale() {
  const out = [];
  for (const [source, copy] of copies()) {
    if (!existsSync(copy) || !readFileSync(copy).equals(readFileSync(source))) out.push(relative(REPO, copy));
  }
  const wanted = new Set(packageFiles(PY_PACKAGE));
  for (const name of packageFiles(BLENDER_COPY)) {
    if (!wanted.has(name)) out.push(relative(REPO, join(BLENDER_COPY, name)));
  }
  return out;
}

export function sync() {
  for (const [source, copy] of copies()) {
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, readFileSync(source));
  }
  const wanted = new Set(packageFiles(PY_PACKAGE));
  for (const name of packageFiles(BLENDER_COPY)) {
    if (!wanted.has(name)) rmSync(join(BLENDER_COPY, name));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes("--check")) {
    const out = stale();
    if (out.length) {
      console.error(`Stale integration copies (run npm run sync:integrations):\n${out.map((p) => `  ${p}`).join("\n")}`);
      process.exit(1);
    }
    console.log("Integration copies are up to date.");
  } else {
    sync();
    console.log(`Copied ${copies().length} files.`);
  }
}
