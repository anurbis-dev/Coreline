// Update smoke checks of the packaged app, run in CI on every OS.
//
// `coreline-deck --smoke-updates <result.json>` (ADR-0053): the app reads an update feed from a stub server on
// 127.0.0.1 and must see the newer version, through its updater (which proves it is packaged and loads) and through the
// metadata check used where Deck cannot replace itself. Nothing is downloaded or installed.
//
// `coreline-deck --smoke-apply-update <dir>` (ADR-0056): the full mandatory update of an installed Deck. A stub
// server serves the files of a newer build from `<dir>/feed` and requires that version; the app runs the same start
// check as a real start, downloads and verifies the update, installs it and restarts. The restarted app (the new
// version) finds the marker file left in its data folder and writes `<dir>/result.json` with its own version.

import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { metadataName, metadataVersion, Updates } from "./updater.js";

export const SMOKE_KEY = "smoke-api-key";
export const SMOKE_VERSION = "99.0.0";

/**
 * A stub Coreline server: the public compat answer and one metadata file behind the API key.
 * @param {{ platform: string, arch: string }} o
 * @returns {Promise<{ url: string, requests: string[], close: () => Promise<void> }>}
 */
export async function stubFeed(o) {
  /** @type {string[]} */
  const requests = [];
  const name = metadataName(o.platform, o.arch);
  const file = `coreline-deck-${SMOKE_VERSION}-${o.platform === "win32" ? "win" : o.platform === "darwin" ? "mac" : "linux"}-${o.arch}.${o.platform === "win32" ? "exe" : o.platform === "darwin" ? "zip" : "AppImage"}`;
  const yml = `version: ${SMOKE_VERSION}\nfiles:\n  - url: ${file}\n    sha512: c21va2U=\n    size: 5\npath: ${file}\nsha512: c21va2U=\nreleaseDate: '2026-12-03T00:00:00.000Z'\n`;
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://stub").pathname;
    requests.push(`${req.method} ${path}${req.headers.authorization ? " (key)" : ""}`);
    if (path === "/api/deck/compat" || path === "/api/deck/channel") {
      if (path === "/api/deck/channel" && req.headers.authorization !== `Bearer ${SMOKE_KEY}`) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ minimumVersion: "0.0.1", requiredVersion: SMOKE_VERSION, channel: "stable", feed: "/api/deck/updates/stable/", downloadPage: "/deck" }));
      return;
    }
    if (path === `/api/deck/updates/stable/${name}`) {
      if (req.headers.authorization !== `Bearer ${SMOKE_KEY}`) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end(yml);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise((resolve) => server.close(() => resolve()))};
}

/**
 * @param {{
 *   out: string,
 *   current: string,
 *   platform: string,
 *   arch: string,
 *   mode: { mode: string, reason: string },
 *   updater: () => import("./updater.js").UpdaterLike,
 *   versions: Record<string, string | undefined>,
 * }} o
 * @returns {Promise<number>} the exit code
 */
