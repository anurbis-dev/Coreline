// Starts the existing agent as a child process (ADR-0031). The window does not reimplement sync or launch.

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ApiError } from "./account.js";

/** Agent entry, run by Node (or by Electron with ELECTRON_RUN_AS_NODE). */
export const agentEntry = fileURLToPath(new URL("../../agent/src/main.ts", import.meta.url));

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
    const res = await fetch(`http://127.0.0.1:${port}/status`, { headers: { "x-cuetrack-agent-token": token } });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Localhost call with the agent token. Node's fetch sends no Origin header, which the agent requires.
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
    throw new ApiError(0, "network", e instanceof Error ? e.message : String(e));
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
    const message = typeof data?.error === "string" ? data.error : res.statusText;
    throw new ApiError(res.status, "agent", message);
  }
  return data;
}

/**
 * Spawns the agent and waits until its localhost API answers.
 * @param {{ configPath: string, entry?: string, execPath?: string, timeoutMs?: number }} opts
 */
export async function startAgent(opts) {
  const cfg = JSON.parse(await readFile(opts.configPath, "utf8"));
  const port = cfg.port;
  if (!Number.isInteger(port)) throw new Error(`${opts.configPath} needs an integer port before the agent starts`);
  let stderr = "";
  const child = spawn(opts.execPath ?? process.execPath, ["--no-warnings=ExperimentalWarning", opts.entry ?? agentEntry], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CUETRACK_AGENT_CONFIG: opts.configPath },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-4000);
  });
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const started = Date.now();
  /** @type {string} */
  let token = typeof cfg.localToken === "string" ? cfg.localToken : "";
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) {
      const busy = /EADDRINUSE|address already in use/i.test(stderr);
      throw new ApiError(0, busy ? "agent_busy" : "agent", busy ? `port ${port} is already in use` : stderr.trim() || "the agent stopped before it was ready");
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
  throw new ApiError(0, "agent", stderr.trim() || "the agent did not become ready");
}

/**
 * @param {import("node:child_process").ChildProcess | null | undefined} child
 */
export async function stopAgent(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(undefined);
    }, 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}
