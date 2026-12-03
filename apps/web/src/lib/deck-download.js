// The "Download Coreline Deck" page's logic (ADR-0053): which installer suits the visitor's computer, the steps to
// install it, and the link that starts Deck with the sign-in form filled in for this server. Pure, so it is tested
// without a browser.

/**
 * @typedef {{ name: string, platform: "windows" | "macos" | "linux", arch: string | null, kind: string, size: number, url: string }} Installer
 * @typedef {{ os: "windows" | "macos" | "linux" | "mobile" | "other", arch: string | null }} Visitor
 */

/**
 * The visitor's OS and, when the browser tells, architecture. Client hints (`userAgentData`) are preferred; the user
 * agent string is the fallback. Apple silicon Macs report "Intel" in the user agent, so their architecture stays
 * unknown unless client hints give it.
 * @param {{ userAgent: string, platform?: string, hintPlatform?: string, hintArch?: string, hintBitness?: string, touchPoints?: number }} b
 * @returns {Visitor}
 */
export function detectVisitor(b) {
  const ua = b.userAgent;
  const hint = (b.hintPlatform ?? "").toLowerCase();
  let os = /** @type {Visitor["os"]} */ ("other");
  if (/android|iphone|ipod/i.test(ua) || hint === "android" || hint === "ios") os = "mobile";
  // iPadOS asks for desktop pages and calls itself a Mac; touch gives it away.
  else if (/ipad/i.test(ua) || (/macintosh/i.test(ua) && (b.touchPoints ?? 0) > 1)) os = "mobile";
  else if (hint === "windows" || /windows/i.test(ua)) os = "windows";
  else if (hint === "macos" || /macintosh|mac os x/i.test(ua)) os = "macos";
  else if (hint === "linux" || hint === "chrome os" || /linux|x11|cros/i.test(ua)) os = "linux";
  let arch = null;
  const hintArch = (b.hintArch ?? "").toLowerCase();
  if (hintArch === "arm") arch = b.hintBitness === "32" ? "armv7l" : "arm64";
  else if (hintArch === "x86") arch = b.hintBitness === "32" ? "ia32" : "x64";
  else if (/aarch64|arm64/i.test(ua)) arch = "arm64";
  else if (/x86_64|x64|win64|amd64|wow64/i.test(ua)) arch = "x64";
  else if (os === "windows") arch = "x64";
  return { os, arch };
}

/** Installer preference per OS: the first kind found wins. */
const PREFERRED = { windows: ["nsis"], macos: ["dmg"], linux: ["appimage", "deb", "rpm"] };

/**
 * The installer to offer first, and every other one.
 * @param {Installer[]} installers
 * @param {Visitor} visitor
 * @returns {{ recommended: Installer | null, others: Installer[] }}
 */
export function pickInstaller(installers, visitor) {
  const kinds = visitor.os === "windows" || visitor.os === "macos" || visitor.os === "linux" ? PREFERRED[visitor.os] : [];
  const archRank = (/** @type {Installer} */ i) => (visitor.arch && i.arch === visitor.arch ? 0 : i.arch === "universal" ? 1 : visitor.arch === null && (i.arch === "x64" || i.arch === null) ? 2 : i.arch === null ? 3 : 4);
  const candidates = installers
    .filter((i) => i.platform === visitor.os && kinds.includes(i.kind))
    .sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || archRank(a) - archRank(b));
  // A Mac of unknown architecture gets the arm64 build first (every Mac sold since 2021), unless there is a universal one.
  if (visitor.os === "macos" && visitor.arch === null) candidates.sort((a, b) => macRank(a) - macRank(b));
  // Another architecture is still offered first: Windows on ARM and Apple silicon run x64 builds.
  const recommended = candidates[0] ?? null;
  return { recommended, others: installers.filter((i) => i !== recommended) };
}

/** @param {Installer} i */
function macRank(i) {
  return i.kind !== "dmg" ? 9 : i.arch === "universal" ? 0 : i.arch === "arm64" ? 1 : 2;
}

/**
 * The steps after the download, as translation keys, for the installer chosen.
 * @param {string} kind
 * @returns {string[]}
 */
export function installSteps(kind) {
  switch (kind) {
    case "nsis":
      return ["deck.page.stepWindows", "deck.page.stepConnect"];
    case "dmg":
      return ["deck.page.stepMac", "deck.page.stepMacOpen", "deck.page.stepConnect"];
    case "appimage":
      return ["deck.page.stepAppImage", "deck.page.stepConnect"];
    case "deb":
      return ["deck.page.stepDeb", "deck.page.stepConnect"];
    case "rpm":
      return ["deck.page.stepRpm", "deck.page.stepConnect"];
    default:
      return ["deck.page.stepConnect"];
  }
}

/**
 * The link that opens Coreline Deck with the sign-in form filled in for this server (apps/deck/src/deep-link.js).
 * @param {string} origin this page's origin, e.g. "https://coreline.studio.lan"
 */
export function signInLink(origin) {
  return `coreline-deck://sign-in?server=${encodeURIComponent(origin)}`;
}

/**
 * The translation key naming an installer, e.g. "Windows (x64)".
 * @param {Installer} i
 */
export function installerLabelKey(i) {
  return `deck.kind.${i.kind}`;
}
