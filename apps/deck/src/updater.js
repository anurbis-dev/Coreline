// Deck updates from the Coreline server it is signed in to (ADR-0053, ADR-0056). After sign-in Deck asks the server
// which channel it follows (GET /api/deck/channel: its workstation's, its user's, else the studio's), where that feed
// is, and the version below which it must update at once. Where Deck can replace itself (an NSIS install, an app
// bundle on macOS, an AppImage) it downloads every newer release by itself, verifies it, and installs it: before work
// starts when Deck starts, at once when the release is required, otherwise as soon as no program is connected. Where
// it cannot (deb and rpm packages, which the system's package manager updates; unpacked builds) it reads the same
// metadata file and offers a link to the download page.

import { EventEmitter } from "node:events";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";

/** Checks while running: often enough that a required release lands within the half hour, cheap for the server. */
export const CHECK_EVERY_MS = 30 * 60_000;
/** How long a start waits for the update check before it shows the work UI anyway (a slow or unreachable server). */
export const STARTUP_CHECK_MS = 15_000;
/** Waits between attempts after a network or download error, then every ten minutes. */
export const RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000];
/** A download with no progress for this long is given up and tried again (a hung connection never holds the start). */
export const STALL_MS = 120_000;
const TIMEOUT_MS = 20_000;

/**
 * @typedef {"auto" | "notify" | "off"} UpdateMode
 * @typedef {"open" | "checking" | "updating" | "blocked"} Gate
 * @typedef {{ minimumVersion: string, requiredVersion?: string, channel: string, feed: string, downloadPage: string, assigned?: string | null }} Compat
 * @typedef {{
 *   mode: UpdateMode,
 *   reason: string,
 *   status: "idle" | "checking" | "downloading" | "ready" | "available" | "current" | "error",
 *   current: string,
 *   version: string | null,
 *   percent: number | null,
 *   minimum: string | null,
 *   required: boolean,
 *   channel: string | null,
 *   downloadPage: string | null,
 *   error: string | null,
 *   gate: Gate,
 *   retryAt: number | null,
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
 * @typedef {{ server: string, apiKey: string, device?: { id: string, name: string } | null }} UpdateSession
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

/** @param {unknown} v @returns {v is string} */
export function isVersion(v) {
  return typeof v === "string" && SEMVER.test(v);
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
 * The app bundle a macOS executable belongs to (`/Applications/Coreline Deck.app/Contents/MacOS/coreline-deck`).
 * @param {string} execPath
 */
export function macBundle(execPath) {
  return dirname(dirname(dirname(execPath)));
}

/**
 * A macOS app started from the disk image or from App Translocation (a quarantined download opened in place) runs from
 * a read-only copy: Deck first moves itself to Applications (ADR-0056).
 * @param {string} execPath
 */
export function macReadOnly(execPath) {
  return execPath.includes("/AppTranslocation/") || execPath.startsWith("/Volumes/");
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
 * }} o
 * @returns {Promise<{ mode: UpdateMode, reason: string }>}
 */
