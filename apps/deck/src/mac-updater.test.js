// Deck's own macOS updater (ADR-0056): the metadata it reads, the zip it picks, where it installs, the bundle swap
// that never leaves the target empty, and a download checked against size and sha512. ditto, xattr and open are
// macOS tools; here they are stand-ins, so the logic runs on every OS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleTarget, MacZipUpdater, parseUpdateInfo, pickZip, plistVersion, relauncher, relocate, relocationTarget, swapBundle } from "./mac-updater.js";

// As electron-builder 26 writes it.
const LATEST_MAC = `version: 0.3.0
files:
  - url: coreline-deck-0.3.0-mac-arm64.zip
    sha512: c2hhNTEyLWFybQ==
    size: 1048576
  - url: coreline-deck-0.3.0-mac-arm64.dmg
    sha512: ZG1n
    size: 2097152
  - url: 'coreline-deck-0.3.0-mac.zip'
    sha512: 'eDY0'
    size: 900
path: coreline-deck-0.3.0-mac-arm64.zip
sha512: c2hhNTEyLWFybQ==
releaseDate: '2026-12-07T10:00:00.000Z'
`;

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Coreline Deck</string>
  <key>CFBundleShortVersionString</key>
  <string>0.3.0</string>
</dict></plist>`;

test("latest-mac.yml: version and files; the zip for this Mac", () => {
  const info = parseUpdateInfo(LATEST_MAC);
  assert.equal(info?.version, "0.3.0");
  assert.deepEqual(info?.files, [
    { url: "coreline-deck-0.3.0-mac-arm64.zip", sha512: "c2hhNTEyLWFybQ==", size: 1048576 },
    { url: "coreline-deck-0.3.0-mac-arm64.dmg", sha512: "ZG1n", size: 2097152 },
    { url: "coreline-deck-0.3.0-mac.zip", sha512: "eDY0", size: 900 },
  ]);
  assert.equal(parseUpdateInfo("files: []\n"), null);
  const files = /** @type {NonNullable<typeof info>} */ (info).files;
  assert.equal(pickZip(files, "arm64")?.url, "coreline-deck-0.3.0-mac-arm64.zip");
  assert.equal(pickZip(files, "x64")?.url, "coreline-deck-0.3.0-mac.zip", "electron-builder names x64 builds without a suffix");
  assert.equal(pickZip([{ url: "coreline-deck-0.3.0-mac-arm64.zip", sha512: "a", size: 1 }], "x64"), null);
  assert.equal(pickZip([{ url: "coreline-deck-0.3.0-mac-universal.zip", sha512: "a", size: 1 }], "x64")?.url, "coreline-deck-0.3.0-mac-universal.zip");
  assert.equal(plistVersion(PLIST), "0.3.0");
  assert.equal(plistVersion("<plist/>"), null);
});

test("where Deck installs and moves: its own folder when writable, else ~/Applications", () => {
  const bundle = "/Applications/Coreline Deck.app";
  assert.equal(bundleTarget({ bundle, home: "/Users/ann", writable: () => true }), bundle);
  assert.equal(bundleTarget({ bundle, home: "/Users/ann", writable: () => false }).replaceAll("\\", "/"), "/Users/ann/Applications/Coreline Deck.app");
  const dmg = "/Volumes/Coreline Deck/Coreline Deck.app";
  assert.equal(relocationTarget({ bundle: dmg, home: "/Users/ann", writable: (d) => d === "/Applications" }).replaceAll("\\", "/"), "/Applications/Coreline Deck.app");
  assert.equal(relocationTarget({ bundle: dmg, home: "/Users/ann", writable: () => false }).replaceAll("\\", "/"), "/Users/ann/Applications/Coreline Deck.app");
  const [cmd, args] = relauncher({ pid: 7, target: bundle, backup: "/Applications/.old.app", run: true });
  assert.equal(cmd, "/bin/sh");
  assert.deepEqual(args.slice(2), ["sh", "7", bundle, "/Applications/.old.app", "1", "coreline-deck"]);
});

test("the bundle swap puts the old app back when the new one cannot be moved in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deck-swap-"));
  const target = join(dir, "Coreline Deck.app");
  const staged = join(dir, "stage", "Coreline Deck.app");
  const backup = join(dir, ".previous.app");
  await mkdir(target);
  await writeFile(join(target, "v"), "old");
  await mkdir(staged, { recursive: true });
  await writeFile(join(staged, "v"), "new");
  swapBundle(fs, target, staged, backup);
  assert.equal(await readFile(join(target, "v"), "utf8"), "new");
  assert.equal(await readFile(join(backup, "v"), "utf8"), "old");

  await mkdir(staged, { recursive: true });
  let calls = 0;
  const failing = {
    ...fs,
    renameSync: (/** @type {string} */ a, /** @type {string} */ b) => {
      if (++calls === 2) throw new Error("EPERM");
      fs.renameSync(a, b);
    },
  };
  assert.throws(() => swapBundle(failing, target, staged, backup), /EPERM/);
  assert.equal(await readFile(join(target, "v"), "utf8"), "new", "the installed app is back in place");
});

/**
 * A feed with one zip; `ditto` is replaced by a copy of a prepared bundle.
 * @param {{ version: string, zip: Buffer, sizeInFeed?: number, shaInFeed?: string }} o
 */
async function macFeed(o) {
  const sha = o.shaInFeed ?? createHash("sha512").update(o.zip).digest("base64");
  const yml = `version: ${o.version}\nfiles:\n  - url: coreline-deck-${o.version}-mac-arm64.zip\n    sha512: ${sha}\n    size: ${o.sizeInFeed ?? o.zip.length}\npath: x\n`;
  /** @type {string[]} */
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(`${req.url}${req.headers.authorization ? " (key)" : ""}`);
    if (req.url === "/feed/latest-mac.yml") return res.end(yml);
    if (req.url === `/feed/coreline-deck-${o.version}-mac-arm64.zip`) return res.end(o.zip);
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
  return { url: `http://127.0.0.1:${port}/feed/`, requests, close: () => new Promise((r) => server.close(() => r(undefined))) };
}

