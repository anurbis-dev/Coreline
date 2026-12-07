// The agent as Deck's child, without a server: a stand-in agent that follows the child-mode contract (handshake on
// stdin, JSON events on stdout, exit when stdin closes) drives the supervision. The real agent is in launcher.test.js.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "./account.js";
import {
  AgentProcess,
  afterExit,
  agentState,
  freePort,
  lineSplitter,
  listening,
  parseAgentEvent,
  RESTART_HEALTHY_MS,
  RESTART_MAX_MS,
  shutdownDetached,
} from "./agent-process.js";

test("afterExit: no restart when Deck stopped it, signed out on 401, growing delays for crashes in a row", () => {
  assert.deepEqual(afterExit({ wanted: false, unauthorized: false, uptimeMs: 10, crashes: 0 }), { action: "none" });
  assert.deepEqual(afterExit({ wanted: true, unauthorized: true, uptimeMs: 10, crashes: 0 }), { action: "signedOut" });
  const delays = [];
  let crashes = 0;
  for (let i = 0; i < 8; i++) {
    const next = afterExit({ wanted: true, unauthorized: false, uptimeMs: 100, crashes });
    assert.equal(next.action, "restart");
    if (next.action !== "restart") return;
    delays.push(next.delayMs);
    crashes = next.crashes;
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.ok(delays.every((d) => d <= RESTART_MAX_MS));
  // An agent that ran for a while before it crashed starts the delays over.
  const healthy = afterExit({ wanted: true, unauthorized: false, uptimeMs: RESTART_HEALTHY_MS, crashes: 6 });
  assert.deepEqual(healthy, { action: "restart", delayMs: 1000, crashes: 1 });
});

test("lineSplitter keeps partial lines for the next chunk and drops a runaway one", () => {
  const split = lineSplitter(16);
  assert.deepEqual(split('{"event":"re'), []);
  assert.deepEqual(split('ady"}\r\n{"a":1}\n\n'), ['{"event":"ready"}', '{"a":1}']);
  assert.deepEqual(split("x".repeat(40)), []);
  assert.deepEqual(split("tail\n"), ["tail"], "the runaway part was dropped");
  assert.deepEqual(parseAgentEvent('{"event":"ready","port":1}'), { event: "ready", port: 1 });
  assert.equal(parseAgentEvent("coreline agent: listening"), null);
  assert.equal(parseAgentEvent('{"port":1}'), null);
  assert.equal(parseAgentEvent("[1]"), null);
});

test("a refusal that takes 2.5 s, as on Windows loopback, counts as nothing listening", async () => {
  // Windows retries the SYN for about 2 s before ECONNREFUSED; a shorter check would call that "unresponsive".
  const slowRefusal = () => {
    const socket = Object.assign(new EventEmitter(), { destroy() {} });
    setTimeout(() => socket.emit("error", Object.assign(new Error("connect ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" })), 2500);
    return socket;
  };
  const port = await freePort();
  assert.equal(await listening(port, 3000, slowRefusal), false);
  assert.deepEqual(await agentState(port, "token", 500, slowRefusal), { state: "closed" });
  assert.equal(await shutdownDetached({ port, token: "token", connect: slowRefusal }, 1000), true);
  const silent = () => Object.assign(new EventEmitter(), { destroy() {} });
  assert.equal(await listening(port, 200, silent), false);
});

/**
 * A stand-in agent. FAKE_MODE: "ok" (ready, exits 0 when stdin ends), "crash" (ready, then exits 3 after FAKE_CRASH_MS),
 * "unauthorized" (ready, then the 401 event and exit 0), "busy" (the EADDRINUSE error event and exit 1),
 * "deaf" (ready, ignores the end of stdin), "request" (ready, then two requests; later stdin lines are logged too). It
 * records each handshake line in FAKE_LOG.
 */
const FAKE = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const mode = process.env.FAKE_MODE;
const config = process.env.CORELINE_AGENT_CONFIG;
let buf = "";
let shook = false;
process.stdin.on("data", (d) => {
  buf += d;
  if (shook && mode === "request") {
    const lines = buf.split("\\n");
    buf = lines.pop();
    for (const line of lines) if (line) appendFileSync(process.env.FAKE_LOG, line + "\\n");
  }
  if (shook || !buf.includes("\\n")) return;
  shook = true;
  appendFileSync(process.env.FAKE_LOG, buf.split("\\n")[0] + "\\n");
  buf = buf.slice(buf.indexOf("\\n") + 1);
  console.error("fake agent: handshake read");
  if (mode === "busy") {
    process.stdout.write(JSON.stringify({ event: "error", code: "EADDRINUSE", message: "listen EADDRINUSE" }) + "\\n", () => process.exit(1));
    return;
  }
  const cfg = JSON.parse(readFileSync(config, "utf8"));
  cfg.localToken = cfg.localToken || "fake-token";
  writeFileSync(config, JSON.stringify(cfg));
  process.stdout.write("not json, ignored\\n");
  process.stdout.write(JSON.stringify({ event: "ready", port: 4242, version: "9.9.9", owner: "o", pid: process.pid }) + "\\n");
  if (mode === "request") {
    process.stdout.write(JSON.stringify({ event: "request", id: 1, kind: "panel", app: "photoshop", project: 7 }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "request", id: 2, kind: "later", app: "x" }) + "\\n");
  }
  if (mode === "crash") setTimeout(() => process.exit(3), Number(process.env.FAKE_CRASH_MS || 50));
  if (mode === "unauthorized") setTimeout(() => process.stdout.write(JSON.stringify({ event: "unauthorized" }) + "\\n", () => process.exit(0)), 50);
});
if (mode !== "deaf") process.stdin.on("end", () => process.exit(0));
setInterval(() => {}, 1000);
`;

describe("AgentProcess with a stand-in agent", () => {
  let dir = "";
  let entry = "";
  /** @type {AgentProcess[]} */
  const started = [];

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "coreline-deck-agent-"));
    entry = join(dir, "fake-agent.mjs");
    await writeFile(entry, FAKE);
  });

  after(async () => {
    for (const agent of started) await agent.stop().catch(() => null);
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * @param {string} mode
   * @param {Record<string, string>} [extra]
   */
  const make = async (mode, extra = {}) => {
    const home = await mkdtemp(join(dir, "home-"));
    const configPath = join(home, "agent.json");
    await writeFile(configPath, JSON.stringify({ server: "http://127.0.0.1:9", views: [] }));
    const log = join(home, "handshakes.txt");
    const agent = new AgentProcess({
      configPath,
      entry,
      execArgv: [],
      stopTimeoutMs: 1500,
      readyTimeoutMs: 10_000,
      env: { ...process.env, FAKE_MODE: mode, FAKE_LOG: log, ...extra },
    });
    started.push(agent);
    return { agent, configPath, log, home };
  };

  test("the key goes over stdin, ready gives the port and the token, and closing stdin stops it gracefully", async () => {
    const { agent, log, home, configPath } = await make("ok");
    const running = await agent.start("ctk_secret");
    assert.equal(running.port, 4242);
    assert.equal(running.token, "fake-token");
    assert.equal(running.version, "9.9.9");
    assert.equal(running.base, "http://127.0.0.1:4242");
    assert.equal(await readFile(log, "utf8"), '{"apiKey":"ctk_secret"}\n');
    assert.equal(await agent.start("ctk_secret"), running, "the same agent while it runs");
    assert.ok(!running.child?.spawnargs.some((a) => a.includes("ctk_secret")), "never on the command line");
    assert.deepEqual(await agent.stop(), { graceful: true, code: 0 });
    assert.equal(agent.running, null);
    const agentLog = await readFile(join(home, "agent.log"), "utf8");
    assert.match(agentLog, /fake agent: handshake read/);
    assert.doesNotMatch(agentLog + (await readFile(configPath, "utf8")), /ctk_secret/);
  });

  test("the agent's requests are answered on stdin for the kinds Deck named in the handshake (ADR-0056)", async () => {
    const { agent, log } = await make("request");
    /** @type {unknown[]} */
    const asked = [];
    agent.answer("panel", async (request) => {
      asked.push(request);
      return { status: "installed", version: "1.0.0" };
    });
    await agent.start("ctk_req");
    let lines = [];
    for (let i = 0; i < 100 && lines.length < 3; i++) {
      lines = (await readFile(log, "utf8")).split("\n").filter(Boolean);
      if (lines.length < 3) await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(JSON.parse(lines[0] ?? "null"), { apiKey: "ctk_req", answers: ["panel"] });
    assert.deepEqual(asked, [{ event: "request", id: 1, kind: "panel", app: "photoshop", project: 7 }]);
    assert.deepEqual(lines.slice(1).map((l) => JSON.parse(l)).sort((a, b) => a.reply - b.reply), [
      { reply: 1, ok: true, result: { status: "installed", version: "1.0.0" } },
      { reply: 2, ok: false, error: { code: "unsupported", message: 'Coreline Deck does not answer "later"' } },
    ]);
    await agent.stop();
  });

  test("an agent that ignores the end of stdin is killed after the stop timeout", async () => {
    const { agent } = await make("deaf");
    await agent.start("ctk_x");
    const begun = Date.now();
    assert.deepEqual(await agent.stop(), { graceful: false, code: null });
    assert.ok(Date.now() - begun >= 1400);
  });

  test("a crashed agent is started again after a delay; a stop cancels the next restart", async () => {
    const { agent, log } = await make("crash", { FAKE_CRASH_MS: "100" });
    const first = await agent.start("ctk_x");
    const restarted = await new Promise((resolve) => agent.once("ready", resolve));
    assert.notEqual(/** @type {any} */ (restarted).child, first.child, "a new process");
    assert.equal(agent.crashes, 1);
    assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 2, "the key is handed over again");
    await new Promise((resolve) => agent.once("exit", resolve));
    assert.ok(agent.restartTimer, "the next restart is waiting");
    await agent.stop();
    assert.equal(agent.restartTimer, null);
  });

  test("an agent the server refuses is not restarted and reports unauthorized", async () => {
    const { agent, log } = await make("unauthorized");
    let unauthorized = 0;
    agent.on("unauthorized", () => unauthorized++);
    await agent.start("ctk_revoked");
    await new Promise((resolve) => agent.once("exit", resolve));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(unauthorized, 1);
    assert.equal(agent.running, null);
    assert.equal(agent.restartTimer, null);
    assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1, "started once");
  });

  test("a port in use is agent_busy", async () => {
    const { agent } = await make("busy");
    await assert.rejects(() => agent.start("ctk_x"), (error) => error instanceof ApiError && error.code === "agent_busy");
    assert.equal(agent.running, null);
  });

  test("the agent exits when Deck dies without stopping it", async () => {
    // The parent here is a Node process that starts the agent and exits: its end of the pipe closes.
    const { configPath, log } = await make("ok");
    const parent = join(dir, "parent.mjs");
    await writeFile(parent, [
      `import { AgentProcess } from ${JSON.stringify(new URL("./agent-process.js", import.meta.url).href)};`,
      `const agent = new AgentProcess({ configPath: process.argv[2], entry: process.argv[3], execArgv: [] });`,
      `const running = await agent.start("ctk_x");`,
      `console.log(JSON.stringify({ pid: running.child.pid }));`,
      `process.exit(0);`,
    ].join("\n"));
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [parent, configPath, entry], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, FAKE_MODE: "ok", FAKE_LOG: log } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    assert.equal(await new Promise((resolve) => child.on("exit", resolve)), 0);
    const { pid } = JSON.parse(out.trim());
    /** @param {number} p */
    const alive = (p) => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(pid), false, "the agent outlived Deck");
  });
});
