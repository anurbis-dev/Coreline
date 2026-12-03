import { test } from "node:test";
import assert from "node:assert/strict";
import { detectVisitor, installSteps, pickInstaller, signInLink } from "./deck-download.js";

const UA = {
  win: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  linux: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
  linuxArm: "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36",
};

test("the visitor's OS and architecture from the user agent and client hints", () => {
  assert.deepEqual(detectVisitor({ userAgent: UA.win }), { os: "windows", arch: "x64" });
  assert.deepEqual(detectVisitor({ userAgent: UA.win, hintPlatform: "Windows", hintArch: "arm", hintBitness: "64" }), { os: "windows", arch: "arm64" });
  assert.deepEqual(detectVisitor({ userAgent: UA.mac }), { os: "macos", arch: null }, "Safari says Intel on Apple silicon too");
  assert.deepEqual(detectVisitor({ userAgent: UA.mac, hintPlatform: "macOS", hintArch: "arm", hintBitness: "64" }), { os: "macos", arch: "arm64" });
  assert.deepEqual(detectVisitor({ userAgent: UA.mac, touchPoints: 5 }), { os: "mobile", arch: null }, "an iPad");
  assert.deepEqual(detectVisitor({ userAgent: UA.linux }), { os: "linux", arch: "x64" });
  assert.deepEqual(detectVisitor({ userAgent: UA.linuxArm }), { os: "linux", arch: "arm64" });
  assert.equal(detectVisitor({ userAgent: UA.iphone }).os, "mobile");
  assert.equal(detectVisitor({ userAgent: UA.android }).os, "mobile");
  assert.equal(detectVisitor({ userAgent: "curl/8" }).os, "other");
});

/** @param {string} name @param {"windows"|"macos"|"linux"} platform @param {string} kind @param {string|null} arch */
const inst = (name, platform, kind, arch) => ({ name, platform, kind, arch, size: 1, url: `/api/deck/updates/stable/${name}` });
const ALL = [
  inst("d-win-x64.exe", "windows", "nsis", "x64"),
  inst("d-mac-x64.dmg", "macos", "dmg", "x64"),
  inst("d-mac-arm64.dmg", "macos", "dmg", "arm64"),
  inst("d-linux-x86_64.AppImage", "linux", "appimage", "x64"),
  inst("d-linux-amd64.deb", "linux", "deb", "x64"),
  inst("d-linux-x86_64.rpm", "linux", "rpm", "x64"),
];

test("the right installer comes first", () => {
  assert.equal(pickInstaller(ALL, { os: "windows", arch: "x64" }).recommended?.name, "d-win-x64.exe");
  assert.equal(pickInstaller(ALL, { os: "windows", arch: "arm64" }).recommended?.name, "d-win-x64.exe", "x64 runs on Windows on ARM");
  assert.equal(pickInstaller(ALL, { os: "macos", arch: "x64" }).recommended?.name, "d-mac-x64.dmg");
  assert.equal(pickInstaller(ALL, { os: "macos", arch: null }).recommended?.name, "d-mac-arm64.dmg");
  assert.equal(pickInstaller(ALL, { os: "linux", arch: "x64" }).recommended?.name, "d-linux-x86_64.AppImage");
  assert.equal(pickInstaller(ALL.filter((i) => i.kind !== "appimage"), { os: "linux", arch: "x64" }).recommended?.name, "d-linux-amd64.deb");
  const phone = pickInstaller(ALL, { os: "mobile", arch: null });
  assert.equal(phone.recommended, null);
  assert.equal(phone.others.length, ALL.length);
  assert.equal(pickInstaller(ALL, { os: "windows", arch: "x64" }).others.length, ALL.length - 1);
  assert.equal(pickInstaller([], { os: "windows", arch: "x64" }).recommended, null);
});

test("steps per installer end with connecting Deck to this server", () => {
  for (const kind of ["nsis", "dmg", "appimage", "deb", "rpm", "zip"]) assert.equal(installSteps(kind).at(-1), "deck.page.stepConnect", kind);
  assert.equal(signInLink("https://cl.studio.lan"), "coreline-deck://sign-in?server=https%3A%2F%2Fcl.studio.lan");
});
