// The agent as Deck's child (ADR-0047, ADR-0049; contract in apps/agent/README.md, "Child mode"). Deck starts it with
// `--child` on Electron's own Node (ELECTRON_RUN_AS_NODE), hands the API key over as one JSON line on its stdin and
// keeps that pipe open; the agent stops when the pipe closes, so it never outlives Deck. Its stdout carries JSON
// events (`ready`, `unauthorized`, `error`, `request`), its stderr goes to agent.log next to the config. A `request` is
// something only Deck can do for the agent (ADR-0056: install a Photoshop or Premiere panel before a launch); Deck
// answers it with a `reply` line on the same stdin, for the kinds it named in the handshake's `answers`.
// The helpers that find an agent by its local token remain for one job: asking an old detached agent (ADR-0033) to
// shut down so Deck's own child can take the port.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createWriteStream, renameSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect as netConnect, createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError } from "./account.js";

/** The agent's TypeScript entry, run in development (Electron's Node strips the types). */
export const devAgentEntry = fileURLToPath(new URL("../../agent/src/main.ts", import.meta.url));

/** agent.log is moved to agent.log.1 when it grows past this at an agent start. */
export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

/**
 * @typedef {{ child: import("node:child_process").ChildProcess | null, port: number, token: string, base: string, version?: string, owner?: string, pid?: number }} Running
 * @typedef {{ state: "answering", status: { version?: unknown, owner?: unknown, connected?: unknown } | null } | { state: "closed" | "other" | "unresponsive" }} AgentState
 * @typedef {{ event: string, [key: string]: unknown }} AgentEvent
 */

/**
 * The token under both header names. An agent started before the rename (ADR-0035) knows only the old one and may
 * still run detached; without it Deck could neither see nor stop that agent.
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
 * time, such as a blocked agent).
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
 * @param {AbortSignal} [signal]
 */
