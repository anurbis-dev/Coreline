// Smoke check of a built Deck (ADR-0049), run by CI on every OS: `coreline-deck --smoke <result.json>` (or
// CORELINE_DECK_SMOKE=<result.json>). Deck starts with a throwaway config folder and a dummy key, so nothing of the
// person's setup is touched and no server is needed. The result names the first failing step; the exit code is 0
// only when every step passed. It also records idle memory with the window open and after the window was closed.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentCall } from "./agent-process.js";
import { readConfig } from "./account.js";

/** What launched programs load, one file per host (ADR-0052); the smoke check finds each in Deck's plugins folder. */
export const PLUGIN_FILES = [
  "blender/deck_startup.py",
  "blender/coreline/__init__.py",
  "blender/coreline/coreline_common/client.py",
  "maya/coreline/userSetup.py",
  "houdini/packages/coreline.json",
  "substance_painter/painter_plugins/startup/coreline.py",
  "substance_painter/coreline.py",
  "substance_designer/coreline.py",
  "common/coreline_common/client.py",
];

/** The dummy key the smoke config carries in agent.json, to be moved into the key store on start. */
export const SMOKE_KEY = "ctk_smoke_dummy_key";

/**
 * A server address nothing answers on: port 9 (discard) is closed on loopback, so Deck and the agent run offline.
 * @returns {Record<string, unknown>}
 */
export function smokeConfig() {
  return {
    server: "http://127.0.0.1:9",
    apiKey: SMOKE_KEY,
    apiKeyId: 1,
    user: { id: 1, login: "smoke", name: "Smoke" },
    // Port 0: the agent takes a free port and reports it, so a smoke run never meets a real agent.
    port: 0,
    views: [],
  };
}

/**
 * Memory of one process in MB: PSS and RSS on Linux (/proc), the working set and private bytes elsewhere.
 * @param {number} pid
 * @returns {{ pssMB?: number, rssMB?: number, privateMB?: number }}
 */
export function processMemory(pid) {
  const mb = (/** @type {number} */ kb) => Math.round((kb / 1024) * 10) / 10;
  try {
    if (process.platform === "linux") {
      const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      const field = (/** @type {string} */ name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? NaN);
      return { pssMB: mb(field("Pss")), rssMB: mb(field("Rss")) };
    }
    if (process.platform === "win32") {
      const out = spawnSync("powershell.exe", ["-NoProfile", "-Command", `$p = Get-Process -Id ${pid}; "$($p.WorkingSet64) $($p.PrivateMemorySize64)"`], { encoding: "utf8", windowsHide: true });
      const [ws, priv] = out.stdout.trim().split(/\s+/).map(Number);
      return { rssMB: mb((ws ?? NaN) / 1024), privateMB: mb((priv ?? NaN) / 1024) };
    }
    const out = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
    return { rssMB: mb(Number(out.stdout.trim())) };
  } catch {
    return {};
  }
}

/**
 * @param {Array<{ pid: number, type: string, memory: { workingSetSize: number, privateBytes?: number } }>} metrics Electron's app.getAppMetrics()
 * @param {number | undefined} agentPid
 */
export function memoryReport(metrics, agentPid) {
  const deck = metrics.map((m) => ({ type: m.type, pid: m.pid, ...processMemory(m.pid) }));
  /** @param {Array<{ pssMB?: number, rssMB?: number, privateMB?: number }>} list @param {"pssMB" | "rssMB" | "privateMB"} key */
  const sum = (list, key) => {
    /** @type {number[]} */
    const values = [];
    for (const p of list) {
      const v = p[key];
      if (typeof v === "number" && Number.isFinite(v)) values.push(v);
    }
    return values.length ? Math.round(values.reduce((a, b) => a + b, 0) * 10) / 10 : undefined;
  };
  const agent = agentPid ? processMemory(agentPid) : {};
  return {
    deck: { processes: deck, pssMB: sum(deck, "pssMB"), rssMB: sum(deck, "rssMB"), privateMB: sum(deck, "privateMB") },
    agent,
  };
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} what
 * @returns {Promise<T>}
 */
function within(promise, ms, what) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms))]);
}

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs the checks and writes the result. Resolves with the exit code.
 * @param {{
 *   out: string,
 *   configPath: string,
 *   launcher: import("./launcher.js").Launcher,
 *   keys: import("./key-store.js").KeyStore,
 *   tray: () => import("electron").Tray | null,
 *   openWindow: () => import("electron").BrowserWindow,
 *   closeWindow: () => void,
 *   metrics: () => Array<{ pid: number, type: string, memory: { workingSetSize: number, privateBytes?: number } }>,
 *   versions: Record<string, string | undefined>,
 *   idleMs?: number,
 * }} ctx
 */
