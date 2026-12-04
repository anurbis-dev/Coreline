// Deck updates from the Coreline server it is signed in to (ADR-0053). The server's public /api/deck/compat names the
// feed, the channel, the oldest Deck it accepts and the download page. Where Deck can replace itself (an NSIS install,
// a properly signed macOS app, an AppImage) electron-updater downloads in the background and installs when Deck quits
// or on "Restart to update"; elsewhere Deck reads the same metadata file and offers a link to the download page.

import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";

/** First check after start, then every few hours. */
export const CHECK_DELAY_MS = 30_000;
export const CHECK_EVERY_MS = 4 * 3600_000;
const TIMEOUT_MS = 20_000;

/**
 * @typedef {"auto" | "notify" | "off"} UpdateMode
 * @typedef {{ minimumVersion: string, channel: string, feed: string, downloadPage: string }} Compat
 * @typedef {{
 *   mode: UpdateMode,
 *   reason: string,
 *   status: "idle" | "checking" | "downloading" | "ready" | "available" | "current" | "error",
 *   current: string,
 *   version: string | null,
 *   percent: number | null,
 *   minimum: string | null,
 *   required: boolean,
 *   downloadPage: string | null,
 *   error: string | null,
 * }} UpdateState
 * @typedef {{
 *   autoDownload: boolean,
 *   autoInstallOnAppQuit: boolean,
 *   allowDowngrade: boolean,
 *   forceDevUpdateConfig?: boolean,
 *   requestHeaders: import("node:http").OutgoingHttpHeaders | null,
 *   setFeedURL(options: { provider: "generic", url: string, channel?: string, useMultipleRangeRequest?: boolean }): void,
 *   checkForUpdates(): Promise<unknown>,
 *   quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void,
 *   on(event: string, listener: (...args: any[]) => void): unknown,
 * }} UpdaterLike
 */

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Compares semantic versions: negative when a < b. The same rules as the server's (apps/server/src/deck/release-files.ts).
 * @param {string} a
 * @param {string} b
 */
