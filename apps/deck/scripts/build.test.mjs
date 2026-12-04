// Deck is built with the Coreline release version (ADR-0053): the root package.json, which the server reports too.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { builderArgs, buildVersion, releaseVersion } from "./build.mjs";

const read = (/** @type {string} */ rel) => JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8"));

test("Deck takes the root package.json version, an override wins, and a bad one is refused", () => {
  const root = read("../../../package.json");
  assert.equal(releaseVersion(), root.version);
  assert.equal(buildVersion(undefined), root.version);
  assert.equal(buildVersion(""), root.version);
  assert.equal(buildVersion("0.1.0-local.20261203153000"), "0.1.0-local.20261203153000");
  assert.throws(() => buildVersion("next"), /1\.2\.3/);
  assert.deepEqual(builderArgs(["--win", "nsis", "--publish", "never"], "1.2.3"), ["--win", "nsis", "--publish", "never", "-c.extraMetadata.version=1.2.3"]);
});

test("a development run reports the release version too", () => {
  // `npm start` runs Deck from apps/deck, whose package.json gives app.getVersion(): keep it equal to the release.
  assert.equal(read("../package.json").version, read("../../../package.json").version);
});

test("a package.json without a semver version is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "coreline-deck-version-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "dev" }));
    assert.throws(() => releaseVersion(join(dir, "package.json")), /semver/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
