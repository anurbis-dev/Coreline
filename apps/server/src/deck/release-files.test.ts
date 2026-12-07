import { test } from "node:test";
import assert from "node:assert/strict";
import { archOf, checkRelease, classify, compareVersions, effectiveChannel, feedUrl, maxVersion, metadataFiles, metadataVersion, nextRequired, ReleaseInputError, versionFromName } from "./release-files.ts";

// As electron-builder 26 writes it.
const LATEST = `version: 0.2.0
files:
  - url: coreline-deck-0.2.0-win-x64.exe
    sha512: abc==
    size: 120000000
path: coreline-deck-0.2.0-win-x64.exe
sha512: abc==
releaseDate: '2026-12-03T10:00:00.000Z'
`;
const LATEST_MAC = `version: '0.2.0'
files:
  - url: coreline-deck-0.2.0-mac-arm64.zip
    sha512: x
    size: 1
  - url: coreline-deck-0.2.0-mac-arm64.dmg
    sha512: y
    size: 2
path: coreline-deck-0.2.0-mac-arm64.zip
`;

test("release files are classified by name", () => {
  assert.deepEqual(classify("latest.yml"), { platform: "windows", arch: null, kind: "metadata" });
  assert.deepEqual(classify("latest-mac.yml"), { platform: "macos", arch: null, kind: "metadata" });
  assert.deepEqual(classify("latest-linux.yml"), { platform: "linux", arch: "x64", kind: "metadata" });
  assert.deepEqual(classify("latest-linux-arm64.yml"), { platform: "linux", arch: "arm64", kind: "metadata" });
  assert.deepEqual(classify("coreline-deck-0.2.0-win-x64.exe"), { platform: "windows", arch: "x64", kind: "nsis" });
  assert.deepEqual(classify("coreline-deck-0.2.0-win-x64.exe.blockmap"), { platform: "windows", arch: "x64", kind: "blockmap" });
  assert.deepEqual(classify("coreline-deck-0.2.0-mac-arm64.dmg"), { platform: "macos", arch: "arm64", kind: "dmg" });
  assert.deepEqual(classify("coreline-deck-0.2.0-mac-universal.zip"), { platform: "macos", arch: "universal", kind: "zip" });
  assert.deepEqual(classify("coreline-deck-0.2.0-linux-x86_64.AppImage"), { platform: "linux", arch: "x64", kind: "appimage" });
  assert.deepEqual(classify("coreline-deck-0.2.0-linux-amd64.deb"), { platform: "linux", arch: "x64", kind: "deb" });
  assert.deepEqual(classify("coreline-deck-0.2.0-linux-aarch64.rpm"), { platform: "linux", arch: "arm64", kind: "rpm" });
  for (const bad of ["notes.txt", "beta.yml", "latest-win.yml", "../latest.yml", "a b.exe", ".exe", "builder-debug.yml"]) assert.equal(classify(bad), null, bad);
  assert.equal(archOf("coreline-deck-1.0.0-win.exe"), null);
});

test("update metadata: version and the files it names", () => {
  assert.equal(metadataVersion(LATEST), "0.2.0");
  assert.equal(metadataVersion(LATEST_MAC), "0.2.0");
  assert.equal(metadataVersion('version: "1.2.3-beta.1" # comment\n'), "1.2.3-beta.1");
  assert.equal(metadataVersion("files: []\n"), null);
  assert.deepEqual(metadataFiles(LATEST), ["coreline-deck-0.2.0-win-x64.exe"]);
  assert.deepEqual(metadataFiles(LATEST_MAC), ["coreline-deck-0.2.0-mac-arm64.zip", "coreline-deck-0.2.0-mac-arm64.dmg"]);
  assert.deepEqual(metadataFiles("files:\n  - url: https://cdn.example.com/x.exe\n  - url: 'Coreline%20Deck.exe'\n"), ["Coreline Deck.exe"]);
});

