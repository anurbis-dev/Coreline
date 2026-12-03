// `coreline-deck --smoke-updates <result.json>` (ADR-0053): the packaged app reads an update feed from a stub server on
// 127.0.0.1 and must see the newer version, through electron-updater (which proves it is packaged and loads) and
// through the metadata check used where Deck cannot replace itself. Nothing is downloaded or installed.

import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { metadataName, Updates } from "./updater.js";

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
    if (path === "/api/deck/compat") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ minimumVersion: SMOKE_VERSION, channel: "stable", feed: "/api/deck/updates/stable/", downloadPage: "/deck" }));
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
    const session = () => ({ server: stub.url, apiKey: SMOKE_KEY });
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
