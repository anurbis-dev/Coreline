import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import * as fs from "node:fs";
import { compareVersions, feedOf, installAppImage, installNow, metadataName, metadataVersion, relaunchArgs, retryDelay, Updates, updateMode } from "./updater.js";
import { APPLY_MARKER, finishApplySmoke, runApplySmoke, runUpdateSmoke, SMOKE_KEY, SMOKE_VERSION, stubFeed } from "./update-smoke.js";
import { findDeckLink, parseDeckLink } from "./deep-link.js";

const base = {
  packaged: true,
  execPath: "C:\\Users\\a\\AppData\\Local\\Programs\\coreline-deck\\coreline-deck.exe",
  resourcesPath: "/opt/Coreline Deck/resources",
  env: {},
  productName: "Coreline Deck",
  exists: () => false,
  readText: () => null,
};

test("how each install updates: in place where it can, a link elsewhere", async () => {
  assert.deepEqual(await updateMode({ ...base, packaged: false, platform: "win32" }), { mode: "off", reason: "development" });
  const nsis = await updateMode({ ...base, platform: "win32", exists: (p) => p.endsWith("Uninstall Coreline Deck.exe") });
  assert.deepEqual(nsis, { mode: "auto", reason: "nsis" });
  // electron-builder names the uninstaller after the package's file name (found by the CI update check, ADR-0056).
  assert.deepEqual(await updateMode({ ...base, platform: "win32", exists: (p) => p.endsWith("Uninstall coreline-deck.exe") }), { mode: "auto", reason: "nsis" });
  assert.deepEqual(await updateMode({ ...base, platform: "win32" }), { mode: "notify", reason: "unpacked" });

  // macOS replaces its own bundle, signed or not (ADR-0056); a read-only copy moves to Applications first.
  const mac = { ...base, platform: "darwin", execPath: "/Applications/Coreline Deck.app/Contents/MacOS/coreline-deck" };
  assert.deepEqual(await updateMode(mac), { mode: "auto", reason: "app bundle" });
  assert.deepEqual(await updateMode({ ...mac, execPath: "/Users/a/Applications/Coreline Deck.app/Contents/MacOS/coreline-deck" }), { mode: "auto", reason: "app bundle" });
  assert.deepEqual(await updateMode({ ...mac, execPath: "/Volumes/Coreline Deck/Coreline Deck.app/Contents/MacOS/coreline-deck" }), { mode: "notify", reason: "read-only location" });
  assert.deepEqual(await updateMode({ ...mac, execPath: "/private/var/folders/x/AppTranslocation/1/d/Coreline Deck.app/Contents/MacOS/coreline-deck" }), { mode: "notify", reason: "read-only location" });

  const linux = { ...base, platform: "linux", execPath: "/opt/Coreline Deck/coreline-deck" };
  assert.deepEqual(await updateMode({ ...linux, env: { APPIMAGE: "/home/a/Deck.AppImage" } }), { mode: "auto", reason: "appimage" });
  assert.deepEqual(await updateMode({ ...linux, readText: (p) => (p.replaceAll("\\", "/").endsWith("resources/package-type") ? "rpm\n" : null) }), { mode: "notify", reason: "rpm package" });
  assert.deepEqual(await updateMode(linux), { mode: "notify", reason: "unpacked" });
});

test("retries back off, an update waits for a moment that interrupts nobody, a restart keeps only safe switches (ADR-0056)", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 50].map(retryDelay), [5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 600_000, 600_000]);
  assert.equal(installNow({ gate: "updating", required: false, programs: 3 }), true, "the start installs before work");
  assert.equal(installNow({ gate: "blocked", required: true, programs: 3 }), true);
  assert.equal(installNow({ gate: "open", required: true, programs: 2 }), true, "required: at once");
  assert.equal(installNow({ gate: "open", required: false, programs: 0 }), true, "nothing connected");
  assert.equal(installNow({ gate: "open", required: false, programs: null }), true, "no agent runs");
  assert.equal(installNow({ gate: "open", required: false, programs: 1 }), false, "a program is connected: later");
  assert.equal(installNow({ gate: "open", required: false, programs: -1 }), false, "cannot tell: later");
  assert.deepEqual(relaunchArgs(["--no-sandbox", "--hidden", "coreline-deck://sign-in?server=x", "--disable-dev-shm-usage", "--smoke", "out.json", "--updated"]), ["--no-sandbox", "--disable-dev-shm-usage"]);
});

