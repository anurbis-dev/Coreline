// The Coreline panels for Photoshop and Premiere Pro, installed by Deck (ADR-0056). UXP plugins take no search path
// from the process that starts the host (ADR-0052), so Deck installs them the way Creative Cloud does: it packs the
// plugin folder it ships into a `.ccx` and hands it to Adobe's Unified Plugin Installer Agent (UPIA), the command-line
// tool Creative Cloud installs next to itself, which needs no clicks. Deck remembers what it installed (a hash of the
// plugin files) and installs again when the files change with a Deck update, or when the plugin went missing (the
// installer's list no longer names it). Without UPIA (no Creative Cloud app on this computer) Deck offers the `.ccx`
// to open, which Creative Cloud installs after one confirmation.

import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";
import { zip } from "./zip.js";

/** Software keys whose Coreline plugin is a UXP panel, with the folder under integrations/. */
export const UXP_HOSTS = /** @type {const} */ ({ photoshop: "photoshop", premiere: "premiere" });

/**
 * @typedef {keyof typeof UXP_HOSTS} UxpHost
 * @typedef {{ status: "installing" | "installed" | "failed" | "manual" | "unsupported", version: string | null, message: string | null }} PanelState
 * @typedef {{ hash: string, version: string, name: string, at: string }} Installed
 * @typedef {(cmd: string, args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} Run
 * @typedef {{
 *   readFile(p: string): Promise<Buffer>,
 *   writeFile(p: string, data: Buffer | string): Promise<void>,
 *   readdir(p: string, o: { withFileTypes: true }): Promise<Array<{ name: string, isDirectory(): boolean, isFile(): boolean }>>,
 *   mkdir(p: string, o: { recursive: true }): Promise<unknown>,
 *   rm(p: string, o: { force: true, recursive?: boolean }): Promise<void>,
 *   access(p: string): Promise<void>,
 *   rename(a: string, b: string): Promise<void>,
 * }} Fs
 */

/**
 * @param {unknown} key
 * @returns {key is UxpHost}
 */
export function isUxpHost(key) {
  return typeof key === "string" && Object.hasOwn(UXP_HOSTS, key);
}

/**
 * Where Creative Cloud keeps UPIA; null on systems without Creative Cloud (Linux).
 * @param {string} platform
 * @param {Record<string, string | undefined>} env
 */
export function upiaPath(platform, env) {
  if (platform === "win32") {
    const common = env.CommonProgramFiles || env.COMMONPROGRAMFILES || "C:\\Program Files\\Common Files";
    return `${common}\\Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe`;
  }
  if (platform === "darwin")
    return "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent";
  return null;
}

/**
 * UPIA's arguments: `/install file` on Windows, `--install file` on macOS.
 * @param {string} platform
 * @param {"install" | "remove" | "list"} op
 * @param {string} value
 */
export function upiaArgs(platform, op, value) {
  return [platform === "win32" ? `/${op}` : `--${op}`, value];
}

/**
 * The plugins UPIA lists (`--list all`): rows of status, name and version. Null when the output has no table Deck
 * recognises (another UPIA version): Deck then trusts its own record instead of reinstalling.
 * @param {string} output
 * @returns {Array<{ name: string, version: string, enabled: boolean }> | null}
 */
export function parseList(output) {
  /** @type {Array<{ name: string, version: string, enabled: boolean }>} */
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*\d*\.?\s*(Enabled|Disabled)\s+(.+?)\s+v?(\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]*)?)\s*$/i.exec(line);
    if (m) rows.push({ enabled: /** @type {string} */ (m[1]).toLowerCase() === "enabled", name: /** @type {string} */ (m[2]).trim(), version: /** @type {string} */ (m[3]) });
  }
  if (rows.length) return rows;
  return /extension name|plugin name|no extensions|no plugins|0 extensions/i.test(output) ? [] : null;
}

/**
 * Whether a UPIA run succeeded: exit 0 and no failure in its words (UPIA reports some failures with exit 0).
 * @param {{ code: number, stdout: string, stderr: string }} r
 */
export function upiaOk(r) {
  const text = `${r.stdout}\n${r.stderr}`;
  if (r.code !== 0) return false;
  if (/success/i.test(text)) return true;
  return !/(fail|error|cannot|could not|denied|invalid)/i.test(text);
}

