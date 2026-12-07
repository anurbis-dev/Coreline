// Deck's own updater on macOS (ADR-0056). electron-updater hands macOS updates to Squirrel.Mac, which accepts only
// apps signed with a developer identity; Deck instead downloads the release's zip from the same feed, checks its size
// and sha512 against latest-mac.yml, unpacks it next to the installed app, checks the unpacked bundle's version, and
// on install swaps the two bundles with renames (the old one comes back if the second rename fails), then starts the
// new one once this process has exited. It speaks the part of electron-updater's interface that updater.js uses.
//
// The same swap moves a Deck opened from its disk image or from App Translocation into Applications on its first
// start (/Applications when writable, else ~/Applications), so it can update itself from then on.

import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { basename, dirname, join } from "node:path";
import { compareVersions, isVersion, metadataVersion } from "./updater.js";

/**
 * @typedef {{ url: string, sha512: string, size: number | null }} FeedFile
 * @typedef {{ version: string, files: FeedFile[] }} UpdateInfo
 * @typedef {{
 *   existsSync(p: string): boolean,
 *   renameSync(a: string, b: string): void,
 *   rmSync(p: string, o: { recursive?: boolean, force?: boolean }): void,
 *   mkdirSync(p: string, o: { recursive: boolean }): unknown,
 *   readdirSync(p: string): string[],
 *   readFileSync(p: string): Buffer,
 *   accessSync(p: string, mode?: number): void,
 *   statSync(p: string): { size: number },
 * }} Fs
 * @typedef {(cmd: string, args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} Run
 * @typedef {(cmd: string, args: string[], opts: { detached: boolean, stdio: "ignore" }) => { unref(): void }} Spawn
 */

