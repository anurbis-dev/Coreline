// Child mode (ADR-0047): the shell starts the agent with --child, hands the API key over on stdin, reads JSON lines
// from stdout, and stops the agent by closing stdin. These tests spawn the real entry point against a stub server.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { HandshakeError, parseHandshake, readHandshake, ShellChannel } from "./child.ts";
import { keyHash, ownerHash, userDataDir, userIdentity } from "./data-dir.ts";
import { AGENT_VERSION, TOKEN_HEADER } from "./local-api.ts";

const MAIN = join(import.meta.dirname, "main.ts");
const KEY = "ctk_handed_over_secret_0123456789";
const REVOKED = "ctk_revoked_key";
const USER_ID = 42;

describe("child mode handshake", () => {
  test("accepts an object with apiKey and refuses anything else without echoing it", () => {
    assert.deepEqual(parseHandshake(JSON.stringify({ apiKey: KEY })), { apiKey: KEY });
    const refused = [
      "not json " + KEY,
      "[]",
      "null",
      `"${KEY}"`,
      "{}",
      JSON.stringify({ apiKey: "" }),
      JSON.stringify({ apiKey: 7 }),
      JSON.stringify({ apiKey: `${KEY} x` }),
      JSON.stringify({ apiKey: KEY, later: true }),
    ];
    for (const line of refused) {
      assert.throws(
        () => parseHandshake(line),
        (e: unknown) => e instanceof HandshakeError && !e.message.includes(KEY),
        line,
      );
    }
    assert.throws(() => parseHandshake(JSON.stringify({ apiKey: KEY, later: 1 })), /unknown handshake field: later/);
  });

  test("reads the first line in pieces, then drops further input", async () => {
    const input = new PassThrough();
    const read = readHandshake(input);
    input.write('{"apiKey":');
    input.write(`"${KEY}"}\r\nignored line\n`);
    assert.deepEqual(await read, { apiKey: KEY });
    input.write("more\n");
    assert.equal(input.readableFlowing, true);
  });

  test("names the request kinds the shell answers (ADR-0056)", () => {
    assert.deepEqual(parseHandshake(JSON.stringify({ apiKey: KEY, answers: ["panel", "panel", "later"] })), { apiKey: KEY, answers: ["panel", "later"] });
    for (const answers of ["panel", [1], [""], {}]) assert.throws(() => parseHandshake(JSON.stringify({ apiKey: KEY, answers })), /answers must be a list/);
  });

  test("later lines go to the reader, also those in the handshake's own chunk", async () => {
    const input = new PassThrough();
    const seen: string[] = [];
    const read = readHandshake(input, { onLine: (line) => seen.push(line) });
    input.write(`${JSON.stringify({ apiKey: KEY })}\n{"reply":1}\r\n{"rep`);
    await read;
    input.write('ly":2}\n\n');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, ['{"reply":1}', '{"reply":2}']);
  });

  test("requests to the shell are answered by id, time out, and are not sent for kinds it does not answer", async () => {
    const sent: unknown[] = [];
    const channel = new ShellChannel(["panel"], async (event) => void sent.push(event));
    const answered = channel.request("panel", { app: "photoshop", project: 7 }, 5000);
    const second = channel.request("panel", { app: "premiere", project: 7 }, 5000);
    assert.deepEqual([...sent], [
      { app: "photoshop", project: 7, event: "request", id: 1, kind: "panel" },
      { app: "premiere", project: 7, event: "request", id: 2, kind: "panel" },
    ]);
    channel.handleLine("not json");
    channel.handleLine(JSON.stringify({ reply: 99, ok: true }));
    channel.handleLine(JSON.stringify({ reply: 2, ok: false, error: { code: "failed", message: "denied" } }));
    channel.handleLine(JSON.stringify({ reply: 1, ok: true, result: { status: "installed" } }));
    assert.deepEqual(await answered, { ok: true, result: { status: "installed" } });
    assert.deepEqual(await second, { ok: false, error: { code: "failed", message: "denied" } });
    assert.deepEqual(await channel.request("panel", {}, 10), { ok: false, error: { code: "timeout", message: "no answer within 0 s" } });
    const silent = new ShellChannel([], async (event) => void sent.push(event));
    assert.equal(silent.answersKind("panel"), false);
    assert.equal((await silent.request("panel", {}, 5000)).ok, false);
    assert.equal(sent.length, 3, "nothing written for a kind the shell does not answer");
  });

  test("an oversized line, an early end, or silence is refused", async () => {
    const big = new PassThrough();
    const tooLong = readHandshake(big, { maxBytes: 64 });
    big.write(JSON.stringify({ apiKey: "x".repeat(100) }));
    await assert.rejects(tooLong, /longer than 64 bytes/);

    const ended = new PassThrough();
    const early = readHandshake(ended);
    ended.end('{"apiKey":"abc"}');
    await assert.rejects(early, /closed before the handshake/);

    await assert.rejects(readHandshake(new PassThrough(), { timeoutMs: 50 }), /no handshake within 50 ms/);
  });
});