export function compareVersions(a, b) {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) throw new Error(`not a semantic version: ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return Math.sign(d);
  }
  const ra = pa[4];
  const rb = pb[4];
  if (ra === rb) return 0;
  if (ra === undefined) return 1;
  if (rb === undefined) return -1;
  const xa = ra.split(".");
  const xb = rb.split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const ia = xa[i];
    const ib = xb[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb && Number(ia) !== Number(ib)) return Math.sign(Number(ia) - Number(ib));
    if (na !== nb) return na ? -1 : 1;
    if (!na && ia !== ib) return ia < ib ? -1 : 1;
  }
  return 0;
}

/**
 * The update metadata file electron-builder writes for this platform.
 * @param {string} platform
 * @param {string} arch
 */
export function metadataName(platform, arch) {
  if (platform === "win32") return "latest.yml";
  if (platform === "darwin") return "latest-mac.yml";
  return arch === "arm64" ? "latest-linux-arm64.yml" : "latest-linux.yml";
}

/**
 * The `version` of an update metadata file.
 * @param {string} yml
 */
export function metadataVersion(yml) {
  const m = /^version:[ \t]*(['"]?)([^'"\s#]+)\1[ \t]*(?:#.*)?$/m.exec(yml);
  return m && SEMVER.test(/** @type {string} */ (m[2])) ? /** @type {string} */ (m[2]) : null;
}

/**
 * Whether this install can replace itself, and why.
 * @param {{
 *   packaged: boolean,
 *   platform: string,
 *   execPath: string,
 *   resourcesPath: string,
 *   env: Record<string, string | undefined>,
 *   productName: string,
 *   exists: (path: string) => boolean,
 *   readText: (path: string) => string | null,
 *   macSignature: (bundle: string) => Promise<"identity" | "adhoc" | "unsigned">,
 * }} o
 * @returns {Promise<{ mode: UpdateMode, reason: string }>}
 */
export async function updateMode(o) {
  if (!o.packaged) return { mode: "off", reason: "development" };
  if (o.platform === "win32") {
    // The per-user NSIS installer puts its uninstaller next to the executable; an unpacked build has none.
    return o.exists(join(dirname(o.execPath), `Uninstall ${o.productName}.exe`)) ? { mode: "auto", reason: "nsis" } : { mode: "notify", reason: "unpacked" };
  }
  if (o.platform === "darwin") {
    const bundle = dirname(dirname(dirname(o.execPath)));
    if (o.execPath.includes("/AppTranslocation/") || o.execPath.startsWith("/Volumes/")) return { mode: "notify", reason: "read-only location" };
    const signature = await o.macSignature(bundle).catch(() => /** @type {const} */ ("unsigned"));
    // Squirrel.Mac accepts an update only from an app signed with a real identity.
    return signature === "identity" ? { mode: "auto", reason: "signed" } : { mode: "notify", reason: signature === "adhoc" ? "ad-hoc signature" : "unsigned" };
  }
  if (o.env.APPIMAGE) return { mode: "auto", reason: "appimage" };
  const kind = o.readText(join(o.resourcesPath, "package-type"))?.trim();
  return { mode: "notify", reason: kind ? `${kind} package` : "unpacked" };
}

/**
 * Reads how a macOS app bundle is signed from `codesign -dv` (which writes to stderr).
 * @param {(cmd: string, args: string[]) => Promise<{ code: number, stderr: string }>} run
 * @param {string} bundle
 * @returns {Promise<"identity" | "adhoc" | "unsigned">}
 */
export async function macSignature(run, bundle) {
  const { code, stderr } = await run("codesign", ["-dv", "--verbose=2", bundle]);
  if (code !== 0) return "unsigned";
  if (/Signature=adhoc/.test(stderr)) return "adhoc";
  return /^Authority=/m.test(stderr) ? "identity" : "adhoc";
}

/**
 * The feed URL and the headers to send: the API key goes only to the server Deck is signed in to.
 * @param {string} server
 * @param {Compat} compat
 * @param {string} apiKey
 */
export function feedOf(server, compat, apiKey) {
  const base = new URL(server.endsWith("/") ? server : `${server}/`);
  const url = new URL(compat.feed, base);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  /** @type {Record<string, string>} */
  const headers = url.origin === base.origin ? { authorization: `Bearer ${apiKey}` } : {};
  return { url: url.href, headers, downloadPage: new URL(compat.downloadPage, base).href };
}

/**
 * @param {unknown} v
 * @returns {v is Compat}
 */
function isCompat(v) {
  const c = /** @type {Record<string, unknown> | null} */ (v);
  return !!c && typeof c.minimumVersion === "string" && SEMVER.test(c.minimumVersion) && typeof c.feed === "string" && typeof c.downloadPage === "string";
}

export class Updates extends EventEmitter {
  /**
   * @param {{
   *   current: string,
   *   mode: UpdateMode,
   *   reason?: string,
   *   platform: string,
   *   arch: string,
   *   session: () => { server: string, apiKey: string } | null,
   *   updater?: () => UpdaterLike,
   *   fetch?: typeof fetch,
   *   autoDownload?: boolean,
   *   log?: (message: string) => void,
   * }} opts
   */
  constructor(opts) {
    super();
    this.opts = opts;
    /** @type {UpdateState} */
    this.current = {
      mode: opts.mode,
      reason: opts.reason ?? "",
      status: "idle",
      current: opts.current,
      version: null,
      percent: null,
      minimum: null,
      required: false,
      downloadPage: null,
      error: null,
    };
    /** @type {UpdaterLike | null} */
    this.updater = null;
    /** @type {Promise<UpdateState> | null} */
    this.running = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    this.timer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.first = null;
    this.checkedFor = "";
  }

  /** @returns {UpdateState} */
  state() {
    return { ...this.current };
  }

  /** Checks after a short delay, then every few hours. */
  start() {
    if (this.current.mode === "off") return;
    this.first = setTimeout(() => {
      this.first = null;
      void this.check();
    }, CHECK_DELAY_MS);
    this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS);
    this.first.unref?.();
    this.timer.unref?.();
  }

  stop() {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = this.timer = null;
  }

  /** After a sign-in to another server (or as another key), checks right away; at start the delayed check covers it. */
  sessionChanged() {
    if (this.current.mode === "off") return;
    const s = this.opts.session();
    const id = s ? `${s.server}\n${s.apiKey}` : "";
    if (id === this.checkedFor) return;
    this.checkedFor = id;
    if (s && !this.first) void this.check();
  }

  /** @param {Partial<UpdateState>} patch */
  set(patch) {
    this.current = { ...this.current, ...patch };
    this.emit("change", this.state());
  }

  /** One check; concurrent calls share it. */
  check() {
    if (!this.running) this.running = this.run().finally(() => (this.running = null));
    return this.running;
  }

  async run() {
    const s = this.opts.session();
    if (!s) return this.state();
    this.checkedFor = `${s.server}\n${s.apiKey}`;
    const fetchFn = this.opts.fetch ?? fetch;
    const busy = this.current.status === "downloading" || this.current.status === "ready";
    // A known answer stays visible while checking again; only a first check (or one after an error) shows "checking".
    if (this.current.status === "idle" || this.current.status === "error") this.set({ status: "checking", error: null });
    try {
      const res = await fetchFn(new URL("api/deck/compat", s.server.endsWith("/") ? s.server : `${s.server}/`), { signal: AbortSignal.timeout(TIMEOUT_MS) });
      const compat = res.ok ? await res.json() : null;
      // A server from before ADR-0053 has no compat answer: nothing to update from.
      if (!isCompat(compat)) {
        if (!busy) this.set({ status: "idle", minimum: null, required: false, downloadPage: null });
        return this.state();
      }
      const feed = feedOf(s.server, compat, s.apiKey);
      this.set({ minimum: compat.minimumVersion, required: compareVersions(this.opts.current, compat.minimumVersion) < 0, downloadPage: feed.downloadPage });
      if (busy) return this.state();
      if (this.current.mode === "auto") await this.checkAuto(feed);
      else if (this.current.mode === "notify") await this.checkNotify(feed, fetchFn);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.opts.log?.(`coreline deck: update check failed: ${message}`);
      this.set(this.current.status === "checking" ? { status: "error", error: message } : { error: message });
    }
    return this.state();
  }

  /**
   * Reads the metadata file and compares versions, for installs that cannot replace themselves.
   * @param {{ url: string, headers: Record<string, string> }} feed
   * @param {typeof fetch} fetchFn
   */
  async checkNotify(feed, fetchFn) {
    const res = await fetchFn(new URL(metadataName(this.opts.platform, this.opts.arch), feed.url), { headers: feed.headers, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
    // No release for this platform on the channel yet.
    if (res.status === 404) return this.set({ status: "current", version: null });
    if (!res.ok) throw new Error(`update feed answered HTTP ${res.status}`);
    const version = metadataVersion(await res.text());
    if (!version) throw new Error("the update metadata has no version");
    this.set(compareVersions(version, this.opts.current) > 0 ? { status: "available", version } : { status: "current", version: null });
  }

  /**
   * electron-updater with the generic provider; it downloads in the background unless told not to.
   * @param {{ url: string, headers: Record<string, string> }} feed
   */
  async checkAuto(feed) {
    const u = this.updaterOnce();
    // Always latest*.yml: the channel is in the feed URL (ADR-0053), never in the file name.
    u.setFeedURL({ provider: "generic", url: feed.url, channel: "latest", useMultipleRangeRequest: false });
    u.requestHeaders = feed.headers;
    const result = await u.checkForUpdates();
    // An updater that is not active (for example an AppImage without APPIMAGE) answers null and emits nothing.
    if (result == null && this.current.status === "checking") this.set({ status: "idle" });
  }

  updaterOnce() {
    if (this.updater) return this.updater;
    if (!this.opts.updater) throw new Error("no updater");
    const u = this.opts.updater();
    const download = this.opts.autoDownload !== false;
    u.autoDownload = download;
    // Deck quits with app.exit, which skips electron-updater's quit hook: install() is called from Deck's own quit.
    u.autoInstallOnAppQuit = false;
    // A rollback on the server reaches the workstations: Deck follows what its channel serves.
    u.allowDowngrade = true;
    u.on("update-available", (/** @type {{ version: string }} */ info) => this.set({ status: download ? "downloading" : "available", version: info.version, percent: download ? 0 : null }));
    u.on("update-not-available", () => this.set({ status: "current", version: null, percent: null }));
    u.on("download-progress", (/** @type {{ percent: number }} */ p) => this.set({ percent: Math.round(p.percent) }));
    u.on("update-downloaded", (/** @type {{ version: string }} */ info) => this.set({ status: "ready", version: info.version, percent: 100 }));
    u.on("error", (/** @type {Error} */ error) => {
      this.opts.log?.(`coreline deck: update failed: ${error?.message ?? error}`);
      if (this.current.status !== "ready") this.set({ status: "error", error: error?.message ?? String(error), percent: null });
    });
    this.updater = u;
    return u;
  }

  /**
   * Starts the downloaded installer; Deck has stopped its agent by then. Returns false when there is nothing to install.
   * @param {boolean} restart start Deck again afterwards
   */
  install(restart) {
    if (this.current.status !== "ready" || !this.updater) return false;
    this.updater.quitAndInstall(true, restart);
    return true;
  }
}