export async function runSmoke(ctx) {
  /** @type {Array<{ step: string, ok: boolean, ms: number, detail?: unknown }>} */
  const steps = [];
  /** @type {Record<string, unknown>} */
  const result = { ok: false, failed: null, platform: `${process.platform}-${process.arch}`, versions: ctx.versions, steps };
  const idleMs = ctx.idleMs ?? 5000;
  /**
   * @param {string} step
   * @param {() => Promise<unknown>} run
   */
  const check = async (step, run) => {
    const started = Date.now();
    try {
      const detail = await run();
      steps.push({ step, ok: true, ms: Date.now() - started, ...(detail === undefined ? {} : { detail }) });
    } catch (error) {
      steps.push({ step, ok: false, ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) });
      throw Object.assign(new Error(step), { step });
    }
  };
  /** @type {import("./agent-process.js").Running | null} */
  let agent = null;
  try {
    await check("key", async () => {
      const cfg = await readConfig(ctx.configPath);
      if (cfg && "apiKey" in cfg) throw new Error("agent.json still holds the API key");
      if ((await ctx.keys.load()) !== SMOKE_KEY) throw new Error("the key store does not return the migrated key");
      return await ctx.keys.check();
    });
    await check("tray", async () => {
      const tray = ctx.tray();
      if (!tray || tray.isDestroyed()) throw new Error("no tray icon");
    });
    await check("window", async () => {
      const win = ctx.openWindow();
      const contents = win.webContents;
      for (let i = 0; i < 300; i++) {
        if (!contents.isLoading()) {
          const ready = await contents.executeJavaScript("document.body.dataset.ready === '1' && document.querySelector('#app').children.length > 0").catch(() => false);
          if (ready) return { url: contents.getURL() };
        }
        await sleep(100);
      }
      throw new Error("the page did not render");
    });
    await check("agent", async () => {
      agent = await within(ctx.launcher.serial(() => ctx.launcher.ensureAgent()), 60_000, "the agent start");
      return { port: agent.port, version: agent.version, pid: agent.pid };
    });
    await check("status", async () => {
      const running = /** @type {import("./agent-process.js").Running} */ (/** @type {unknown} */ (agent));
      const status = /** @type {{ connected?: unknown, version?: unknown }} */ (await agentCall(running.base, running.token, "GET", "/status"));
      if (status.connected !== false) throw new Error(`expected an offline agent, got ${JSON.stringify(status)}`);
      const programs = /** @type {{ programs?: unknown }} */ (await agentCall(running.base, running.token, "GET", "/programs"));
      if (!Array.isArray(programs.programs)) throw new Error("GET /programs did not list programs");
      return status;
    });
    await check("plugins", async () => {
      // The Coreline plugins ship with Deck and the agent child knows where (ADR-0052): one file per host loader.
      const running = /** @type {import("./agent-process.js").Running} */ (/** @type {unknown} */ (agent));
      const status = /** @type {{ pluginsDir?: unknown }} */ (await agentCall(running.base, running.token, "GET", "/status"));
      if (typeof status.pluginsDir !== "string") throw new Error("the agent has no plugins folder");
      const dir = status.pluginsDir;
      const missing = PLUGIN_FILES.filter((f) => !existsSync(join(dir, ...f.split("/"))));
      if (missing.length) throw new Error(`missing in ${dir}: ${missing.join(", ")}`);
      return { pluginsDir: dir };
    });
    const running = /** @type {import("./agent-process.js").Running} */ (/** @type {unknown} */ (agent));
    await check("memory", async () => {
      await sleep(idleMs);
      const open = memoryReport(ctx.metrics(), running.pid);
      ctx.closeWindow();
      await sleep(idleMs);
      const closed = memoryReport(ctx.metrics(), running.pid);
      result.memory = { windowOpen: open, windowClosed: closed };
      if (closed.deck.processes.some((p) => p.type === "Tab")) throw new Error("a renderer still runs after the window was closed");
    });
    await check("quit", async () => {
      const stopped = await ctx.launcher.agent.stop();
      if (!stopped) throw new Error("no agent was running");
      if (!stopped.graceful) throw new Error("the agent did not exit after its stdin closed and was killed");
      if (stopped.code !== 0) throw new Error(`the agent exited with ${stopped.code}`);
      return stopped;
    });
    result.ok = true;
  } catch (error) {
    result.failed = /** @type {{ step?: string }} */ (error).step ?? "internal";
    if (!(/** @type {{ step?: string }} */ (error).step)) steps.push({ step: "internal", ok: false, ms: 0, detail: String(error) });
    await ctx.launcher.agent.stop().catch(() => null);
  }
  writeFileSync(ctx.out, JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}
