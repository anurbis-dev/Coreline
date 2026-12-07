// The Photoshop and Premiere panels Deck installs (ADR-0056): where Adobe's installer agent is, its arguments and
// answers, the package Deck builds, and when it installs, updates, repairs or leaves the panel alone. UPIA itself is a
// stand-in here; no Creative Cloud runs in CI.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import { inflateRawSync, crc32 } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isUxpHost, Panels, parseList, pluginFiles, pluginHash, upiaArgs, upiaMessage, upiaOk, upiaPath } from "./uxp-panels.js";
import { zip } from "./zip.js";

/**
 * Reads a zip written by zip.js: name and bytes of each entry, checked against its CRC.
 * @param {Buffer} buf
 */
function unzip(buf) {
  /** @type {Record<string, string>} */
  const out = {};
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8);
    const crc = buf.readUInt32LE(at + 14);
    const size = buf.readUInt32LE(at + 18);
    const nameLength = buf.readUInt16LE(at + 26);
    const name = buf.subarray(at + 30, at + 30 + nameLength).toString("utf8");
    const body = buf.subarray(at + 30 + nameLength, at + 30 + nameLength + size);
    const data = method === 8 ? inflateRawSync(body) : body;
    assert.equal(crc32(data), crc, name);
    out[name] = data.toString("utf8");
    at += 30 + nameLength + size;
  }
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50, "the end record closes the file");
  return out;
}

test("the zip writer: entries come back with their names and bytes", () => {
  const big = "x".repeat(5000);
  const files = unzip(zip([{ name: "manifest.json", data: Buffer.from('{"id":"a"}') }, { name: "lib/big.txt", data: Buffer.from(big) }, { name: "empty", data: Buffer.alloc(0) }]));
  assert.deepEqual(files, { "manifest.json": '{"id":"a"}', "lib/big.txt": big, empty: "" });
  assert.deepEqual(zip([{ name: "a", data: Buffer.from("1") }]), zip([{ name: "a", data: Buffer.from("1") }]), "the same files give the same bytes");
});

test("UPIA: where Creative Cloud keeps it, its arguments, its list and its answers", () => {
  assert.equal(
    upiaPath("win32", { CommonProgramFiles: "D:\\Common" }),
    "D:\\Common\\Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe",
  );
  assert.match(String(upiaPath("win32", {})), /^C:\\Program Files\\Common Files\\Adobe\\/);
  assert.match(String(upiaPath("darwin", {})), /^\/Library\/Application Support\/Adobe\/.+\/UnifiedPluginInstallerAgent$/);
  assert.equal(upiaPath("linux", {}), null);
  assert.deepEqual(upiaArgs("win32", "install", "C:\\p.ccx"), ["/install", "C:\\p.ccx"]);
  assert.deepEqual(upiaArgs("darwin", "list", "all"), ["--list", "all"]);
  assert.ok(isUxpHost("photoshop") && isUxpHost("premiere") && !isUxpHost("blender") && !isUxpHost("toString"));

  const list = `UnifiedPluginInstallerAgent version 1.2.3
All Extensions
  Status        Extension Name                    Version
=================================================================
  Enabled       Coreline for Photoshop            1.0.0
  Disabled      Some Other Panel                  2.1.0
`;
  assert.deepEqual(parseList(list), [
    { enabled: true, name: "Coreline for Photoshop", version: "1.0.0" },
    { enabled: false, name: "Some Other Panel", version: "2.1.0" },
  ]);
  assert.deepEqual(parseList("Status   Extension Name   Version\n"), [], "a table with no rows");
  assert.equal(parseList("Usage: UnifiedPluginInstallerAgent ..."), null, "an unknown answer: Deck trusts its record");

  assert.equal(upiaOk({ code: 0, stdout: "Installation Successful", stderr: "" }), true);
  assert.equal(upiaOk({ code: 0, stdout: "", stderr: "" }), true);
  assert.equal(upiaOk({ code: 0, stdout: "Failed to install, status = -251!", stderr: "" }), false);
  assert.equal(upiaOk({ code: 1, stdout: "", stderr: "" }), false);
  assert.equal(upiaMessage({ code: 0, stdout: "Starting\nFailed to install, status = -251!\nDone", stderr: "" }), "Failed to install, status = -251!");
  assert.equal(upiaMessage({ code: 3, stdout: "", stderr: "" }), "exit code 3");
});

/** A plugins folder with a Photoshop panel, a data folder, and a stand-in UPIA. */
async function setup(o = { upia: true }) {
  const root = await fsp.mkdtemp(join(tmpdir(), "deck-panels-"));
  const plugins = join(root, "integrations");
  const ps = join(plugins, "photoshop");
  await fsp.mkdir(join(ps, "tests"), { recursive: true });
  await fsp.writeFile(join(ps, "manifest.json"), JSON.stringify({ id: "coreline.photoshop", name: "Coreline for Photoshop", version: "1.0.0" }));
  await fsp.writeFile(join(ps, "index.js"), "v1");
  await fsp.writeFile(join(ps, "tests", "x.test.js"), "left out");
  const common = join(root, "Common");
  const upia = join(common, "Adobe", "Adobe Desktop Common", "RemoteComponents", "UPI", "UnifiedPluginInstallerAgent", "UnifiedPluginInstallerAgent.exe");
  if (o.upia) {
    await fsp.mkdir(join(upia, ".."), { recursive: true });
    await fsp.writeFile(upia, "");
  }
  /** @type {string[][]} */
  const calls = [];
  /** @type {Set<string>} */
  const installed = new Set();
  let failNext = "";
  /** @type {import("./uxp-panels.js").Run} */
  const run = async (cmd, args) => {
    assert.equal(cmd, upia);
    calls.push(args);
    const [op, value] = args;
    if (op === "/list") return { code: 0, stdout: `Status  Extension Name  Version\n${[...installed].map((n) => `Enabled  ${n}  1.0.0`).join("\n")}\n`, stderr: "" };
    if (op === "/remove") {
      installed.delete(String(value));
      return { code: 0, stdout: "Removal successful", stderr: "" };
    }
    if (failNext) {
      const message = failNext;
      failNext = "";
      return { code: 0, stdout: message, stderr: "" };
    }
    // The package must be a zip with the plugin at its root.
    const files = unzip(await fsp.readFile(String(value)));
    assert.deepEqual(Object.keys(files).sort(), ["index.js", "manifest.json"]);
    installed.add(JSON.parse(String(files["manifest.json"])).name);
    return { code: 0, stdout: "Installation Successful", stderr: "" };
  };
  const make = () => new Panels({ platform: "win32", env: {}, upia, pluginsDir: plugins, dataDir: join(root, "data"), fs: /** @type {any} */ (fsp), run });
  return { root, ps, calls, installed, make, fail: (/** @type {string} */ m) => (failNext = m) };
}

