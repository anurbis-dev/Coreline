// Starts the existing agent as its own process (ADR-0033). The window does not reimplement sync or launch.
// The agent outlives the window: programs started from it keep their panels after the window closes.

import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { connect as netConnect, createServer } from "node:net";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError } from "./account.js";

/** Agent entry, run by Node (or by Electron with ELECTRON_RUN_AS_NODE). */
export const agentEntry = fileURLToPath(new URL("../../agent/src/main.ts", import.meta.url));

/** Version of the agent shipped with this window. A running agent of another version is restarted. */
export const agentVersion = /** @type {string} */ (JSON.parse(readFileSync(new URL("../../agent/package.json", import.meta.url), "utf8")).version);

/**
 * @typedef {{ child: import("node:child_process").ChildProcess | null, port: number, token: string, base: string }} Running
 * @typedef {{ state: "answering", status: { version?: unknown, owner?: unknown } | null } | { state: "closed" | "other" | "unresponsive" }} AgentState
 */

/**
 * The token under both header names. An agent started before the rename (ADR-0035) knows only the old one and keeps
 * running detached, so without it the window could neither see nor stop that agent.
 * @param {string} token
 * @returns {Record<string, string>}
 */
export function tokenHeaders(token) {
  return { "x-coreline-agent-token": token, "x-cuetrack-agent-token": token };
}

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

/** @typedef {(options: { port: number, host: string }) => import("node:events").EventEmitter & { destroy(): void }} Connect */

/**
 * Whether something completes a TCP handshake on the loopback port. A refusal or no handshake within the time is
 * false. Windows reports a refusal on loopback only after about 2 s of retries, so the wait is longer than that.
 * The kernel completes the handshake for a blocked process too (SIGSTOP, a busy event loop), so such an agent
 * still counts as listening.
 * @param {number} port
 * @param {number} [timeoutMs]
 * @param {Connect} [connect]
 * @returns {Promise<boolean>}
 */
export function listening(port, timeoutMs = 3000, connect = netConnect) {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    /** @param {boolean} value */
    const done = (value) => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * What listens on the port: `answering` with this token (and its status), `closed` (nothing completes a connection),
 * `other` (a listener that refuses this token), or `unresponsive` (a connection opens but no HTTP answer comes in
 * time, such as a blocked agent). Only `closed` and `other` mean that no agent with this token runs there.
 * @param {number} port
 * @param {string} token
 * @param {number} [timeoutMs] for the HTTP answer once connected
 * @param {Connect} [connect] the TCP connect, replaced in tests
 * @returns {Promise<AgentState>}
 */
export async function agentState(port, token, timeoutMs = 2000, connect = netConnect) {
  if (!(await listening(port, 3000, connect))) return { state: "closed" };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, { headers: tokenHeaders(token), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel();
      return { state: "other" };
    }
    const status = await res.json().catch(() => null);
    return { state: "answering", status };
  } catch (e) {
    const code = /** @type {{ cause?: { code?: string } }} */ (e)?.cause?.code;
    return { state: code === "ECONNREFUSED" ? "closed" : "unresponsive" };
  }
}

/**
 * @param {number} port
 * @param {string} token
 */
export async function probeAgent(port, token) {
  return (await agentState(port, token)).state === "answering";
}

/** @param {AgentState} state */
const gone = (state) => state.state === "closed" || state.state === "other";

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
        ...tokenHeaders(token),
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
    // The server's own refusal, passed on by the agent: { error: { code, message } }.
    if (data?.error && typeof data.error === "object") {
      throw new ApiError(res.status, "server", typeof data.error.message === "string" ? data.error.message : res.statusText);
    }
    const message = typeof data?.error === "string" ? data.error : res.statusText;
    // The server cannot be reached and nothing usable is saved on this computer.
    if (res.status === 503) throw new ApiError(503, "agent_offline", message);
    throw new ApiError(res.status, "agent_refused", message);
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
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CORELINE_AGENT_CONFIG: opts.configPath },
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
 * signal to a child of this window that does not exit. True only once the port refuses connections or answers
 * with another token: an agent that does not answer in time may be blocked, not stopped, so that is false.
 * @param {{ port: number, token: string, child?: import("node:child_process").ChildProcess | null, connect?: Connect }} agent
 * @param {number} [timeoutMs]
 */
export async function stopAgent(agent, timeoutMs = 5000) {
  const child = agent.child ?? null;
  const exited = () => child !== null && (child.exitCode !== null || child.signalCode !== null);
  /** @param {number} [ms] */
  const state = (ms) => agentState(agent.port, agent.token, ms, agent.connect);
  const first = await state();
  // Nothing there and no child of this window left: done, without a second check (about 2 s each on Windows).
  if (gone(first) && (child === null || exited())) return true;
  if (first.state === "answering") {
    try {
      await agentCall(`http://127.0.0.1:${agent.port}`, agent.token, "POST", "/shutdown");
    } catch {
      // An older agent has no shutdown route; a child of this window still gets a signal below.
    }
  }
  const until = Date.now() + timeoutMs;
  let signalled = false;
  while (Date.now() < until) {
    if (gone(await state(1000)) && (child === null || exited())) return true;
    if (!signalled && Date.now() > until - timeoutMs / 2 && child && !exited()) {
      child.kill("SIGTERM");
      signalled = true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (child && !exited()) {
    child.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 500));
  }
  return gone(await state(1000));
}