/** @param {string} v */
function unquote(v) {
  const t = v.trim();
  return (t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')) ? t.slice(1, -1) : t;
}

/**
 * The version and files of an update metadata file as electron-builder writes it (only the keys Deck needs).
 * @param {string} yml
 * @returns {UpdateInfo | null}
 */
export function parseUpdateInfo(yml) {
  const version = metadataVersion(yml);
  if (!version) return null;
  /** @type {FeedFile[]} */
  const files = [];
  /** @type {Partial<FeedFile> | null} */
  let file = null;
  let inFiles = false;
  for (const line of yml.split(/\r?\n/)) {
    if (/^files:\s*$/.test(line)) {
      inFiles = true;
      continue;
    }
    if (inFiles && /^\S/.test(line)) inFiles = false;
    if (!inFiles) continue;
    const item = /^\s*-\s+url:\s*(.+)$/.exec(line);
    if (item) {
      file = { url: unquote(/** @type {string} */ (item[1])) };
      files.push(/** @type {FeedFile} */ (file));
      continue;
    }
    const kv = /^\s+(sha512|size):\s*(.+)$/.exec(line);
    if (kv && file) {
      if (kv[1] === "sha512") file.sha512 = unquote(/** @type {string} */ (kv[2]));
      else file.size = Number(unquote(/** @type {string} */ (kv[2])));
    }
  }
  return { version, files: files.filter((f) => f.url && f.sha512).map((f) => ({ url: f.url, sha512: f.sha512, size: Number.isFinite(f.size) ? /** @type {number} */ (f.size) : null })) };
}

/**
 * The zip for this Mac: one named for its architecture, else a universal one, else an Intel one without an arch
 * suffix (electron-builder names x64 builds without it), else nothing.
 * @param {FeedFile[]} files
 * @param {string} arch
 */
export function pickZip(files, arch) {
  const zips = files.filter((f) => /\.zip$/i.test(f.url));
  return (
    zips.find((f) => f.url.includes(`-${arch}.`) || f.url.includes(`-${arch}-`)) ??
    zips.find((f) => /universal/i.test(f.url)) ??
    (arch === "x64" ? zips.find((f) => !/arm64/i.test(f.url)) : undefined) ??
    null
  );
}

/**
 * `CFBundleShortVersionString` from an XML Info.plist.
 * @param {string} text
 */
export function plistVersion(text) {
  const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(text);
  return m ? /** @type {string} */ (m[1]).trim() : null;
}

/**
 * Where Deck installs: the folder of the running bundle when it can write there; else ~/Applications (an administrator
 * put Deck in /Applications, which a standard user cannot change).
 * @param {{ bundle: string, home: string, writable: (dir: string) => boolean }} o
 */
export function bundleTarget(o) {
  if (o.writable(dirname(o.bundle))) return o.bundle;
  return join(o.home, "Applications", basename(o.bundle));
}

/**
 * Where a Deck opened read-only (disk image, App Translocation) moves on its first start.
 * @param {{ bundle: string, home: string, writable: (dir: string) => boolean }} o
 */
export function relocationTarget(o) {
  return join(o.writable("/Applications") ? "/Applications" : join(o.home, "Applications"), basename(o.bundle));
}

/**
 * Replaces `target` with `staged` by two renames; the old bundle goes to `backup` and comes back if the second rename
 * fails, so the target path never stays empty.
 * @param {Pick<Fs, "existsSync" | "renameSync" | "rmSync">} fs
 * @param {string} target
 * @param {string} staged
 * @param {string} backup
 */
export function swapBundle(fs, target, staged, backup) {
  fs.rmSync(backup, { recursive: true, force: true });
  const had = fs.existsSync(target);
  if (had) fs.renameSync(target, backup);
  try {
    fs.renameSync(staged, target);
  } catch (error) {
    if (had) fs.renameSync(backup, target);
    throw error;
  }
}

/**
 * The detached shell that waits for this process to exit, removes the old bundle, and opens the new one.
 * @param {{ pid: number, target: string, backup: string, run: boolean }} o
 * @returns {[string, string[]]}
 */
export function relauncher(o) {
  const script = `while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; rm -rf "$3"; [ "$4" = 1 ] && { /usr/bin/open "$2" || exec "$2/Contents/MacOS/$5"; }; exit 0`;
  const exe = "coreline-deck";
  return ["/bin/sh", ["-c", script, "sh", String(o.pid), o.target, o.backup, o.run ? "1" : "0", exe]];
}

export class MacZipUpdater extends EventEmitter {
  /**
   * @param {{
   *   currentVersion: string,
   *   arch: string,
   *   bundle: string,
   *   home: string,
   *   cacheDir: string,
   *   fs: Fs,
   *   run: Run,
   *   spawn: Spawn,
   *   fetch?: typeof fetch,
   *   quit: () => void,
   *   pid?: number,
   * }} opts
   */
  constructor(opts) {
    super();
    this.opts = opts;
    this.autoDownload = true;
    this.autoInstallOnAppQuit = false;
    this.allowDowngrade = true;
    this.forceDevUpdateConfig = false;
    /** @type {import("node:http").OutgoingHttpHeaders | null} */
    this.requestHeaders = null;
    this.feed = "";
    /** @type {{ version: string, app: string, stage: string } | null} */
    this.staged = null;
    /** @type {Promise<void> | null} */
    this.downloading = null;
  }

  /** @param {{ url: string }} o */
  setFeedURL(o) {
    this.feed = o.url.endsWith("/") ? o.url : `${o.url}/`;
  }

  headers() {
    return /** @type {Record<string, string>} */ (this.requestHeaders ?? {});
  }

  /** Where the update is installed. */
  target() {
    return bundleTarget({ bundle: this.opts.bundle, home: this.opts.home, writable: (dir) => this.writable(dir) });
  }

  /** @param {string} dir */
  writable(dir) {
    try {
      this.opts.fs.accessSync(dir, 2 /* W_OK */);
      return true;
    } catch {
      return false;
    }
  }

  async checkForUpdates() {
    try {
      const fetchFn = this.opts.fetch ?? fetch;
      const res = await fetchFn(new URL("latest-mac.yml", this.feed), { headers: this.headers(), cache: "no-store", signal: AbortSignal.timeout(20_000) });
      if (res.status === 404) {
        this.emit("update-not-available", {});
        return { updateInfo: null };
      }
      if (!res.ok) throw new Error(`update feed answered HTTP ${res.status}`);
      const info = parseUpdateInfo(await res.text());
      if (!info) throw new Error("latest-mac.yml has no version");
      const newer = this.allowDowngrade ? info.version !== this.opts.currentVersion : compareVersions(info.version, this.opts.currentVersion) > 0;
      if (!newer) {
        this.emit("update-not-available", info);
        return { updateInfo: info };
      }
      this.emit("update-available", info);
      if (this.autoDownload && !this.downloading) {
        this.downloading = this.download(info)
          .catch((error) => {
            this.emit("error", error);
          })
          .finally(() => {
            this.downloading = null;
          });
      }
      return { updateInfo: info };
    } catch (error) {
      this.emit("error", error);
      throw error;
    }
  }

  /**
   * Downloads the zip (a verified one from an earlier attempt is reused), then unpacks it next to the target.
   * @param {UpdateInfo} info
   */
  async download(info) {
    const file = pickZip(info.files, this.opts.arch);
    if (!file) throw new Error(`latest-mac.yml names no zip for ${this.opts.arch}`);
    const fs = this.opts.fs;
    fs.mkdirSync(this.opts.cacheDir, { recursive: true });
    const name = basename(new URL(file.url, this.feed).pathname);
    const zip = join(this.opts.cacheDir, name);
    if (!(fs.existsSync(zip) && (await this.sha512(zip)) === file.sha512)) {
      const partial = `${zip}.partial`;
      fs.rmSync(partial, { force: true });
      await this.fetchTo(new URL(file.url, this.feed), partial, file.size);
      const size = fs.statSync(partial).size;
      if (file.size !== null && size !== file.size) {
        fs.rmSync(partial, { force: true });
        throw new Error(`${name}: downloaded ${size} bytes, the feed says ${file.size}`);
      }
      const sum = await this.sha512(partial);
      if (sum !== file.sha512) {
        fs.rmSync(partial, { force: true });
        throw new Error(`${name}: sha512 does not match the feed`);
      }
      fs.rmSync(zip, { force: true });
      fs.renameSync(partial, zip);
    }
    this.staged = await this.unpack(zip, info.version);
    // Older downloads are not needed any more.
    for (const other of fs.readdirSync(this.opts.cacheDir)) if (other !== name) fs.rmSync(join(this.opts.cacheDir, other), { recursive: true, force: true });
    this.emit("update-downloaded", { version: info.version });
  }

  /**
   * @param {URL} url
   * @param {string} path
   * @param {number | null} expected
   */
  async fetchTo(url, path, expected) {
    const fetchFn = this.opts.fetch ?? fetch;
    const res = await fetchFn(url, { headers: this.headers(), redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`downloading ${basename(url.pathname)} answered HTTP ${res.status}`);
    const total = expected ?? (Number(res.headers.get("content-length")) || 0);
    const out = createWriteStream(path);
    let done = 0;
    let lastPercent = -1;
    try {
      for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (res.body))) {
        if (!out.write(chunk)) await new Promise((resolve) => out.once("drain", () => resolve(undefined)));
        done += chunk.length;
        const percent = total ? Math.floor((done / total) * 100) : 0;
        if (percent !== lastPercent) {
          lastPercent = percent;
          this.emit("download-progress", { percent, transferred: done, total });
        }
      }
    } finally {
      await new Promise((resolve, reject) => out.end((/** @type {Error | null | undefined} */ e) => (e ? reject(e) : resolve(undefined))));
    }
  }

  /** @param {string} path */
  async sha512(path) {
    const { createReadStream } = await import("node:fs");
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("base64");
  }

  /**
   * Unpacks the zip into a folder next to the target (same volume, so the swap is a rename) and checks the bundle.
   * @param {string} zip
   * @param {string} version
   */
  async unpack(zip, version) {
    const fs = this.opts.fs;
    const target = this.target();
    fs.mkdirSync(dirname(target), { recursive: true });
    const stage = join(dirname(target), ".coreline-deck-update");
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    // ditto keeps the bundle's symlinks, permissions and signature as Finder's unzip would.
    const r = await this.opts.run("/usr/bin/ditto", ["-x", "-k", zip, stage]);
    if (r.code !== 0) throw new Error(`unpacking the update failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    const app = fs.readdirSync(stage).find((n) => n.endsWith(".app"));
    if (!app) throw new Error("the update zip holds no app");
    const staged = join(stage, app);
    const found = await this.bundleVersion(staged);
    if (found !== version) throw new Error(`the unpacked app is version ${found ?? "unknown"}, the feed says ${version}`);
    // Deck downloaded it itself; nothing should mark it as quarantined.
    await this.opts.run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", staged]);
    return { version, app: staged, stage };
  }

  /** @param {string} bundle */
  async bundleVersion(bundle) {
    const plist = join(bundle, "Contents", "Info.plist");
    try {
      const fromXml = plistVersion(this.opts.fs.readFileSync(plist).toString("utf8"));
      if (fromXml) return fromXml;
    } catch {
      return null;
    }
    const r = await this.opts.run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist]);
    const v = r.stdout.trim();
    return r.code === 0 && isVersion(v) ? v : null;
  }

  /**
   * Swaps the bundles and starts the new one after this process exits. Deck has stopped its agent by now.
   * @param {boolean} [_isSilent]
   * @param {boolean} [isForceRunAfter]
   */
  quitAndInstall(_isSilent, isForceRunAfter = true) {
    const staged = this.staged;
    if (!staged) {
      this.emit("error", new Error("no downloaded update to install"));
      return;
    }
    const target = this.target();
    const backup = join(dirname(target), ".coreline-deck-previous.app");
    try {
      swapBundle(this.opts.fs, target, staged.app, backup);
      this.opts.fs.rmSync(staged.stage, { recursive: true, force: true });
    } catch (error) {
      this.emit("error", error);
      return;
    }
    const [cmd, args] = relauncher({ pid: this.opts.pid ?? process.pid, target, backup, run: isForceRunAfter });
    this.opts.spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
    this.opts.quit();
  }
}

/**
 * Moves a Deck opened from its disk image or App Translocation into Applications and starts it there; a newer or equal
 * Deck already there is started instead. Returns false when nothing was done (the caller goes on starting).
 * @param {{ bundle: string, home: string, version: string, fs: Fs, run: Run, spawn: Spawn, pid?: number }} o
 */
export async function relocate(o) {
  const writable = (/** @type {string} */ dir) => {
    try {
      o.fs.accessSync(dir, 2);
      return true;
    } catch {
      return false;
    }
  };
  const target = relocationTarget({ bundle: o.bundle, home: o.home, writable });
  const backup = join(dirname(target), ".coreline-deck-previous.app");
  let installed = null;
  try {
    installed = plistVersion(o.fs.readFileSync(join(target, "Contents", "Info.plist")).toString("utf8"));
  } catch {
    installed = null;
  }
  if (!installed || !isVersion(installed) || compareVersions(installed, o.version) < 0) {
    o.fs.mkdirSync(dirname(target), { recursive: true });
    const stage = join(dirname(target), ".coreline-deck-move");
    o.fs.rmSync(stage, { recursive: true, force: true });
    o.fs.mkdirSync(stage, { recursive: true });
    const staged = join(stage, basename(o.bundle));
    const r = await o.run("/usr/bin/ditto", [o.bundle, staged]);
    if (r.code !== 0) return false;
    await o.run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", staged]);
    swapBundle(o.fs, target, staged, backup);
    o.fs.rmSync(stage, { recursive: true, force: true });
  }
  const [cmd, args] = relauncher({ pid: o.pid ?? process.pid, target, backup, run: true });
  o.spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
  return true;
}
