import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, feedOf, macSignature, metadataName, metadataVersion, Updates, updateMode } from "./updater.js";
import { runUpdateSmoke, SMOKE_KEY, SMOKE_VERSION, stubFeed } from "./update-smoke.js";
import { findDeckLink, parseDeckLink } from "./deep-link.js";

const base = {
  packaged: true,
  execPath: "C:\\Users\\a\\AppData\\Local\\Programs\\coreline-deck\\coreline-deck.exe",
  resourcesPath: "/opt/Coreline Deck/resources",
  env: {},
  productName: "Coreline Deck",
  exists: () => false,
  readText: () => null,
  macSignature: async () => /** @type {const} */ ("adhoc"),
};

test("how each install updates: in place where it can, a link elsewhere", async () => {
  assert.deepEqual(await updateMode({ ...base, packaged: false, platform: "win32" }), { mode: "off", reason: "development" });
  const nsis = await updateMode({ ...base, platform: "win32", exists: (p) => p.endsWith("Uninstall Coreline Deck.exe") });
  assert.deepEqual(nsis, { mode: "auto", reason: "nsis" });
  assert.deepEqual(await updateMode({ ...base, platform: "win32" }), { mode: "notify", reason: "unpacked" });

  const mac = { ...base, platform: "darwin", execPath: "/Applications/Coreline Deck.app/Contents/MacOS/coreline-deck" };
  /** @type {string[]} */
  const bundles = [];
  assert.deepEqual(await updateMode({ ...mac, macSignature: async (b) => (bundles.push(b), "identity") }), { mode: "auto", reason: "signed" });
  assert.deepEqual(bundles, ["/Applications/Coreline Deck.app"]);
  assert.deepEqual(await updateMode(mac), { mode: "notify", reason: "ad-hoc signature" });
  assert.deepEqual(await updateMode({ ...mac, macSignature: async () => { throw new Error("no codesign"); } }), { mode: "notify", reason: "unsigned" });
  assert.deepEqual(await updateMode({ ...mac, execPath: "/Volumes/Coreline Deck/Coreline Deck.app/Contents/MacOS/coreline-deck", macSignature: async () => "identity" }), { mode: "notify", reason: "read-only location" });

  const linux = { ...base, platform: "linux", execPath: "/opt/Coreline Deck/coreline-deck" };
  assert.deepEqual(await updateMode({ ...linux, env: { APPIMAGE: "/home/a/Deck.AppImage" } }), { mode: "auto", reason: "appimage" });
  assert.deepEqual(await updateMode({ ...linux, readText: (p) => (p.replaceAll("\\", "/").endsWith("resources/package-type") ? "rpm\n" : null) }), { mode: "notify", reason: "rpm package" });
  assert.deepEqual(await updateMode(linux), { mode: "notify", reason: "unpacked" });
});

test("codesign output tells a real identity from an ad-hoc signature", async () => {
  const run = (/** @type {number} */ code, /** @type {string} */ stderr) => async () => ({ code, stderr });
  assert.equal(await macSignature(run(0, "Executable=/x\nIdentifier=com.coreline.deck\nSignature=adhoc\n"), "/x.app"), "adhoc");
  assert.equal(await macSignature(run(0, "Authority=Developer ID Application: Studio (ABC)\nAuthority=Apple Root CA\n"), "/x.app"), "identity");
  assert.equal(await macSignature(run(1, "code object is not signed at all"), "/x.app"), "unsigned");
});