/**
 * The last meaningful line of a UPIA run, as the reason shown on the tile.
 * @param {{ code: number, stdout: string, stderr: string }} r
 */
export function upiaMessage(r) {
  const lines = `${r.stdout}\n${r.stderr}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines.findLast((l) => /(fail|error|cannot|could not|denied|invalid)/i.test(l)) ?? lines.at(-1) ?? `exit code ${r.code}`).slice(0, 300);
}

/**
 * Every file of a plugin folder, sorted, with paths relative to it (forward slashes). Tests and caches stay out.
 * @param {Fs} fs
 * @param {string} dir
 * @returns {Promise<Array<{ name: string, data: Buffer }>>}
 */
export async function pluginFiles(fs, dir) {
  /** @type {Array<{ name: string, data: Buffer }>} */
  const out = [];
  /** @param {string} at */
  const walk = async (at) => {
    for (const e of await fs.readdir(at, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "tests" || e.name === "__pycache__" || e.name.endsWith(".test.js")) continue;
      const path = join(at, e.name);
      if (e.isDirectory()) await walk(path);
      else if (e.isFile()) out.push({ name: relative(dir, path).split(sep).join("/"), data: await fs.readFile(path) });
    }
  };
  await walk(dir);
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * A hash of the plugin's files: a Deck update that changes the panel installs it again, whatever its manifest version.
 * @param {Array<{ name: string, data: Buffer }>} files
 */
export function pluginHash(files) {
  const h = createHash("sha256");
  for (const f of files) h.update(`${f.name}\0${f.data.length}\0`).update(f.data);
  return h.digest("hex");
}

export class Panels extends EventEmitter {
  /**
   * @param {{
   *   platform: string,
   *   env: Record<string, string | undefined>,
   *   pluginsDir: string,
   *   dataDir: string,
   *   fs: Fs,
   *   run: Run,
   *   log?: (message: string) => void,
   *   upia?: string | null,
   * }} opts `upia` replaces the installer agent's path (tests)
   */
  constructor(opts) {
    super();
    this.opts = opts;
    /** @type {Partial<Record<UxpHost, PanelState>>} */
    this.states = {};
    /** @type {Partial<Record<UxpHost, Promise<PanelState>>>} */
    this.queue = {};
    /** @type {Partial<Record<UxpHost, string>>} the package built for each host, for the manual route */
    this.packages = {};
    /** @type {Promise<void>} the start's repair; a launch waits for it before deciding to install (ADR-0056) */
    this.repairing = Promise.resolve();
  }

  /** @returns {Partial<Record<UxpHost, PanelState>>} */
  state() {
    return { ...this.states };
  }

  /** @param {UxpHost} key @param {PanelState} state */
  set(key, state) {
    this.states = { ...this.states, [key]: state };
    this.emit("change", this.state());
    return state;
  }

  get recordFile() {
    return join(this.opts.dataDir, "panels.json");
  }

  /** @returns {Promise<Partial<Record<UxpHost, Installed>>>} */
  async record() {
    try {
      const v = JSON.parse((await this.opts.fs.readFile(this.recordFile)).toString("utf8"));
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  }

  /** @param {Partial<Record<UxpHost, Installed>>} record */
  async saveRecord(record) {
    await this.opts.fs.mkdir(this.opts.dataDir, { recursive: true });
    const temp = `${this.recordFile}.tmp`;
    await this.opts.fs.writeFile(temp, JSON.stringify(record, null, 2));
    await this.opts.fs.rename(temp, this.recordFile);
  }

  /**
   * Installs, updates or repairs one host's panel; calls for the same host run one after another.
   * @param {UxpHost} key
   * @param {{ force?: boolean }} [o] install even when the record says it is current
   */
  ensure(key, o = {}) {
    const before = this.queue[key] ?? Promise.resolve(/** @type {PanelState} */ ({ status: "installing", version: null, message: null }));
    const next = before.then(() => this.ensureNow(key, o.force === true)).catch((error) => this.set(key, { status: "failed", version: null, message: error instanceof Error ? error.message : String(error) }));
    this.queue[key] = next;
    return next;
  }

  /**
   * The panel a launch waits for (ADR-0056): at once when this run already found it installed (or found that Deck
   * cannot install it without the artist), after the check or install in progress when there is one, otherwise after an
   * install now (also after a failure: a launch tries once more).
   * @param {UxpHost} key
   * @returns {Promise<PanelState>}
   */
  async forLaunch(key) {
    /** @param {PanelState | undefined} s */
    const settled = (s) => s !== undefined && (s.status === "installed" || s.status === "unsupported" || s.status === "manual");
    await this.repairing.catch(() => {});
    let state = this.states[key];
    const queued = this.queue[key];
    if (queued && (!state || state.status === "installing")) state = await queued;
    if (settled(state)) return /** @type {PanelState} */ (state);
    return this.ensure(key);
  }

  /** Updates and repairs every panel Deck installed before (at each start). */
  repairInstalled() {
    this.repairing = this.record().then((record) => Promise.all(Object.keys(record).filter(isUxpHost).map((key) => this.ensure(key)))).then(() => {});
    return this.repairing;
  }

  /**
   * @param {UxpHost} key
   * @param {boolean} force
   * @returns {Promise<PanelState>}
   */
  async ensureNow(key, force) {
    const { fs, run, platform } = this.opts;
    const upia = this.opts.upia !== undefined ? this.opts.upia : upiaPath(platform, this.opts.env);
    if (!upia) return this.set(key, { status: "unsupported", version: null, message: null });
    const dir = join(this.opts.pluginsDir, UXP_HOSTS[key]);
    const files = await pluginFiles(fs, dir);
    const manifestFile = files.find((f) => f.name === "manifest.json");
    if (!manifestFile) throw new Error(`${dir} has no manifest.json`);
    const manifest = /** @type {{ id?: unknown, name?: unknown, version?: unknown }} */ (JSON.parse(manifestFile.data.toString("utf8")));
    const name = typeof manifest.name === "string" ? manifest.name : "Coreline";
    const version = typeof manifest.version === "string" ? manifest.version : "0.0.0";
    const hash = pluginHash(files);
    const ccx = join(this.opts.dataDir, "panels", key, `${String(manifest.id ?? key)}-${version}-${hash.slice(0, 12)}.ccx`);
    const record = await this.record();
    const had = record[key];

    let present = true;
    if (!(await fs.access(upia).then(() => true, () => false))) {
      // No Creative Cloud installer agent: the package is opened by hand, Creative Cloud asks once.
      await this.build(ccx, files);
      this.packages[key] = ccx;
      return this.set(key, { status: had?.hash === hash ? "installed" : "manual", version: had?.version ?? null, message: null });
    }
    if (had?.hash === hash && !force) {
      // Repair: the plugin was removed in Creative Cloud or by hand.
      const listed = parseList((await run(upia, upiaArgs(platform, "list", "all"))).stdout);
      present = listed === null || listed.some((p) => p.name === had.name);
      if (present) return this.set(key, { status: "installed", version: had.version, message: null });
    }
    this.set(key, { status: "installing", version: had?.version ?? null, message: null });
    await this.build(ccx, files);
    this.packages[key] = ccx;
    // The same version with other files is not installed over itself: remove the old one first.
    if (had && present) await run(upia, upiaArgs(platform, "remove", had.name)).catch(() => null);
    const r = await run(upia, upiaArgs(platform, "install", ccx));
    if (!upiaOk(r)) {
      const message = upiaMessage(r);
      this.opts.log?.(`coreline deck: installing the ${key} panel failed: ${message}`);
      return this.set(key, { status: "failed", version: had?.version ?? null, message });
    }
    await this.saveRecord({ ...(await this.record()), [key]: { hash, version, name, at: new Date().toISOString() } });
    return this.set(key, { status: "installed", version, message: null });
  }

  /**
   * @param {string} ccx
   * @param {Array<{ name: string, data: Buffer }>} files
   */
  async build(ccx, files) {
    const { fs } = this.opts;
    const folder = dirname(ccx);
    await fs.mkdir(folder, { recursive: true });
    if (await fs.access(ccx).then(() => true, () => false)) return;
    // This host's older packages are not needed any more.
    for (const e of await fs.readdir(folder, { withFileTypes: true })) if (e.isFile() && e.name.endsWith(".ccx")) await fs.rm(join(folder, e.name), { force: true });
    await fs.writeFile(`${ccx}.tmp`, zip(files));
    await fs.rename(`${ccx}.tmp`, ccx);
  }
}