test("an AppImage is replaced in one rename under its own name, then started (ADR-0056)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deck-appimage-"));
  const target = join(dir, "coreline-deck-0.1.0-linux-x86_64.AppImage");
  const downloaded = join(dir, "cache", "update.AppImage");
  await mkdir(join(dir, "cache"));
  await writeFile(target, "old");
  await writeFile(downloaded, "new");
  /** @type {Array<{ cmd: string, args: string[], env: Record<string, string | undefined> }>} */
  const started = [];
  const spawn = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {{ env: Record<string, string | undefined> }} */ opts) => {
    started.push({ cmd, args, env: opts.env });
    return { unref() {} };
  };
  const appImage = target;
  const real = { ...fs, chmodSync: process.platform === "win32" ? () => {} : fs.chmodSync };
  assert.equal(installAppImage({ appImage, downloaded, run: true, args: ["--no-sandbox"], env: { A: "1" }, fs: real, spawn, pid: 42 }), true);
  assert.equal(await readFile(target, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["cache", "coreline-deck-0.1.0-linux-x86_64.AppImage"], "no temporary file is left");
  assert.equal(started.length, 1);
  assert.equal(started[0]?.cmd, appImage);
  assert.deepEqual(started[0]?.args, ["--no-sandbox"]);
  assert.equal(started[0]?.env.APPIMAGE_SILENT_INSTALL, "true");
  assert.throws(() => installAppImage({ appImage: "relative.AppImage", downloaded, run: false, args: [], env: {}, fs: real, spawn }), /absolute/);
  // A failed rename leaves the old file and no temporary copy.
  await writeFile(downloaded, "newer");
  const broken = { ...real, renameSync: () => { throw new Error("EXDEV"); } };
  assert.throws(() => installAppImage({ appImage, downloaded, run: true, args: [], env: {}, fs: broken, spawn }), /EXDEV/);
  assert.equal(await readFile(target, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["cache", "coreline-deck-0.1.0-linux-x86_64.AppImage"]);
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
  assert.equal(compareVersions("0.2.0-local.20261203153000", "0.2.0-local.20261204090000") < 0, true);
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
    assert.deepEqual(stub.requests, ["GET /api/deck/compat", "GET /api/deck/updates/stable/latest-linux.yml (key)"], "without a device id, the public answer");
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
    assert.equal(updates.install(true, false), true);
    assert.deepEqual(fake.installs, [[false, true]], "the installer's progress is shown");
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

test("a sign-in checks at once; a development run never checks", async () => {
  const stub = await stubFeed({ platform: "linux", arch: "x64" });
  try {
    const session = () => ({ server: stub.url, apiKey: SMOKE_KEY });
    const off = new Updates({ current: "0.1.0", mode: "off", platform: "linux", arch: "x64", session });
    off.sessionChanged();
    const signedIn = new Updates({ current: "0.1.0", mode: "notify", platform: "linux", arch: "x64", session });
    signedIn.sessionChanged();
    await signedIn.running;
    assert.equal(signedIn.state().status, "available");
    signedIn.sessionChanged();
    assert.equal(signedIn.running, null, "the same session is not checked twice");
    assert.equal(stub.requests.length, 2, "only the signed-in Deck asked");
  } finally {
    await stub.close();
  }
});

/** Timers the test runs by hand. */
function manualTimers() {
  /** @type {Array<{ run: () => void, ms: number, cancelled: boolean }>} */
  const timers = [];
  return {
    timers,
    schedule: (/** @type {() => void} */ run, /** @type {number} */ ms) => {
      const t = { run, ms, cancelled: false };
      timers.push(t);
      return { cancel: () => (t.cancelled = true) };
    },
    /** Runs the pending timers of this length. @param {number} ms */
    fire: (ms) => {
      for (const t of timers.splice(0)) if (!t.cancelled && t.ms === ms) t.run();
        else if (!t.cancelled) timers.push(t);
    },
  };
}

test("the start installs a newer version before work, asks the server for this workstation's channel, and opens without one (ADR-0056)", async () => {
  const stub = await stubFeed({ platform: "win32", arch: "x64" });
  try {
    const session = () => ({ server: stub.url, apiKey: SMOKE_KEY, device: { id: "ws-0000001", name: "Ann's PC" } });
    const fake = new FakeUpdater();
    const updates = new Updates({ current: "0.1.0", mode: "auto", platform: "win32", arch: "x64", session, updater: () => fake, schedule: manualTimers().schedule });
    /** @type {string[]} */
    const gates = [];
    updates.on("change", (st) => gates.at(-1) !== st.gate && gates.push(st.gate));
    assert.equal(await updates.startup(), "install");
    assert.deepEqual(gates, ["checking", "updating"]);
    assert.equal(updates.state().required, true);
    assert.equal(updates.state().channel, "stable");
    assert.match(String(stub.requests[0]), /^GET \/api\/deck\/channel \(key\)$/);
    assert.equal(updates.install(true), true);

    // Not signed in, or a development run: nothing to wait for.
    assert.equal(await new Updates({ current: "0.1.0", mode: "auto", platform: "win32", arch: "x64", session: () => null }).startup(), "open");
    assert.equal(await new Updates({ current: "0.1.0", mode: "off", platform: "win32", arch: "x64", session }).startup(), "open");
    // An install that cannot update itself goes on, with the link.
    const notify = new Updates({ current: "0.1.0", mode: "notify", platform: "win32", arch: "x64", session });
    assert.equal(await notify.startup(), "open");
    assert.equal(notify.state().status, "available");
    // Already current.
    const same = new FakeUpdater();
    same.checkForUpdates = async () => {
      same.emit("update-not-available", {});
      return { updateInfo: { version: SMOKE_VERSION } };
    };
    const current = new Updates({ current: SMOKE_VERSION, mode: "auto", platform: "win32", arch: "x64", session, updater: () => same });
    assert.equal(await current.startup(), "open");
    assert.equal(current.state().required, false);
  } finally {
    await stub.close();
  }
});

test("a slow server does not hold the start; a failed required update blocks and retries until it is ready (ADR-0056)", async () => {
  const stub = await stubFeed({ platform: "win32", arch: "x64" });
  try {
    const session = () => ({ server: stub.url, apiKey: SMOKE_KEY });
    const slow = manualTimers();
    /** @type {typeof fetch} */
    const hanging = () => new Promise(() => {});
    const waiting = new Updates({ current: "0.1.0", mode: "auto", platform: "win32", arch: "x64", session, fetch: hanging, schedule: slow.schedule });
    const decided = waiting.startup(15_000);
    await new Promise((r) => setImmediate(r));
    slow.fire(15_000);
    assert.equal(await decided, "open", "the start waited 15 s at most");

    // The download fails while this version is below the required one: blocked, and tried again with growing waits.
    const timers = manualTimers();
    const fake = new FakeUpdater();
    let broken = true;
    const check = fake.checkForUpdates.bind(fake);
    fake.checkForUpdates = async () => {
      if (!broken) return check();
      const error = new Error("connection reset");
      fake.emit("error", error);
      throw error;
    };
    const updates = new Updates({ current: "0.1.0", mode: "auto", platform: "win32", arch: "x64", session, updater: () => fake, schedule: timers.schedule, now: () => 1000 });
    assert.equal(await updates.startup(), "blocked");
    assert.equal(updates.state().gate, "blocked");
    assert.equal(updates.state().error, "connection reset");
    assert.equal(updates.state().retryAt, 6000);
    assert.deepEqual(timers.timers.filter((t) => !t.cancelled).map((t) => t.ms), [5_000]);
    timers.fire(5_000);
    await updates.running;
    assert.deepEqual(timers.timers.filter((t) => !t.cancelled).map((t) => t.ms), [15_000], "the second wait is longer");
    broken = false;
    const ready = updates.until((st) => st.status === "ready");
    timers.fire(15_000);
    await ready;
    assert.equal(updates.state().gate, "blocked", "still blocked: the caller installs at once");
    assert.equal(updates.state().retryAt, null);
    assert.equal(updates.install(true), true);
  } finally {
    await stub.close();
  }
});

test("the apply smoke: the old version installs the required update, the restarted one reports its version (ADR-0056)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deck-apply-"));
  const userData = join(dir, "userData");
  await mkdir(join(dir, "feed"), { recursive: true });
  await mkdir(userData);
  await writeFile(join(dir, "feed", "latest.yml"), "version: 0.2.0\nfiles:\n  - url: coreline-deck-0.2.0-win-x64.exe\n    sha512: x\n    size: 9\n");
  await writeFile(join(dir, "feed", "coreline-deck-0.2.0-win-x64.exe"), "installer");
  const fake = new FakeUpdater();
  const code = await runApplySmoke({ dir, current: "0.1.0", platform: "win32", arch: "x64", mode: { mode: "auto", reason: "nsis" }, userData, updater: () => fake });
  assert.equal(code, -1, "installed: the updater quits the app");
  assert.deepEqual(fake.installs, [[true, true]]);
  const first = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
  assert.deepEqual([first.phase, first.decision, first.from, first.to, first.state.required], ["installing", "install", "0.1.0", "0.2.0", true]);

  assert.equal(await finishApplySmoke({ userData, version: "0.2.0", execPath: "C:/deck.exe", argv: ["--updated"] }), 0);
  const done = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
  assert.deepEqual([done.ok, done.phase, done.version], [true, "restarted", "0.2.0"]);
  assert.equal(fs.existsSync(join(userData, APPLY_MARKER)), false, "the marker is used once");
  assert.equal(await finishApplySmoke({ userData, version: "0.2.0", execPath: "", argv: [] }), null, "a normal start");

  // An install that cannot replace itself fails the smoke.
  assert.equal(await runApplySmoke({ dir, current: "0.1.0", platform: "win32", arch: "x64", mode: { mode: "notify", reason: "unpacked" }, userData, updater: () => fake }), 1);
  assert.match(JSON.parse(await readFile(join(dir, "result.json"), "utf8")).error, /cannot update itself/);
});