test("versions, metadata names, and where the API key may go", () => {
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.ok(compareVersions("1.0.0-beta.2", "1.0.0") < 0);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(metadataName("win32", "x64"), "latest.yml");
  assert.equal(metadataName("darwin", "arm64"), "latest-mac.yml");
  assert.equal(metadataName("linux", "x64"), "latest-linux.yml");
  assert.equal(metadataName("linux", "arm64"), "latest-linux-arm64.yml");
  assert.equal(metadataVersion("version: '0.3.1'\nfiles: []\n"), "0.3.1");
  assert.equal(metadataVersion("version: banana\n"), null);

  const compat = { minimumVersion: "0.1.0", channel: "stable", feed: "/api/deck/updates/stable/", downloadPage: "/deck" };
  assert.deepEqual(feedOf("https://cl.studio.lan", compat, "k"), {
    url: "https://cl.studio.lan/api/deck/updates/stable/",
    headers: { authorization: "Bearer k" },
    downloadPage: "https://cl.studio.lan/deck",
  });
  // A feed moved to another host never gets the studio's API key.
  assert.deepEqual(feedOf("https://cl.studio.lan/", { ...compat, feed: "https://cdn.example.com/deck/stable" }, "k").headers, {});
  assert.equal(feedOf("https://cl.studio.lan/", { ...compat, feed: "https://cdn.example.com/deck/stable" }, "k").url, "https://cdn.example.com/deck/stable/");
});

test("sign-in links fill in the server only", () => {
  assert.deepEqual(parseDeckLink("coreline-deck://sign-in?server=https%3A%2F%2Fcl.studio.lan%2F"), { action: "sign-in", server: "https://cl.studio.lan" });
  assert.deepEqual(parseDeckLink("coreline-deck://sign-in/?server=http://localhost:3000"), { action: "sign-in", server: "http://localhost:3000" });
  assert.deepEqual(parseDeckLink("coreline-deck:sign-in?server=https://host/coreline/"), { action: "sign-in", server: "https://host/coreline" });
  for (const bad of [
    "coreline-deck://launch?server=https://a",
    "coreline-deck://sign-in",
    "coreline-deck://sign-in?server=file:///etc/passwd",
    "coreline-deck://sign-in?server=javascript:alert(1)",
    "coreline-deck://sign-in?server=https://user:pw@host",
    "https://sign-in?server=https://a",
    "not a url",
  ])
    assert.equal(parseDeckLink(bad), null, bad);
  assert.equal(findDeckLink(["deck.exe", "--hidden", "coreline-deck://sign-in?server=https://a"]), "coreline-deck://sign-in?server=https://a");
  assert.equal(findDeckLink(["deck.exe"]), null);
});

test("the metadata check finds a newer version on the server's feed, sending the key, and says when Deck is too old", async () => {
  const stub = await stubFeed({ platform: "linux", arch: "x64" });
  try {
    const updates = new Updates({ current: "0.1.0", mode: "notify", platform: "linux", arch: "x64", session: () => ({ server: stub.url, apiKey: SMOKE_KEY }) });
    /** @type {string[]} */
    const seen = [];
    updates.on("change", (s) => seen.push(s.status));
    const state = await updates.check();
    assert.equal(state.status, "available");
    assert.equal(state.version, SMOKE_VERSION);
    assert.equal(state.required, true);
    assert.equal(state.downloadPage, `${stub.url}/deck`);
    assert.deepEqual(seen.at(0), "checking");
    assert.deepEqual(stub.requests, ["GET /api/deck/compat", "GET /api/deck/updates/stable/latest-linux.yml (key)"]);
    assert.equal(updates.install(false), false, "nothing to install in this mode");

    const current = await new Updates({ current: SMOKE_VERSION, mode: "notify", platform: "linux", arch: "x64", session: () => ({ server: stub.url, apiKey: SMOKE_KEY }) }).check();
    assert.equal(current.status, "current");
    assert.equal(current.required, false);
    const wrongKey = await new Updates({ current: "0.1.0", mode: "notify", platform: "linux", arch: "x64", session: () => ({ server: stub.url, apiKey: "nope" }) }).check();
    assert.equal(wrongKey.status, "error");
    assert.match(String(wrongKey.error), /401/);
    const noPlatform = await new Updates({ current: "0.1.0", mode: "notify", platform: "linux", arch: "arm64", session: () => ({ server: stub.url, apiKey: SMOKE_KEY }) }).check();
    assert.equal(noPlatform.status, "current", "no release for this platform yet");
  } finally {
    await stub.close();
  }
  const signedOut = await new Updates({ current: "0.1.0", mode: "notify", platform: "linux", arch: "x64", session: () => null }).check();
  assert.equal(signedOut.status, "idle");
});

