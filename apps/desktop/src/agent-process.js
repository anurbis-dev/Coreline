// Starts the existing agent as its own process (ADR-0033). The window does not reimplement sync or launch.
// The agent outlives the window: programs started from it keep their panels after the window closes.

import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError } from "./account.js";

/** Agent entry, run by Node (or by Electron with ELECTRON_RUN_AS_NODE). */
export const agentEntry = fileURLToPath(new URL("../../agent/src/main.ts", import.meta.url));

/**
 * @typedef {{ child: import("node:child_process").ChildProcess | null, port: number, token: string, base: string }} Running
 */

/**
 * @returns {Promise<number>}
 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * @param {number} port
 * @param {string} token
 */
export async function probeAgent(port, token) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, { headers: { "x-cuetrack-agent-token": token }, signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Localhost call with the agent token. Node's fetch sends no Origin header, which the agent requires.
 * A failed connection is `agent_down`: the agent stopped, which is not the same as an unreachable server.
 * @param {string} base
 * @param {string} token
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
export async function agentCall(base, token, method, path, body) {
  /** @type {Response} */
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers: {
        "x-cuetrack-agent-token": token,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (e) {
    throw new ApiError(0, "agent_down", e instanceof Error ? e.message : String(e));
  }
  const text = await res.text();
  /** @type {any} */
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const message = typeof data?.error === "string" ? data.error : typeof data?.error?.message === "string" ? data.error.message : res.statusText;
    throw new ApiError(res.status, "agent", message);
  }
  return data;
}

/**
 * The agent's output goes to agent.log next to the config: a pipe would break when the window quits.
 * @param {string} configPath
 */
export function agentLogPath(configPath) {
  return join(dirname(configPath), "agent.log");
}

/**
 * Spawns the agent detached from the window and waits until its localhost API answers.
 * @param {{ configPath: string, entry?: string, execPath?: string, timeoutMs?: number }} opts
 * @returns {Promise<Running>}
 */
export async function startAgent(opts) {
  const cfg = JSON.parse(await readFile(opts.configPath, "utf8"));
  const port = cfg.port;
  if (!Number.isInteger(port)) throw new Error(`${opts.configPath} needs an integer port before the agent starts`);
  const logPath = agentLogPath(opts.configPath);
  const log = openSync(logPath, "w", 0o600);
  /** @type {import("node:child_process").ChildProcess} */
  let child;
  try {
    child = spawn(opts.execPath ?? process.execPath, ["--no-warnings=ExperimentalWarning", opts.entry ?? agentEntry], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CUETRACK_AGENT_CONFIG: opts.configPath },
      stdio: ["ignore", log, log],
      detached: true,
      windowsHide: true,
    });
  } finally {
    closeSync(log);
  }
  child.unref();
  const output = async () => (await readFile(logPath, "utf8").catch(() => "")).slice(-4000).trim();
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const started = Date.now();
  /** @type {string} */
  let token = typeof cfg.localToken === "string" ? cfg.localToken : "";
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const text = await output();
      const busy = /EADDRINUSE|address already in use/i.test(text);
      throw new ApiError(0, busy ? "agent_busy" : "agent", busy ? `port ${port} is already in use` : text || "the agent stopped before it was ready");
    }
    if (!token) {
      try {
        const fresh = JSON.parse(await readFile(opts.configPath, "utf8"));
        if (typeof fresh.localToken === "string") token = fresh.localToken;
      } catch {
        // The agent has not written the token yet.
      }
    }
    if (token && (await probeAgent(port, token))) {
      return { child, port, token, base: `http://127.0.0.1:${port}` };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new ApiError(0, "agent", (await output()) || "the agent did not become ready");
}

/**
 * Stops the agent that answers with this token, whether or not this window started it: `POST /shutdown`, then a
 * signal to a child of this window that does not exit. True once nothing answers with the token any more.
 * @param {{ port: number, token: string, child?: import("node:child_process").ChildProcess | null }} agent
 * @param {number} [timeoutMs]
 */
export async function stopAgent(agent, timeoutMs = 5000) {
  const child = agent.child ?? null;
  const exited = () => child !== null && (child.exitCode !== null || child.signalCode !== null);
  if (agent.token && (await probeAgent(agent.port, agent.token))) {
    try {
      await agentCall(`http://127.0.0.1:${agent.port}`, agent.token, "POST", "/shutdown");
    } catch {
      // An older agent has no shutdown route; a child of this window still gets a signal below.
    }
  }
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const answering = Boolean(agent.token) && (await probeAgent(agent.port, agent.token));
    if (!answering && (child === null || exited())) return true;
    if (Date.now() > until - timeoutMs / 2 && child && !exited()) child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 100));
  }
  if (child && !exited()) child.kill("SIGKILL");
  return !(agent.token && (await probeAgent(agent.port, agent.token)));
}