/** @param {string} root @param {string} version */
async function makeUpdater(root, version) {
  const apps = join(root, "Applications");
  const bundle = join(apps, "Coreline Deck.app");
  await mkdir(join(bundle, "Contents"), { recursive: true });
  await writeFile(join(bundle, "Contents", "Info.plist"), PLIST.replace("0.3.0", "0.2.0"));
  /** @type {Array<[string, string[]]>} */
  const ran = [];
  /** @type {Array<[string, string[]]>} */
  const spawned = [];
  let quit = 0;
  const run = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
    ran.push([cmd, args]);
    if (cmd.endsWith("ditto")) {
      const into = /** @type {string} */ (args[3]);
      await mkdir(join(into, "Coreline Deck.app", "Contents"), { recursive: true });
      await writeFile(join(into, "Coreline Deck.app", "Contents", "Info.plist"), PLIST.replace("0.3.0", version));
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const u = new MacZipUpdater({
    currentVersion: "0.2.0",
    arch: "arm64",
    bundle,
    home: root,
    cacheDir: join(root, "cache"),
    fs,
    run,
    spawn: (cmd, args) => {
      spawned.push([cmd, args]);
      return { unref() {} };
    },
    quit: () => quit++,
    pid: 99,
  });
  return { u, bundle, ran, spawned, quits: () => quit };
}

test("the macOS updater downloads, verifies and unpacks the zip, then swaps the bundles and restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "deck-mac-"));
  const feed = await macFeed({ version: "0.3.0", zip: Buffer.from("zip bytes of 0.3.0") });
  try {
    const { u, bundle, ran, spawned, quits } = await makeUpdater(root, "0.3.0");
    /** @type {string[]} */
    const events = [];
    for (const e of ["update-available", "update-not-available", "update-downloaded", "error"]) u.on(e, () => events.push(e));
    u.setFeedURL({ url: feed.url });
    u.requestHeaders = { authorization: "Bearer k" };
    await u.checkForUpdates();
    await u.downloading;
    assert.deepEqual(events, ["update-available", "update-downloaded"]);
    assert.deepEqual(feed.requests, ["/feed/latest-mac.yml (key)", "/feed/coreline-deck-0.3.0-mac-arm64.zip (key)"]);
    assert.ok(ran.some(([cmd, args]) => cmd.endsWith("ditto") && args[0] === "-x"));
    assert.ok(ran.some(([cmd, args]) => cmd.endsWith("xattr") && args.includes("com.apple.quarantine")));
    assert.equal(u.staged?.version, "0.3.0");

    u.quitAndInstall(true, true);
    assert.equal(plistVersion(await readFile(join(bundle, "Contents", "Info.plist"), "utf8")), "0.3.0");
    assert.equal(fs.existsSync(join(root, "Applications", ".coreline-deck-update")), false, "the staging folder is gone");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]?.[0], "/bin/sh");
    assert.equal(quits(), 1);

    // A second check of the same version reuses the verified zip: no second download.
    const again = await makeUpdater(await mkdtemp(join(tmpdir(), "deck-mac-")), "0.3.0");
    again.u.opts.cacheDir = join(root, "cache");
    again.u.setFeedURL({ url: feed.url });
    await again.u.checkForUpdates();
    await again.u.downloading;
    assert.equal(feed.requests.filter((r) => r.includes(".zip")).length, 1);
  } finally {
    await feed.close();
  }
});