/** A spawned agent with its stdout JSON lines and its whole output. */
interface Agent {
  proc: ChildProcess;
  events: Array<Record<string, unknown>>;
  output: () => string;
  exited: Promise<number | null>;
  next: (event: string) => Promise<Record<string, unknown>>;
}

function spawnAgent(configPath: string, args: string[], stdin: "pipe" | "ignore" = "pipe"): Agent {
  const proc = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", MAIN, ...args], {
    env: { ...process.env, CORELINE_AGENT_CONFIG: configPath },
    stdio: [stdin, "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  let err = "";
  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  proc.stdout!.on("data", (d: Buffer) => {
    out += d;
    const lines = out.split("\n");
    events.length = 0;
    for (const line of lines.slice(0, -1)) {
      try {
        events.push(JSON.parse(line));
      } catch {
        // A human-readable line (legacy mode).
      }
    }
    for (const w of waiters) w();
  });
  proc.stderr!.on("data", (d: Buffer) => (err += d));
  const exited = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code)));
  const next = (event: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const check = () => {
        const found = events.find((e) => e.event === event);
        if (found) resolve(found);
      };
      waiters.push(check);
      check();
      void exited.then(() => setTimeout(() => reject(new Error(`exited without ${event}:\n${out}\n${err}`)), 50));
    });
  return { proc, events, output: () => out + err, exited, next };
}

/** True when nothing accepts connections on the loopback port. */
function released(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ port, host: "127.0.0.1" });
    s.once("connect", () => {
      s.destroy();
      resolve(false);
    });
    s.once("error", () => resolve(true));
  });
}