test("a download that stops moving fails after two minutes and is tried again, so it never holds the start (ADR-0056)", async () => {
  const stub = await stubFeed({ platform: "win32", arch: "x64" });
  try {
    const timers = manualTimers();
    let now = 0;
    const fake = new FakeUpdater();
    fake.checkForUpdates = async () => {
      fake.emit("update-available", { version: SMOKE_VERSION });
      fake.emit("download-progress", { percent: 10 });
      return { updateInfo: { version: SMOKE_VERSION } };
    };
    const updates = new Updates({ current: "0.1.0", mode: "auto", platform: "win32", arch: "x64", session: () => ({ server: stub.url, apiKey: SMOKE_KEY }), updater: () => fake, schedule: timers.schedule, now: () => now });
    const decided = updates.startup();
    await updates.until((st) => st.gate === "updating");
    now = 60_000;
    timers.fire(30_000);
    assert.equal(updates.state().status, "downloading", "one minute without progress is not a stall");
    now = 130_000;
    timers.fire(30_000);
    assert.equal(await decided, "blocked", "this version is below the required one: blocked, retrying");
    assert.equal(updates.state().error, "the download stalled");
    assert.ok(timers.timers.some((t) => !t.cancelled && t.ms === 5_000), "a retry is scheduled");
  } finally {
    await stub.close();
  }
});