test("a download that does not match the feed, or an app of another version, is refused", async () => {
  for (const [what, opts, unpacked, pattern] of /** @type {const} */ ([
    ["size", { sizeInFeed: 5 }, "0.3.0", /bytes, the feed says 5/],
    ["sha512", { shaInFeed: "bm9wZQ==" }, "0.3.0", /sha512 does not match/],
    ["version", {}, "0.2.9", /unpacked app is version 0\.2\.9/],
  ])) {
    const root = await mkdtemp(join(tmpdir(), "deck-mac-bad-"));
    const feed = await macFeed({ version: "0.3.0", zip: Buffer.from("zip bytes"), ...opts });
    try {
      const { u, bundle } = await makeUpdater(root, unpacked);
      /** @type {Error[]} */
      const errors = [];
      u.on("error", (e) => errors.push(e));
      u.setFeedURL({ url: feed.url });
      await u.checkForUpdates();
      await u.downloading;
      assert.match(String(errors[0]?.message), pattern, what);
      assert.equal(u.staged, null, what);
      assert.deepEqual(fs.readdirSync(join(root, "cache")).filter((n) => n.endsWith(".partial")), [], `${what}: no partial file is left`);
      u.quitAndInstall(true, true);
      assert.equal(plistVersion(await readFile(join(bundle, "Contents", "Info.plist"), "utf8")), "0.2.0", `${what}: the installed app is untouched`);
    } finally {
      await feed.close();
    }
  }
});

test("a Deck opened from its disk image moves to Applications, unless a newer one is there", async () => {
  const root = await mkdtemp(join(tmpdir(), "deck-move-"));
  const dmg = join(root, "Volumes", "Coreline Deck", "Coreline Deck.app");
  await mkdir(join(dmg, "Contents"), { recursive: true });
  await writeFile(join(dmg, "Contents", "Info.plist"), PLIST);
  /** @type {Array<[string, string[]]>} */
  const spawned = [];
  const run = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
    if (cmd.endsWith("ditto")) fs.cpSync(/** @type {string} */ (args[0]), /** @type {string} */ (args[1]), { recursive: true });
    return { code: 0, stdout: "", stderr: "" };
  };
  // /Applications is not writable here (the test is not root), so the move goes to ~/Applications.
  const o = { bundle: dmg, home: root, version: "0.3.0", fs, run, spawn: (/** @type {string} */ cmd, /** @type {string[]} */ args) => (spawned.push([cmd, args]), { unref() {} }), pid: 5 };
  const writableRoot = (() => {
    try {
      fs.accessSync("/Applications", 2);
      return true;
    } catch {
      return false;
    }
  })();
  if (writableRoot) return; // a developer Mac with a writable /Applications: nothing to assert without touching it
  assert.equal(await relocate(o), true);
  const target = join(root, "Applications", "Coreline Deck.app");
  assert.equal(plistVersion(await readFile(join(target, "Contents", "Info.plist"), "utf8")), "0.3.0");
  assert.equal(spawned.length, 1);
  // A newer Deck already installed is started as it is.
  await writeFile(join(target, "Contents", "Info.plist"), PLIST.replace("0.3.0", "0.4.0"));
  assert.equal(await relocate(o), true);
  assert.equal(plistVersion(await readFile(join(target, "Contents", "Info.plist"), "utf8")), "0.4.0");
});