test("Deck installs a panel once, again when its files change, and again when it went missing", async () => {
  const s = await setup();
  const panels = s.make();
  /** @type {string[]} */
  const states = [];
  panels.on("change", (st) => states.push(st.photoshop.status));
  assert.deepEqual(await panels.ensure("photoshop"), { status: "installed", version: "1.0.0", message: null });
  assert.deepEqual(states, ["installing", "installed"]);
  assert.deepEqual(s.calls.map((c) => c[0]), ["/install"]);
  assert.ok(s.installed.has("Coreline for Photoshop"));

  // Current and present: only the list is read.
  await panels.ensure("photoshop");
  assert.deepEqual(s.calls.map((c) => c[0]), ["/install", "/list"]);

  // A Deck update changed the panel: the old one is removed, the new one installed.
  await fsp.writeFile(join(s.ps, "index.js"), "v2");
  await s.make().ensure("photoshop");
  assert.deepEqual(s.calls.slice(2).map((c) => c[0]), ["/remove", "/install"]);

  // Removed in Creative Cloud: the next start repairs it.
  s.installed.clear();
  s.calls.length = 0;
  await s.make().repairInstalled();
  assert.deepEqual(s.calls.map((c) => c[0]), ["/list", "/install"]);
  assert.ok(s.installed.has("Coreline for Photoshop"));
  const record = JSON.parse(await fsp.readFile(join(s.root, "data", "panels.json"), "utf8"));
  assert.equal(record.photoshop.hash, pluginHash(await pluginFiles(/** @type {any} */ (fsp), s.ps)));
});

test("a failed install shows the reason and is not recorded; without UPIA the package waits for Creative Cloud", async () => {
  const s = await setup();
  s.fail("Failed to install, status = -251!");
  const panels = s.make();
  assert.deepEqual(await panels.ensure("photoshop"), { status: "failed", version: null, message: "Failed to install, status = -251!" });
  await assert.rejects(fsp.readFile(join(s.root, "data", "panels.json")), "nothing recorded");
  assert.equal((await panels.ensure("photoshop", { force: true })).status, "installed", "Try again");

  const none = await setup({ upia: false });
  const manual = none.make();
  assert.deepEqual(await manual.ensure("photoshop"), { status: "manual", version: null, message: null });
  assert.match(String(manual.packages.photoshop), /coreline\.photoshop-1\.0\.0-[0-9a-f]{12}\.ccx$/);
  assert.deepEqual(none.calls, []);
  assert.deepEqual(await new Panels({ platform: "linux", env: {}, pluginsDir: "", dataDir: "", fs: /** @type {any} */ (fsp), run: none.make().opts.run }).ensure("premiere"), { status: "unsupported", version: null, message: null });
});

test("the panels Deck ships pack and install as they are", async () => {
  const integrations = new URL("../../../integrations/", import.meta.url);
  for (const key of ["photoshop", "premiere"]) {
    const files = await pluginFiles(/** @type {any} */ (fsp), fileURLToPath(new URL(key, integrations)));
    const manifest = JSON.parse(String(files.find((f) => f.name === "manifest.json")?.data));
    assert.equal(manifest.manifestVersion, 5, key);
    assert.match(manifest.name, /^Coreline for /, `${key}: a name of its own, so the installer's list tells the two apart`);
    assert.ok(files.length > 3 && files.every((f) => !f.name.includes("tests/")), key);
    assert.ok(Object.keys(unzip(zip(files))).includes("manifest.json"));
  }
});

test("a launch waits for the panel only when it is not known to be installed (ADR-0056)", async () => {
  const s = await setup();
  const panels = s.make();
  // Missing: the launch's wait is the install.
  assert.equal((await panels.forLaunch("photoshop")).status, "installed");
  assert.deepEqual(s.calls.map((c) => c[0]), ["/install"]);
  // Installed in this run: no installer call at all.
  assert.equal((await panels.forLaunch("photoshop")).status, "installed");
  assert.equal(s.calls.length, 1);

  // A launch during the start's repair waits for that check instead of running a second one.
  const next = s.make();
  const repair = next.repairInstalled();
  const launch = next.forLaunch("photoshop");
  await repair;
  assert.equal((await launch).status, "installed");
  assert.deepEqual(s.calls.slice(1).map((c) => c[0]), ["/list"]);

  // After a failure a launch tries once more.
  const failing = await setup();
  failing.fail("Failed to install, status = -251!");
  const p = failing.make();
  assert.equal((await p.ensure("photoshop")).status, "failed");
  assert.equal((await p.forLaunch("photoshop")).status, "installed");
});
