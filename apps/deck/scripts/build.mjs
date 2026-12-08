// Builds the Coreline Deck installers with electron-builder, versioned as the Coreline release (ADR-0053): the root
// package.json `version` is the one source of truth, which the server also reports, so each server release ships a
// matching Deck. CORELINE_DECK_VERSION overrides it (publish-deck.cmd builds a time-stamped prerelease of the next patch:
// 0.1.1-local.20261203153000). Every argument goes to electron-builder.
//
//   node scripts/build.mjs --win nsis --publish never

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const deckRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(deckRoot, "..", "..");

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * The release version from a package.json.
 * @param {string} [file]
 * @returns {string}
 */
export function releaseVersion(file = resolve(repoRoot, "package.json")) {
  const version = /** @type {{ version?: unknown }} */ (JSON.parse(readFileSync(file, "utf8"))).version;
  if (typeof version !== "string" || !SEMVER.test(version)) throw new Error(`${file} has no semver version`);
  return version;
}

/**
 * The version Deck is built with: the override when given, else the release version.
 * @param {string | undefined} override
 * @param {string} [file]
 */
export function buildVersion(override, file) {
  const v = override?.trim();
  if (!v) return releaseVersion(file);
  if (!SEMVER.test(v)) throw new Error(`version must look like 1.2.3 or 1.2.3-local.1: ${v}`);
  return v;
}

/**
 * electron-builder's arguments: the given ones plus the version written into the packaged package.json, which
 * names the installers and the update metadata.
 * @param {string[]} args
 * @param {string} version
 */
export function builderArgs(args, version) {
  return [...args, `-c.extraMetadata.version=${version}`];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = buildVersion(process.env.CORELINE_DECK_VERSION);
  console.log(`building Coreline Deck ${version}`);
  const cli = resolve(dirname(fileURLToPath(import.meta.resolve("electron-builder/package.json"))), "cli.js");
  const r = spawnSync(process.execPath, [cli, ...builderArgs(process.argv.slice(2), version)], { cwd: deckRoot, stdio: "inherit" });
  process.exit(r.status ?? 1);
}