export async function agentCall(base, token, method, path, body, signal) {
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
      ...(signal ? { signal } : {}),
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
 * The agent's stderr goes to agent.log next to the config.
 * @param {string} configPath
 */
export function agentLogPath(configPath) {
  return join(dirname(configPath), "agent.log");
}

/**
 * Stops a detached agent that answers with this token (one started by the ADR-0033 window, or by hand): `POST
 * /shutdown`, then waits until the port refuses connections or answers with another token. False when it is still
 * there: a blocked agent is not taken for a stopped one.
 * @param {{ port: number, token: string, connect?: Connect }} agent
 * @param {number} [timeoutMs]
 */
export async function shutdownDetached(agent, timeoutMs = 5000) {
  /** @param {number} [ms] */
  const state = (ms) => agentState(agent.port, agent.token, ms, agent.connect);
  const first = await state();
  if (gone(first)) return true;
  if (first.state === "answering") {
    try {
      await agentCall(`http://127.0.0.1:${agent.port}`, agent.token, "POST", "/shutdown");
    } catch {
      // A very old agent has no shutdown route; nothing else can stop a process Deck did not start.
    }
  }
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (gone(await state(1000))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return gone(await state(1000));
}

/**
 * Splits a byte stream into lines. Returns the complete lines of each chunk and keeps the rest for the next one.
 * A partial line longer than `maxBytes` is dropped, so a runaway child cannot grow Deck's memory.
 * @param {number} [maxBytes]
 */
export function lineSplitter(maxBytes = 64 * 1024) {
  let rest = "";
  /** @param {string | Buffer} chunk */
  return (chunk) => {
    rest += String(chunk);
    const lines = rest.split("\n");
    rest = /** @type {string} */ (lines.pop());
    if (rest.length > maxBytes) rest = "";
    return lines.map((l) => l.replace(/\r$/, "")).filter((l) => l.length > 0);
  };
}

/**
 * One stdout line of the agent as an event, or null for anything else (unknown text is ignored, per the contract).
 * @param {string} line
 * @returns {AgentEvent | null}
 */
export function parseAgentEvent(line) {
  try {
    const value = JSON.parse(line);
    if (value && typeof value === "object" && !Array.isArray(value) && typeof value.event === "string") return value;
  } catch {
    // Not an event.
  }
  return null;
}

/** First restart delay after a crash. It doubles per crash in a row, up to RESTART_MAX_MS. */
export const RESTART_BASE_MS = 1000;
export const RESTART_MAX_MS = 30_000;
/** An agent that ran this long before it stopped counts as healthy: the next crash starts the delays over. */
export const RESTART_HEALTHY_MS = 60_000;

/**
 * What Deck does when its agent exits: nothing when Deck stopped it, "signed out" when the server refused the key
 * (restarting with the same key cannot help), otherwise a restart after a delay that grows with crashes in a row.
 * @param {{ wanted: boolean, unauthorized: boolean, uptimeMs: number, crashes: number }} exit
 * @returns {{ action: "none" } | { action: "signedOut" } | { action: "restart", delayMs: number, crashes: number }}
 */
export function afterExit(exit) {
  if (!exit.wanted) return { action: "none" };
  if (exit.unauthorized) return { action: "signedOut" };
  const crashes = exit.uptimeMs >= RESTART_HEALTHY_MS ? 1 : exit.crashes + 1;
  return { action: "restart", delayMs: Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** (crashes - 1)), crashes };
}

/**
 * The agent as a supervised child. `start(apiKey)` spawns it and resolves once it reports `ready`; an exit that Deck
 * did not ask for restarts it with a growing delay (`afterExit`). Events: `ready` (Running), `exit` ({ code, signal }),
 * `unauthorized` (the server refused the key; not restarted), `restartFailed` (Error).
 */
export class AgentProcess extends EventEmitter {
  /**
   * @param {{ configPath: string, entry?: string, execPath?: string, execArgv?: string[], logPath?: string, readyTimeoutMs?: number, stopTimeoutMs?: number, env?: NodeJS.ProcessEnv }} opts
   *   `execPath`: Electron's binary (it runs as Node with ELECTRON_RUN_AS_NODE), or Node in tests.
   */
  constructor(opts) {
    super();
    this.opts = opts;
    /** @type {Running | null} */
    this.running = null;
    /** @type {import("node:child_process").ChildProcess | null} */
    this.child = null;
    /** True while Deck wants an agent: an exit then restarts it. */
    this.wanted = false;
    /** @type {string | null} */
    this.apiKey = null;
    /** @type {Promise<Running> | null} */
    this.starting = null;
    this.crashes = 0;
    /** @type {NodeJS.Timeout | null} */
    this.restartTimer = null;
    /** Set when the last agent reported `unauthorized`. */
    this.unauthorized = false;
    /** @type {Map<string, (request: AgentEvent) => Promise<unknown>>} request kinds Deck answers (ADR-0056) */
    this.handlers = new Map();
  }

  /**
   * Answers the agent's requests of one kind (ADR-0056). Set before the agent starts: the kinds go into the handshake,
   * and the agent asks only for those. The handler's result goes back as `{ reply, ok: true, result }`, its error as
   * `{ reply, ok: false, error: { code, message } }`.
   * @param {string} kind
   * @param {(request: AgentEvent) => Promise<unknown>} handler
   */
  answer(kind, handler) {
    this.handlers.set(kind, handler);
  }

  /**
   * @param {import("node:child_process").ChildProcess} child
   * @param {AgentEvent} event
   */
  reply(child, event) {
    const id = event.id;
    if (typeof id !== "number") return;
    const handler = this.handlers.get(String(event.kind));
    /** @param {Record<string, unknown>} body */
    const send = (body) => {
      if (child.exitCode === null && child.signalCode === null && child.stdin?.writable) child.stdin.write(`${JSON.stringify({ reply: id, ...body })}\n`);
    };
    if (!handler) return send({ ok: false, error: { code: "unsupported", message: `Coreline Deck does not answer "${String(event.kind)}"` } });
    handler(event).then(
      (result) => send({ ok: true, result: result ?? null }),
      (error) => send({ ok: false, error: { code: "failed", message: error instanceof Error ? error.message : String(error) } }),
    );
  }

  /**
   * Starts the agent with this key, or returns the one already running or starting with it.
   * @param {string} apiKey
   * @returns {Promise<Running>}
   */
  start(apiKey) {
    if (this.apiKey !== apiKey) {
      if (this.child) return Promise.reject(new Error("stop the agent before starting it with another key"));
      this.crashes = 0;
    }
    this.apiKey = apiKey;
    this.wanted = true;
    this.unauthorized = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.running) return Promise.resolve(this.running);
    if (!this.starting) {
      this.starting = this.spawnOnce(apiKey).finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  /**
   * @param {string} apiKey
   * @returns {Promise<Running>}
   */
  spawnOnce(apiKey) {
    const { configPath } = this.opts;
    const logPath = this.opts.logPath ?? agentLogPath(configPath);
    try {
      if (statSync(logPath).size > LOG_ROTATE_BYTES) renameSync(logPath, `${logPath}.1`);
    } catch {
      // No log yet.
    }
    const log = createWriteStream(logPath, { flags: "a", mode: 0o600 });
    log.on("error", () => {});
    log.write(`--- ${new Date().toISOString()} agent start\n`);
    const entry = this.opts.entry ?? devAgentEntry;
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...(this.opts.env ?? process.env), ELECTRON_RUN_AS_NODE: "1", CORELINE_AGENT_CONFIG: configPath };
    // The agent finds its own port and token in the config; values meant for plugins must not point it elsewhere.
    delete env.CORELINE_AGENT_TOKEN;
    delete env.CORELINE_AGENT_URL;
    const child = spawn(this.opts.execPath ?? process.execPath, [...(this.opts.execArgv ?? ["--no-warnings=ExperimentalWarning"]), entry, "--child"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    const started = Date.now();
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (d) => log.write(d));
    const answers = [...this.handlers.keys()];
    child.stdin?.write(`${JSON.stringify(answers.length ? { apiKey, answers } : { apiKey })}\n`);
    /** @type {{ code: string, message: string } | null} */
    let failure = null;
    const split = lineSplitter();
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new ApiError(0, "agent", "the agent did not become ready"));
      }, this.opts.readyTimeoutMs ?? 30_000);
      child.stdout?.on("data", (chunk) => {
        for (const line of split(chunk)) {
          const event = parseAgentEvent(line);
          if (!event) continue;
          if (event.event === "error") failure = { code: String(event.code ?? "agent"), message: String(event.message ?? "") };
          if (event.event === "unauthorized") this.unauthorized = true;
          if (event.event === "request") this.reply(child, event);
          if (event.event === "ready" && !settled) {
            void this.onReady(child, event).then(
              (running) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(running);
              },
              (error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                child.kill();
                reject(error);
              },
            );
          }
        }
      });
      child.once("error", (error) => {
        // Spawning failed (no such binary): no exit event follows.
        if (this.child === child) this.child = null;
        log.end();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new ApiError(0, "agent", error.message));
      });
      child.once("exit", (code, signal) => {
        log.end(`--- agent exited (${signal ?? code})\n`);
        if (this.child === child) this.child = null;
        const wasRunning = this.running?.child === child;
        if (wasRunning) this.running = null;
        this.emit("exit", { code, signal });
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.unauthorized) {
            this.wanted = false;
            this.emit("unauthorized");
            reject(new ApiError(401, "unauthorized", "the server refused the API key"));
            return;
          }
          const busy = failure?.code === "EADDRINUSE";
          reject(
            new ApiError(
              0,
              busy ? "agent_busy" : "agent",
              busy ? "the agent's port is already in use" : failure?.message || `the agent stopped before it was ready (${signal ?? code})`,
            ),
          );
          return;
        }
        if (wasRunning) this.onExit(Date.now() - started);
      });
    });
  }

  /**
   * @param {import("node:child_process").ChildProcess} child
   * @param {AgentEvent} event
   * @returns {Promise<Running>}
   */
  async onReady(child, event) {
    // The agent writes the local token to the config before it reports ready.
    const cfg = JSON.parse(await readFile(this.opts.configPath, "utf8"));
    const token = typeof cfg.localToken === "string" ? cfg.localToken : "";
    const port = Number(event.port);
    if (!token || !Number.isInteger(port)) throw new ApiError(0, "agent", "the agent reported ready without a port or token");
    if (child.exitCode !== null || child.signalCode !== null) throw new ApiError(0, "agent_down", "the agent stopped right after it started");
    /** @type {Running} */
    const running = {
      child,
      port,
      token,
      base: `http://127.0.0.1:${port}`,
      ...(typeof event.version === "string" ? { version: event.version } : {}),
      ...(typeof event.owner === "string" ? { owner: event.owner } : {}),
      ...(typeof event.pid === "number" ? { pid: event.pid } : {}),
    };
    this.running = running;
    this.emit("ready", running);
    return running;
  }

  /** @param {number} uptimeMs */
  onExit(uptimeMs) {
    const next = afterExit({ wanted: this.wanted, unauthorized: this.unauthorized, uptimeMs, crashes: this.crashes });
    if (next.action === "signedOut") {
      this.wanted = false;
      this.emit("unauthorized");
      return;
    }
    if (next.action !== "restart") return;
    this.crashes = next.crashes;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.wanted || !this.apiKey || this.running || this.starting) return;
      this.start(this.apiKey).catch((error) => {
        this.emit("restartFailed", error);
        // A start that fails before ready counts as another crash in a row.
        if (this.wanted && !this.unauthorized) this.onExit(0);
      });
    }, next.delayMs);
  }

  /**
   * Stops the agent: closes its stdin (it shuts down by itself) and kills it only if it has not exited in time.
   * @returns {Promise<{ graceful: boolean, code: number | null } | null>} null when no agent was running
   */
  async stop() {
    this.wanted = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    // A start in progress finishes first, so its child is the one stopped.
    if (this.starting) await this.starting.catch(() => {});
    const child = this.child;
    this.running = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return null;
    /** @type {Promise<number | null>} */
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    child.stdin?.end();
    const timeout = this.opts.stopTimeoutMs ?? 5000;
    /** @type {number | null | undefined} */
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r(undefined), timeout))]);
    if (code !== undefined) return { graceful: true, code };
    child.kill("SIGKILL");
    await exited;
    return { graceful: false, code: null };
  }
}