describe("agent child mode (ADR-0047)", () => {
  let stub: Server;
  let server = "";
  let dir = "";
  const running: ChildProcess[] = [];

  before(async () => {
    // A server that knows one key (user 42), refuses a revoked one with 401, and answers no WebSocket.
    stub = createServer((req, res) => {
      const bearer = req.headers.authorization;
      if (req.url === "/api/auth/me" && bearer === `Bearer ${KEY}`) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ user: { id: USER_ID } }));
      }
      if (req.url === "/api/pipeline/projects/7/effective" && bearer === `Bearer ${KEY}`) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ config: { roots: {}, keys: {}, templates: {}, software: { photoshop: {} } } }));
      }
      res.statusCode = 401;
      res.end("{}");
    });
    stub.on("upgrade", (req, socket) => {
      const status = req.headers.authorization === `Bearer ${REVOKED}` ? "401 Unauthorized" : "503 Service Unavailable";
      socket.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    server = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    dir = await mkdtemp(join(tmpdir(), "agent-child-"));
  });
  after(async () => {
    for (const p of running) if (p.exitCode === null) p.kill();
    await new Promise((resolve) => stub.close(resolve));
  });

  const writeConfig = async (name: string, extra: Record<string, unknown> = {}) => {
    const path = join(dir, name, "agent.json");
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(path, JSON.stringify({ server, port: 0, views: [], ...extra }, null, 2));
    return path;
  };

  test("starts with the handed-over key, reports ready, keeps the key off disk and out of launched programs, and stops when stdin ends", async () => {
    const out = join(dir, "env.json");
    const configPath = await writeConfig("main", {
      apps: { dump: { path: process.execPath, args: ["-e", "require('fs').writeFileSync(process.argv[1], JSON.stringify(process.env))", out] } },
    });
    const agent = spawnAgent(configPath, ["--child"]);
    running.push(agent.proc);
    agent.proc.stdin!.write(`${JSON.stringify({ apiKey: KEY })}\n`);
    const ready = await agent.next("ready");
    const port = ready.port as number;
    const owner = ownerHash(server, userIdentity(USER_ID));
    assert.ok(Number.isInteger(port) && port > 0);
    assert.equal(ready.version, AGENT_VERSION);
    assert.equal(ready.owner, owner, "the identity comes from the server's answer to the handed-over key");
    assert.equal(ready.pid, agent.proc.pid);

    // The file gained the local token and nothing else; the key stays in memory.
    const saved = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(typeof saved.localToken, "string");
    assert.equal("apiKey" in saved, false);
    const token = saved.localToken as string;
    const status = (await (await fetch(`http://127.0.0.1:${port}/status`, { headers: { [TOKEN_HEADER]: token } })).json()) as { owner?: string };
    assert.equal(status.owner, owner);

    const launched = await fetch(`http://127.0.0.1:${port}/launch`, { method: "POST", headers: { [TOKEN_HEADER]: token }, body: JSON.stringify({ app: "dump" }) });
    assert.equal(launched.status, 202);
    let env = "";
    for (let i = 0; i < 100 && !env; i++) {
      env = await readFile(out, "utf8").catch(() => "");
      if (!env) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(env.includes(token), "the launched program got the agent's environment");
    assert.equal(env.includes(KEY), false, "the API key is not in a launched program's environment");

    // Deck quits: its end of the pipe closes.
    agent.proc.stdin!.end();
    assert.equal(await agent.exited, 0);
    assert.equal(await released(port), true, "the port is released");
    const cacheFile = join(userDataDir(join(dir, "main"), server, userIdentity(USER_ID)), "cache.sqlite");
    await stat(cacheFile);
    await assert.rejects(stat(`${cacheFile}-wal`), "the cache was closed cleanly (SQLite removes the WAL file)");
    assert.equal(agent.output().includes(KEY), false, "the key is in no output line");
  });

  test("a launch asks the shell for the Photoshop panel over the child channel and starts once it answers (ADR-0056)", async () => {
    const out = join(dir, "panel-started.txt");
    const configPath = await writeConfig("panel", { apps: { photoshop: { path: process.execPath, args: ["-e", "require('fs').writeFileSync(process.argv[1], 'started')", out] } } });
    const agent = spawnAgent(configPath, ["--child"]);
    running.push(agent.proc);
    agent.proc.stdin!.write(`${JSON.stringify({ apiKey: KEY, answers: ["panel"] })}\n`);
    const port = (await agent.next("ready")).port as number;
    const token = (JSON.parse(await readFile(configPath, "utf8")) as { localToken: string }).localToken;
    const launch = fetch(`http://127.0.0.1:${port}/launch`, { method: "POST", headers: { [TOKEN_HEADER]: token }, body: JSON.stringify({ app: "photoshop", project: 7 }) });
    const request = await agent.next("request");
    assert.deepEqual({ ...request, id: 0 }, { event: "request", id: 0, kind: "panel", app: "photoshop", project: 7 });
    assert.equal(await readFile(out, "utf8").catch(() => ""), "", "nothing starts before the shell answers");
    agent.proc.stdin!.write(`${JSON.stringify({ reply: request.id, ok: true, result: { status: "installed", version: "1.0.0" } })}\n`);
    const res = await launch;
    assert.equal(res.status, 202);
    assert.deepEqual(((await res.json()) as { panel: unknown }).panel, { status: "installed", version: "1.0.0", message: null });
    agent.proc.stdin!.end();
    assert.equal(await agent.exited, 0);
  });

  test("a key in agent.json is ignored with a warning and left as it was; the stored user counts for the handed-over key offline", async () => {
    const offline = "http://127.0.0.1:9"; // nothing listens on the discard port
    const configPath = await writeConfig("file-key", { server: offline, apiKey: "ctk_from_file", user: { id: 9 }, keyHash: keyHash(KEY) });
    const agent = spawnAgent(configPath, ["--child"]);
    running.push(agent.proc);
    agent.proc.stdin!.write(`${JSON.stringify({ apiKey: KEY })}\n`);
    const ready = await agent.next("ready");
    assert.equal(ready.owner, ownerHash(offline, userIdentity(9)), "keyHash matches the handed-over key, not the file's");
    assert.match(agent.output(), /ignoring apiKey in .*agent\.json/);
    const saved = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(saved.apiKey, "ctk_from_file", "the file keeps what it had; the handed-over key is not written in");
    agent.proc.stdin!.end();
    assert.equal(await agent.exited, 0);
    assert.equal(agent.output().includes(KEY), false);
  });

  test("a bad handshake is an error line and exit code 1, without the input in any output", async () => {
    const configPath = await writeConfig("bad");
    const cases: Array<[string, RegExp]> = [
      [`${JSON.stringify({ apiKey: KEY, extra: 1 })}\n`, /unknown handshake field: extra/],
      [`${KEY}\n`, /not JSON/],
      ["x".repeat(20_000), /longer than/],
      ["", /closed before the handshake/],
    ];
    for (const [input, message] of cases) {
      const agent = spawnAgent(configPath, ["--child"]);
      running.push(agent.proc);
      agent.proc.stdin!.end(input);
      const error = await agent.next("error");
      assert.equal(error.code, "handshake");
      assert.match(String(error.message), message);
      assert.equal(await agent.exited, 1);
      assert.equal(agent.output().includes(KEY), false, input);
      assert.equal(agent.events.some((e) => e.event === "ready"), false);
    }
    const saved = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal("localToken" in saved, false, "nothing is written before the handshake");
  });

  test("a broken agent.json is a config error that does not quote the file", async () => {
    const configPath = await writeConfig("broken");
    await writeFile(configPath, `{ "server": "${server}", "apiKey": "${KEY}", `);
    const agent = spawnAgent(configPath, ["--child"]);
    running.push(agent.proc);
    agent.proc.stdin!.write(`${JSON.stringify({ apiKey: "ctk_other" })}\n`);
    assert.equal((await agent.next("error")).code, "config");
    assert.equal(await agent.exited, 1);
    assert.equal(agent.output().includes(KEY), false);
  });

  test("a port in use is an error line with its code and exit code 1", async () => {
    const busy = createServer();
    await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
    try {
      const configPath = await writeConfig("busy", { port: (busy.address() as AddressInfo).port });
      const agent = spawnAgent(configPath, ["--child"]);
      running.push(agent.proc);
      agent.proc.stdin!.write(`${JSON.stringify({ apiKey: KEY })}\n`);
      assert.equal((await agent.next("error")).code, "EADDRINUSE");
      assert.equal(await agent.exited, 1);
      assert.equal(agent.output().includes(KEY), false);
    } finally {
      await new Promise((resolve) => busy.close(resolve));
    }
  });

  test("a key the server refuses is an unauthorized line, then a clean exit", async () => {
    const configPath = await writeConfig("revoked");
    const agent = spawnAgent(configPath, ["--child"]);
    running.push(agent.proc);
    agent.proc.stdin!.write(`${JSON.stringify({ apiKey: REVOKED })}\n`);
    await agent.next("unauthorized");
    assert.equal(await agent.exited, 0);
    assert.equal(agent.output().includes(REVOKED), false);
  });

  test("without --child nothing changes: the key comes from agent.json, stdout is for people, and stdin is not watched", async () => {
    const configPath = await writeConfig("legacy", { apiKey: KEY });
    const agent = spawnAgent(configPath, []);
    running.push(agent.proc);
    agent.proc.stdin!.end();
    let port = 0;
    for (let i = 0; i < 200 && !port; i++) {
      port = Number(/http:\/\/127\.0\.0\.1:(\d+)/.exec(agent.output())?.[1] ?? 0);
      if (!port) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(port > 0, agent.output());
    assert.equal(agent.events.length, 0, "no JSON lines");
    const saved = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(saved.apiKey, KEY);
    const token = saved.localToken as string;
    const status = (await (await fetch(`http://127.0.0.1:${port}/status`, { headers: { [TOKEN_HEADER]: token } })).json()) as { owner?: string };
    assert.equal(status.owner, ownerHash(server, userIdentity(USER_ID)));
    assert.equal(agent.proc.exitCode, null, "a closed stdin does not stop the agent");
    assert.equal((await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST", headers: { [TOKEN_HEADER]: token } })).status, 202);
    assert.equal(await agent.exited, 0);
  });
});