test("version from installer names and comparison", () => {
  assert.equal(versionFromName("coreline-deck-0.2.0-win-x64.exe"), "0.2.0");
  assert.equal(versionFromName("coreline-deck-1.0.0-beta.2-linux-x86_64.AppImage"), "1.0.0-beta.2");
  assert.equal(versionFromName("deck.exe"), null);
  const sorted = ["1.0.0", "0.2.0", "1.0.0-beta.2", "1.0.0-beta.10", "1.0.0-alpha", "0.10.0", "1.0.0-beta"].sort(compareVersions);
  assert.deepEqual(sorted, ["0.2.0", "0.10.0", "1.0.0-alpha", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.10", "1.0.0"]);
  assert.equal(compareVersions("1.2.3+build.5", "1.2.3"), 0);
  assert.throws(() => compareVersions("1.2", "1.2.0"));
});

test("a release's version comes from its metadata, else from installer names; metadata must match the files", () => {
  const win = [
    { name: "latest.yml", metadata: LATEST },
    { name: "coreline-deck-0.2.0-win-x64.exe" },
    { name: "coreline-deck-0.2.0-win-x64.exe.blockmap" },
  ];
  const r = checkRelease({ files: win });
  assert.equal(r.version, "0.2.0");
  assert.deepEqual(r.files.map((f) => f.kind), ["metadata", "nsis", "blockmap"]);
  assert.equal(checkRelease({ files: [{ name: "coreline-deck-0.3.0-linux-x86_64.deb" }] }).version, "0.3.0");
  assert.equal(checkRelease({ version: "0.3.0", files: [{ name: "deck.deb" }] }).version, "0.3.0");

  const refused = (input: Parameters<typeof checkRelease>[0], re: RegExp) => assert.throws(() => checkRelease(input), (e: unknown) => e instanceof ReleaseInputError && re.test(e.message));
  refused({ files: [] }, /at least one file/);
  refused({ files: [{ name: "readme.txt" }] }, /not a Deck installer/);
  refused({ files: [{ name: "a-0.1.0-win.exe" }, { name: "a-0.1.0-win.exe" }] }, /twice/);
  refused({ files: [{ name: "deck.exe" }] }, /cannot tell the release version/);
  refused({ files: [{ name: "coreline-deck-0.2.0-win-x64.exe" }, { name: "coreline-deck-0.3.0-linux-x64.deb" }] }, /different versions/);
  refused({ version: "0.3.0", files: win }, /latest.yml is for version 0.2.0, not 0.3.0/);
  refused({ version: "v1", files: [{ name: "deck.exe" }] }, /not a semantic version/);
  refused({ files: [{ name: "latest.yml", metadata: LATEST }] }, /not in the release: latest.yml: coreline-deck-0.2.0-win-x64.exe/);
  refused({ files: [{ name: "latest.yml", metadata: "files: []\n" }] }, /has no valid version/);
});

test("the feed URL: this server unless the setting names another", () => {
  assert.equal(feedUrl(null, "stable"), "/api/deck/updates/stable/");
  assert.equal(feedUrl("https://cdn.example.com/deck/{channel}", "beta"), "https://cdn.example.com/deck/beta/");
  assert.equal(feedUrl("https://cdn.example.com/deck/", "beta"), "https://cdn.example.com/deck/");
});

test("a Deck follows its workstation's channel, else its user's, else the studio's, never behind the studio (ADR-0056)", () => {
  const served = new Map([
    ["stable", "1.2.0"],
    ["beta", "1.3.0-beta.1"],
    ["old", "1.1.0"],
  ]);
  assert.deepEqual(effectiveChannel({ studio: "stable", device: null, user: null, served }), { channel: "stable", assigned: null });
  assert.deepEqual(effectiveChannel({ studio: "stable", device: null, user: "beta", served }), { channel: "beta", assigned: "user" });
  assert.deepEqual(effectiveChannel({ studio: "stable", device: "beta", user: "stable", served }), { channel: "beta", assigned: "device" });
  assert.deepEqual(effectiveChannel({ studio: "stable", device: "stable", user: "beta", served }), { channel: "stable", assigned: "device" });
  // A channel behind the studio's, or serving nothing, falls back to the studio channel.
  assert.deepEqual(effectiveChannel({ studio: "stable", device: "old", user: null, served }), { channel: "stable", assigned: "device" });
  assert.deepEqual(effectiveChannel({ studio: "stable", device: null, user: "empty", served }), { channel: "stable", assigned: "user" });
  // Nothing on the studio channel yet: the assigned one serves.
  assert.deepEqual(effectiveChannel({ studio: "none", device: null, user: "beta", served }), { channel: "beta", assigned: "user" });
});

test("mandatory releases raise the version a channel requires; a rollback below it clears it (ADR-0056)", () => {
  assert.equal(maxVersion("0.1.0", null, "0.3.0", "0.2.0"), "0.3.0");
  assert.equal(maxVersion(null, undefined), null);
  assert.equal(nextRequired(null, "1.0.0", true), "1.0.0");
  assert.equal(nextRequired("1.0.0", "1.1.0", false), "1.0.0");
  assert.equal(nextRequired("1.1.0", "1.0.0", false), null);
  assert.equal(nextRequired("1.0.0", "1.1.0", true), "1.1.0");
});