export async function runUpdateSmoke(o) {
  const stub = await stubFeed(o);
  /** @type {Record<string, unknown>} */
  const result = { ok: false, installMode: o.mode, versions: o.versions, steps: {} };
  const steps = /** @type {Record<string, unknown>} */ (result.steps);
  try {
    const session = () => ({ server: stub.url, apiKey: SMOKE_KEY, device: { id: "smoke-device-1", name: "Smoke" } });
    const notify = await new Updates({ current: o.current, mode: "notify", platform: o.platform, arch: o.arch, session }).check();
    steps.notify = notify;
    if (notify.status !== "available" || notify.version !== SMOKE_VERSION || !notify.required) throw new Error(`the metadata check did not see ${SMOKE_VERSION}: ${JSON.stringify(notify)}`);
    const auto = new Updates({
      current: o.current,
      mode: "auto",
      platform: o.platform,
      arch: o.arch,
      session,
      autoDownload: false,
      updater: () => {
        const u = o.updater();
        // An AppImage started without its runtime has no APPIMAGE; the check itself does not need it.
        u.forceDevUpdateConfig = true;
        return u;
      },
      log: (m) => console.warn(m),
    });
    const seen = await auto.check();
    steps.updater = seen;
    if (seen.status !== "available" || seen.version !== SMOKE_VERSION) throw new Error(`electron-updater did not see ${SMOKE_VERSION}: ${JSON.stringify(seen)}`);
    steps.requests = stub.requests;
    if (!stub.requests.some((r) => r.endsWith("(key)"))) throw new Error("the API key was not sent to the feed");
    result.ok = true;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    steps.requests = stub.requests;
  } finally {
    await stub.close();
  }
  await writeFile(o.out, JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

/** The marker an apply smoke leaves in Deck's data folder for the restarted (new) version. */
export const APPLY_MARKER = "update-smoke.json";

/**
 * A stub Coreline server for the apply smoke: the files in `dir` as the stable channel's feed (single byte ranges
 * answered, as the server does), and that release required.
 * @param {string} dir
 * @param {{ platform: string, arch: string }} o
 */
export async function fileFeed(dir, o) {
  const yml = await readFile(join(dir, metadataName(o.platform, o.arch)), "utf8");
  const version = metadataVersion(yml);
  if (!version) throw new Error(`${metadataName(o.platform, o.arch)} in ${dir} has no version`);
  const names = new Set(await readdir(dir));
  /** @type {string[]} */
  const requests = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://stub").pathname;
    requests.push(`${req.method} ${path}${req.headers.range ? ` ${req.headers.range}` : ""}`);
    if (path === "/api/deck/compat" || path === "/api/deck/channel") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ minimumVersion: version, requiredVersion: version, channel: "stable", feed: "/api/deck/updates/stable/", downloadPage: "/deck" }));
      return;
    }
    const m = /^\/api\/deck\/updates\/stable\/([^/]+)$/.exec(path);
    const name = m ? decodeURIComponent(/** @type {string} */ (m[1])) : "";
    if (!names.has(name)) {
      res.writeHead(404).end();
      return;
    }
    const file = join(dir, name);
    void stat(file).then((info) => {
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
        res.writeHead(206, { "content-range": `bytes ${start}-${end}/${info.size}`, "content-length": end - start + 1, "accept-ranges": "bytes" });
        createReadStream(file, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, { "content-length": info.size, "accept-ranges": "bytes" });
      createReadStream(file).pipe(res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());
  return { url: `http://127.0.0.1:${address.port}`, version, requests, close: () => new Promise((resolve) => server.close(() => resolve(undefined))) };
}

/**
 * The old version's half of the apply smoke: the start check against the stub must download and verify the required
 * update and resolve to "install"; then the marker is written and the update installed with a restart.
 * @param {{
 *   dir: string,
 *   current: string,
 *   platform: string,
 *   arch: string,
 *   mode: { mode: import("./updater.js").UpdateMode, reason: string },
 *   userData: string,
 *   updater: () => import("./updater.js").UpdaterLike,
 *   log?: (message: string) => void,
 * }} o
 * @returns {Promise<number>} the exit code when nothing was installed; on success the updater quits the app
 */
export async function runApplySmoke(o) {
  const out = join(o.dir, "result.json");
  /** @type {Record<string, unknown>} */
  const result = { ok: false, phase: "old", from: o.current, installMode: o.mode, execPath: process.execPath };
  let feed = null;
  try {
    feed = await fileFeed(join(o.dir, "feed"), o);
    result.to = feed.version;
    if (o.mode.mode !== "auto") throw new Error(`this install cannot update itself: ${o.mode.reason}`);
    const url = feed.url;
    const updates = new Updates({
      current: o.current,
      mode: o.mode.mode,
      reason: o.mode.reason,
      platform: o.platform,
      arch: o.arch,
      session: () => ({ server: url, apiKey: SMOKE_KEY, device: { id: "smoke-device-1", name: "Smoke" } }),
      updater: o.updater,
      ...(o.log ? { log: o.log } : {}),
    });
    const decision = await updates.startup(10 * 60_000);
    result.decision = decision;
    result.state = updates.state();
    result.requests = feed.requests;
    if (decision !== "install") throw new Error(`the start check answered "${decision}": ${JSON.stringify(updates.state())}`);
    result.phase = "installing";
    await writeFile(out, JSON.stringify(result, null, 2));
    await writeFile(join(o.userData, APPLY_MARKER), JSON.stringify({ out, from: o.current, to: feed.version }));
    await feed.close();
    feed = null;
    if (!updates.install(true)) throw new Error("the update was not ready to install");
    return -1;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    await writeFile(out, JSON.stringify(result, null, 2));
    await feed?.close();
    return 1;
  }
}

/**
 * The new version's half: when the marker is there, writes the result with this version and removes the marker.
 * Returns null when there is no marker (a normal start).
 * @param {{ userData: string, version: string, execPath: string, argv: string[] }} o
 * @returns {Promise<number | null>}
 */
export async function finishApplySmoke(o) {
  const marker = join(o.userData, APPLY_MARKER);
  let data;
  try {
    data = /** @type {{ out?: unknown, from?: unknown, to?: unknown }} */ (JSON.parse(await readFile(marker, "utf8")));
  } catch {
    return null;
  }
  await rm(marker, { force: true });
  if (typeof data?.out !== "string") return null;
  const ok = data.to === o.version;
  await writeFile(data.out, JSON.stringify({ ok, phase: "restarted", from: data.from, to: data.to, version: o.version, execPath: o.execPath, argv: o.argv }, null, 2));
  return ok ? 0 : 1;
}
