// Start with the system: the XDG autostart entry on Linux, the login items on Windows and macOS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Autostart, desktopEntry, HIDDEN_FLAG, linuxAutostartPath, quoteExecArg } from "./autostart.js";

test("Exec arguments are quoted as the Desktop Entry Specification asks", () => {
  assert.equal(quoteExecArg("/opt/Coreline Deck/coreline-deck"), '"/opt/Coreline Deck/coreline-deck"');
  assert.equal(quoteExecArg('/a/"b"/$c/`d`/\\e/100%'), '"/a/\\"b\\"/\\$c/\\`d\\`/\\\\e/100%%"');
  const entry = desktopEntry({ exec: "/home/ann/Apps/Coreline Deck.AppImage", name: "Coreline Deck", comment: "Connects" });
  assert.match(entry, /^\[Desktop Entry\]\n/);
  assert.match(entry, /^Exec="\/home\/ann\/Apps\/Coreline Deck\.AppImage" --hidden$/m);
  assert.match(entry, /^Type=Application$/m);
  assert.equal(linuxAutostartPath({ XDG_CONFIG_HOME: "/x" }, "/home/ann"), join("/x", "autostart", "coreline-deck.desktop"));
  assert.equal(linuxAutostartPath({}, "/home/ann"), join("/home/ann", ".config", "autostart", "coreline-deck.desktop"));
});

test("Linux: the switch writes and removes the autostart entry; an AppImage starts from its own file", async () => {
  const home = await mkdtemp(join(tmpdir(), "coreline-deck-autostart-"));
  try {
    const loginItems = { getLoginItemSettings: () => assert.fail("not on Linux"), setLoginItemSettings: () => assert.fail("not on Linux") };
    const autostart = new Autostart({ loginItems, platform: "linux", execPath: "/tmp/.mount_x/coreline-deck", env: { APPIMAGE: "/home/ann/Coreline.AppImage" }, home, name: "Coreline Deck", comment: "c" });
    assert.equal(await autostart.get(), false);
    await autostart.set(true);
    assert.equal(await autostart.get(), true);
    const text = await readFile(join(home, ".config", "autostart", "coreline-deck.desktop"), "utf8");
    assert.match(text, /^Exec="\/home\/ann\/Coreline\.AppImage" --hidden$/m);
    await autostart.set(false);
    assert.equal(await autostart.get(), false);
    await autostart.set(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Windows and macOS use the login items; Windows starts Deck hidden in the tray", async () => {
  /** @type {unknown[]} */
  const calls = [];
  let on = false;
  const loginItems = {
    getLoginItemSettings: (/** @type {unknown} */ options) => {
      calls.push(["get", options]);
      return { openAtLogin: on };
    },
    setLoginItemSettings: (/** @type {{ openAtLogin: boolean }} */ settings) => {
      calls.push(["set", settings]);
      on = settings.openAtLogin;
    },
  };
  const win = new Autostart({ loginItems, platform: "win32", execPath: "C:\\Deck\\coreline-deck.exe", env: {}, name: "n", comment: "c" });
  await win.set(true);
  assert.equal(await win.get(), true);
  assert.deepEqual(calls, [
    ["set", { openAtLogin: true, path: "C:\\Deck\\coreline-deck.exe", args: [HIDDEN_FLAG] }],
    ["get", { path: "C:\\Deck\\coreline-deck.exe", args: [HIDDEN_FLAG] }],
  ]);
  calls.length = 0;
  const mac = new Autostart({ loginItems, platform: "darwin", env: {}, name: "n", comment: "c" });
  await mac.set(false);
  assert.equal(await mac.get(), false);
  assert.deepEqual(calls, [["set", { openAtLogin: false }], ["get", {}]]);
});