/** A stand-in for electron-updater: reads the feed it was given like the generic provider. */
class FakeUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowDowngrade = false;
  /** @type {Record<string, string> | null} */
  requestHeaders = null;
  feed = "";
  /** @type {Array<[boolean | undefined, boolean | undefined]>} */
  installs = [];
  /** @param {{ url: string }} o */
  setFeedURL(o) {
    this.feed = o.url;
  }
  async checkForUpdates() {
    const res = await fetch(new URL("latest.yml", this.feed), { headers: this.requestHeaders ?? {} });
    const version = /^version: (.+)$/m.exec(await res.text())?.[1] ?? "";
    this.emit("update-available", { version });
    if (this.autoDownload) {
      this.emit("download-progress", { percent: 42.4 });
      this.emit("update-downloaded", { version });
    }
    return { updateInfo: { version } };
  }
  /** @param {boolean} [silent] @param {boolean} [run] */
  quitAndInstall(silent, run) {
    this.installs.push([silent, run]);
  }
}

test("in place: the updater gets the server's feed and key, downloads, and installs on request", async () => {
  const stub = await stubFeed({ platform: "win32", arch: "x64" });
  const fake = new FakeUpdater();
  try {
    const updates = new Updates({ current: "0.1.0", mode: "auto", platform: "win32", arch: "x64", session: () => ({ server: stub.url, apiKey: SMOKE_KEY }), updater: () => fake });
    assert.equal(updates.install(true), false, "not downloaded yet");
    const state = await updates.check();
    assert.equal(fake.feed, `${stub.url}/api/deck/updates/stable/`);
    assert.deepEqual(fake.requestHeaders, { authorization: `Bearer ${SMOKE_KEY}` });
    assert.equal(fake.allowDowngrade, true);
    assert.equal(fake.autoInstallOnAppQuit, false);
    assert.equal(state.status, "ready");
    assert.equal(state.version, SMOKE_VERSION);
    assert.equal(updates.install(true), true);
    assert.deepEqual(fake.installs, [[true, true]]);
    // While an update waits for a restart, later checks only refresh compatibility.
    await updates.check();
    assert.equal(updates.state().status, "ready");
  } finally {
    await stub.close();
  }
});

test("the update smoke passes with an updater that sees the feed, and fails with one that does not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deck-update-smoke-"));
  const out = join(dir, "result.json");
  const versions = { deck: "0.1.0" };
  const mode = { mode: "notify", reason: "unpacked" };
  assert.equal(await runUpdateSmoke({ out, current: "0.1.0", platform: "win32", arch: "x64", mode, versions, updater: () => new FakeUpdater() }), 0);
  const result = JSON.parse(await readFile(out, "utf8"));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.steps.updater.version, SMOKE_VERSION);

  const blind = new FakeUpdater();
  blind.checkForUpdates = async () => null;
  assert.equal(await runUpdateSmoke({ out, current: "0.1.0", platform: "win32", arch: "x64", mode, versions, updater: () => blind }), 1);
  assert.match(JSON.parse(await readFile(out, "utf8")).error, /electron-updater did not see/);
});

test("a sign-in checks at once, except during the start delay; a development run never checks", async () => {
  const stub = await stubFeed({ platform: "linux", arch: "x64" });
  try {
    const session = () => ({ server: stub.url, apiKey: SMOKE_KEY });
    const off = new Updates({ current: "0.1.0", mode: "off", platform: "linux", arch: "x64", session });
    off.sessionChanged();
    const signedIn = new Updates({ current: "0.1.0", mode: "notify", platform: "linux", arch: "x64", session });
    signedIn.sessionChanged();
    await signedIn.running;
    assert.equal(signedIn.state().status, "available");
    const starting = new Updates({ current: "0.1.0", mode: "notify", platform: "linux", arch: "x64", session });
    starting.start();
    starting.sessionChanged();
    assert.equal(starting.running, null, "the delayed first check covers it");
    starting.stop();
    assert.equal(stub.requests.length, 2, "only the signed-in Deck asked");
  } finally {
    await stub.close();
  }
});