export async function updateMode(o) {
  if (!o.packaged) return { mode: "off", reason: "development" };
  if (o.platform === "win32") {
    // The per-user NSIS installer puts its uninstaller next to the executable, named after the package's file name
    // (`Uninstall coreline-deck.exe`, older builds the product name); an unpacked build is a developer's.
    const dir = win32.dirname(o.execPath);
    const names = [`Uninstall ${win32.basename(o.execPath, ".exe")}.exe`, `Uninstall ${o.productName}.exe`];
    return names.some((n) => o.exists(win32.join(dir, n))) ? { mode: "auto", reason: "nsis" } : { mode: "notify", reason: "unpacked" };
  }
  if (o.platform === "darwin") {
    // Deck replaces its own bundle from the release's zip (mac-updater.js); a read-only copy moves to Applications first.
    return macReadOnly(o.execPath) ? { mode: "notify", reason: "read-only location" } : { mode: "auto", reason: "app bundle" };
  }
  if (o.env.APPIMAGE) return { mode: "auto", reason: "appimage" };
  // deb and rpm belong to the system's package manager: the studio's IT updates them.
  const kind = o.readText(join(o.resourcesPath, "package-type"))?.trim();
  return { mode: "notify", reason: kind ? `${kind} package` : "unpacked" };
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
 * The wait before attempt `n` (0-based) after a failure.
 * @param {number} attempt
 */
export function retryDelay(attempt) {
  return /** @type {number} */ (RETRY_MS[Math.max(0, Math.min(attempt, RETRY_MS.length - 1))]);
}

/**
 * Whether a downloaded update is installed now (ADR-0056): while the start waits for it, when the release is
 * required, or when no program is connected to the agent (null: no agent runs, so nothing can be connected).
 * Otherwise it waits for that moment, or for Deck's next quit or start.
 * @param {{ gate: Gate, required: boolean, programs: number | null }} o
 */
export function installNow(o) {
  return o.gate !== "open" || o.required || o.programs === null || o.programs === 0;
}

/**
 * The arguments a restarted Deck gets: the Chromium switches it was started with (containers need `--no-sandbox`),
 * never a sign-in link, a smoke flag or anything else that acts once.
 * @param {string[]} argv the switches after the executable
 */
export function relaunchArgs(argv) {
  return argv.filter((a) => /^--(no-sandbox|disable-dev-shm-usage|disable-gpu|ozone-platform(=.*)?|enable-features=.+|disable-features=.+)$/.test(a));
}

/**
 * Puts a downloaded AppImage in place of the running one in one rename, so the path never points at nothing and keeps
 * its name (desktop shortcuts and the login item stay valid); then starts it when asked (ADR-0056). electron-updater's
 * own install deletes the old file first and renames the new one to the version's name.
 * @param {{
 *   appImage: string | undefined,
 *   downloaded: string | null | undefined,
 *   run: boolean,
 *   args: string[],
 *   env: Record<string, string | undefined>,
 *   fs: { copyFileSync: (a: string, b: string) => void, chmodSync: (p: string, m: number) => void, renameSync: (a: string, b: string) => void, rmSync: (p: string, o: { force: boolean }) => void },
 *   spawn: (cmd: string, args: string[], opts: { detached: boolean, stdio: "ignore", env: Record<string, string | undefined> }) => { unref(): void },
 *   pid?: number,
 * }} o
 */
export function installAppImage(o) {
  const target = o.appImage;
  if (!target || !isAbsolute(target) || target.includes("\0")) throw new Error(`APPIMAGE is not an absolute path: ${String(target)}`);
  if (!o.downloaded) throw new Error("no downloaded update to install");
  // Next to the target, so the rename stays on one file system and is atomic.
  const temp = join(dirname(target), `.${basename(target)}.update-${o.pid ?? process.pid}`);
  try {
    o.fs.copyFileSync(o.downloaded, temp);
    o.fs.chmodSync(temp, 0o755);
    o.fs.renameSync(temp, target);
  } catch (error) {
    o.fs.rmSync(temp, { force: true });
    throw error;
  }
  if (o.run) o.spawn(target, o.args, { detached: true, stdio: "ignore", env: { ...o.env, APPIMAGE_SILENT_INSTALL: "true" } }).unref();
  return true;
}

/**
 * @param {unknown} v
 * @returns {v is Compat}
 */
function isCompat(v) {
  const c = /** @type {Record<string, unknown> | null} */ (v);
  return !!c && isVersion(c.minimumVersion) && typeof c.feed === "string" && typeof c.downloadPage === "string";
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

export class Updates extends EventEmitter {
  /**
   * @param {{
   *   current: string,
   *   mode: UpdateMode,
   *   reason?: string,
   *   platform: string,
   *   arch: string,
   *   session: () => UpdateSession | null,
   *   updater?: () => UpdaterLike,
   *   fetch?: typeof fetch,
   *   autoDownload?: boolean,
   *   log?: (message: string) => void,
   *   now?: () => number,
   *   schedule?: (run: () => void, ms: number) => { cancel(): void },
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
      channel: null,
      downloadPage: null,
      error: null,
      gate: "open",
      retryAt: null,
    };
    /** @type {UpdaterLike | null} */
    this.updater = null;
    /** @type {Promise<UpdateState> | null} */
    this.running = null;
    /** @type {{ cancel(): void } | null} */
    this.timer = null;
    /** @type {{ cancel(): void } | null} */
    this.retryTimer = null;
    this.attempt = 0;
    this.checkedFor = "";
    this.stopped = false;
    /** When the download last moved. */
    this.progressAt = 0;
    /** @type {{ cancel(): void } | null} */
    this.watchdog = null;
  }

  /** @returns {UpdateState} */
  state() {
    return { ...this.current };
  }

  /** @param {() => void} run @param {number} ms */
  schedule(run, ms) {
    if (this.opts.schedule) return this.opts.schedule(run, ms);
    const t = setTimeout(run, ms);
    t.unref?.();
    return { cancel: () => clearTimeout(t) };
  }

  /** Checks every half hour from now on; the start's own check is `startup()`. */
  start() {
    if (this.current.mode === "off") return;
    this.stopped = false;
    const again = () => {
      this.timer = this.schedule(again, CHECK_EVERY_MS);
      void this.check();
    };
    this.timer = this.schedule(again, CHECK_EVERY_MS);
  }

  stop() {
    this.stopped = true;
    this.timer?.cancel();
    this.retryTimer?.cancel();
    this.watchdog?.cancel();
    this.timer = this.retryTimer = this.watchdog = null;
  }

  /** After a sign-in to another server (or as another key), checks right away. */
  sessionChanged() {
    if (this.current.mode === "off") return;
    const s = this.opts.session();
    const id = s ? `${s.server}\n${s.apiKey}` : "";
    if (id === this.checkedFor) return;
    this.checkedFor = id;
    if (s) void this.check();
  }

  /** @param {Partial<UpdateState>} patch */
  set(patch) {
    const was = this.current.status;
    this.current = { ...this.current, ...patch };
    if ("percent" in patch || this.current.status !== was) this.progressAt = (this.opts.now ?? Date.now)();
    if (this.current.status === "downloading" && !this.watchdog) this.watch();
    this.emit("change", this.state());
  }

  /** While downloading: a download that has not moved for STALL_MS fails, and the retry starts it again. */
  watch() {
    this.watchdog = this.schedule(() => {
      this.watchdog = null;
      if (this.current.status !== "downloading") return;
      if ((this.opts.now ?? Date.now)() - this.progressAt >= STALL_MS) this.failed(new Error("the download stalled"), "download");
      else this.watch();
    }, 30_000);
  }

  /** One check; concurrent calls share it. */
  check() {
    if (!this.running) this.running = this.run().finally(() => (this.running = null));
    return this.running;
  }

  /** "Retry" in the window: try again now, from the first wait. */
  retry() {
    this.attempt = 0;
    this.retryTimer?.cancel();
    this.retryTimer = null;
    return this.check();
  }

  /** A failed check or download is tried again after a growing wait (5 s up to 10 min). */
  retryLater() {
    if (this.stopped || this.retryTimer || this.current.mode === "off") return;
    const wait = retryDelay(this.attempt++);
    this.set({ retryAt: (this.opts.now ?? Date.now)() + wait });
    this.retryTimer = this.schedule(() => {
      this.retryTimer = null;
      void this.check();
    }, wait);
  }

  /** A check that answered: the next failure starts from the shortest wait again. */
  succeeded() {
    this.attempt = 0;
    this.retryTimer?.cancel();
    this.retryTimer = null;
    if (this.current.retryAt !== null) this.set({ retryAt: null });
  }

  /**
   * The start's check (ADR-0056). Resolves to "install" when a newer release is downloaded and verified (the caller
   * installs it and restarts before the agent starts), "blocked" when this version is below the required one and the
   * update failed (the window shows the error with Retry; retries go on, and a later download arrives as a `change`
   * to `ready`), or "open" to go on: no update, no session, a server that does not answer in time, or an update that
   * failed while this version is still allowed.
   * @param {number} [timeoutMs]
   * @returns {Promise<"open" | "install" | "blocked">}
   */
  async startup(timeoutMs = STARTUP_CHECK_MS) {
    if (this.current.mode === "off" || !this.opts.session()) {
      this.set({ gate: "open" });
      return "open";
    }
    this.set({ gate: "checking" });
    /** @type {{ cancel(): void } | null} */
    let timer = null;
    const timedOut = await Promise.race([
      this.check().then(() => false),
      new Promise((resolve) => {
        timer = this.schedule(() => resolve(true), timeoutMs);
      }),
    ]);
    /** @type {{ cancel(): void } | null} */ (timer)?.cancel();
    if (!timedOut && this.current.mode === "auto" && this.current.status === "downloading") {
      this.set({ gate: "updating" });
      await this.until((st) => st.status === "ready" || st.status === "error");
    }
    const st = this.current;
    if (st.status === "ready") {
      this.set({ gate: "updating" });
      return "install";
    }
    if (st.status === "error" && st.required && st.mode === "auto") {
      this.set({ gate: "blocked" });
      return "blocked";
    }
    this.set({ gate: "open" });
    return "open";
  }

  /**
   * Resolves when the state matches.
   * @param {(state: UpdateState) => boolean} test
   * @returns {Promise<UpdateState>}
   */
  until(test) {
    if (test(this.current)) return Promise.resolve(this.state());
    return new Promise((resolve) => {
      const on = (/** @type {UpdateState} */ st) => {
        if (!test(st)) return;
        this.off("change", on);
        resolve(st);
      };
      this.on("change", on);
    });
  }

  /**
   * What the server says about this Deck: its channel and feed (ADR-0056), else, from a server before ADR-0056, the
   * public compatibility answer for the studio channel.
   * @param {UpdateSession} s
   * @param {typeof fetch} fetchFn
   * @returns {Promise<Compat | null>}
   */
  async info(s, fetchFn) {
    const base = s.server.endsWith("/") ? s.server : `${s.server}/`;
    if (s.device) {
      const q = new URLSearchParams({ device: s.device.id, name: s.device.name.slice(0, 200), version: this.opts.current, platform: this.opts.platform, arch: this.opts.arch });
      const res = await fetchFn(new URL(`api/deck/channel?${q}`, base), { headers: { authorization: `Bearer ${s.apiKey}` }, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
      if (res.ok) {
        const v = await res.json();
        if (isCompat(v)) return v;
      }
    }
    const res = await fetchFn(new URL("api/deck/compat", base), { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const compat = res.ok ? await res.json() : null;
    return isCompat(compat) ? compat : null;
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
      const compat = await this.info(s, fetchFn);
      // A server from before ADR-0053 has no compat answer: nothing to update from.
      if (!compat) {
        if (!busy) this.set({ status: "idle", minimum: null, required: false, downloadPage: null });
        this.succeeded();
        return this.state();
      }
      const feed = feedOf(s.server, compat, s.apiKey);
      const required = isVersion(compat.requiredVersion) && compareVersions(compat.requiredVersion, compat.minimumVersion) > 0 ? compat.requiredVersion : compat.minimumVersion;
      const below = compareVersions(this.opts.current, required) < 0;
      // The requirement was lifted (an administrator lowered it or rolled the channel back): work goes on.
      const reopen = !below && this.current.gate === "blocked" ? { gate: /** @type {Gate} */ ("open") } : {};
      this.set({ minimum: required, required: below, downloadPage: feed.downloadPage, channel: compat.channel ?? null, ...reopen });
      if (busy) return this.state();
      if (this.current.mode === "auto") await this.checkAuto(feed);
      else if (this.current.mode === "notify") await this.checkNotify(feed, fetchFn);
      if (this.current.status !== "error") this.succeeded();
    } catch (error) {
      this.failed(error, "check");
    }
    return this.state();
  }

  /**
   * A failed check or download: shown, logged, and tried again later. A required update that fails while running keeps
   * the window on the error with Retry; the agent, if running, is left alone.
   * @param {unknown} error
   * @param {string} what
   */
  failed(error, what) {
    const message = messageOf(error);
    this.opts.log?.(`coreline deck: update ${what} failed: ${message}`);
    const blocked = this.current.required && this.current.mode === "auto" && this.current.gate === "open";
    this.set({ status: "error", error: message, percent: null, ...(blocked ? { gate: /** @type {Gate} */ ("blocked") } : {}) });
    this.retryLater();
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
   * The updater (electron-updater, or Deck's own on macOS) with the generic provider: it downloads in the background,
   * verifies size and sha512 against the metadata, and reports `ready`.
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
    u.on("update-downloaded", (/** @type {{ version: string }} */ info) => {
      this.succeeded();
      this.set({ status: "ready", version: info.version, percent: 100, error: null });
    });
    u.on("error", (/** @type {Error} */ error) => {
      if (this.current.status !== "ready") this.failed(error, "download");
    });
    this.updater = u;
    return u;
  }

  /**
   * Starts the downloaded installer; Deck has stopped its agent by then. Returns false when there is nothing to install.
   * @param {boolean} restart start Deck again afterwards
   * @param {boolean} [silent] false shows the installer's progress (Windows), so the person sees the update through
   *   to the restart; a Deck working in the tray installs silently
   */
  install(restart, silent = true) {
    if (this.current.status !== "ready" || !this.updater) return false;
    this.updater.quitAndInstall(silent, restart);
    return true;
  }
}
