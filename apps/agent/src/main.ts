// Agent entry point. Config: $CORELINE_AGENT_CONFIG or ~/.coreline/agent.json (moved from ~/.cuetrack, ADR-0035)
// { "server": "https://coreline.example", "apiKey": "ctk_...", "port": 7801, "views": [{ "name": "my_tasks", "type": "task", "filter": {...} }] }
// An empty views list subscribes to my_tasks (assignees contains me, due ascending) without rewriting the file.
// The local token for the localhost API is generated on first start and written back to the config (mode 600).
// The cache and the active task (context.json, GET/PUT /context) live in a folder per server and user next to the
// config (ADR-0033), so another user's agent never serves them. Launch environment variables do not write context.json.
// With `--child` (ADR-0047, child.ts) the API key comes from a handshake on stdin instead of the file, and the agent
// stops when stdin ends. Later stdin lines are the shell's replies to the agent's requests (ADR-0056).

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { configDir, envVar } from "@coreline/shared/node";
import { AgentCache } from "./cache.ts";
import { CHILD_FLAG, emit, readHandshake, ShellChannel } from "./child.ts";
import { loadDevice } from "./device.ts";
import { keyHash, keyIdentity, ownerHash, userDataDir, userIdentity } from "./data-dir.ts";
import { acceptLanguageHeader, AGENT_VERSION, COMMAND_KINDS, DECK_FEATURES, defaultViews, installedSummary, panelOutcome, serverCaller, startLocalApi } from "./local-api.ts";
import { Sync, type ViewConfig } from "./sync.ts";
import type { AppConfig, LocalApi } from "./local-api.ts";

// Electron sets this so its binary runs as Node. Programs this process starts must not inherit it.
delete process.env.ELECTRON_RUN_AS_NODE;

/**
 * The Coreline plugins launched programs load (ADR-0052): the folder Deck names in CORELINE_PLUGINS_DIR (its packaged
 * resources), else the repository's integrations folder when the agent runs from source. Null: no plugins are added.
 */
function pluginsDir(): string | null {
  const given = envVar(process.env, "PLUGINS_DIR");
  // Programs this agent starts get the plugins through their own variables, not through this one.
  delete process.env.CORELINE_PLUGINS_DIR;
  delete process.env.CUETRACK_PLUGINS_DIR;
  if (given) return existsSync(given) ? resolve(given) : null;
  // Run from source (apps/agent/src/main.ts): the repository's folder. The bundle reads no source location (import.meta
  // is not available there); Deck always names the folder for it.
  const entry = process.argv[1] ?? "";
  if (!/[\\/]main\.ts$/.test(entry)) return null;
  const repo = resolve(dirname(entry), "..", "..", "..", "integrations");
  return existsSync(repo) ? repo : null;
}
const plugins = pluginsDir();

interface Config {
  server: string;
  /** Required without `--child`; ignored with it (the shell hands the key over). */
  apiKey?: string;
  port?: number;
  views: ViewConfig[];
  /** An explicit cache file; context.json is then kept next to it. The cache records its owner and is emptied for another. */
  cachePath?: string;
  localToken?: string;
  /** Written by the desktop window: who the API key belongs to. The server's answer wins when it is reachable. */
  user?: { id?: number };
  /** SHA-256 of the API key when `user` was written. `user` counts only while it matches, so a key changed by hand is noticed. */
  keyHash?: string;
  /** Software the agent can start with task context (ADR-0014), for example { "blender": { "path": "/usr/bin/blender" } }. */
  apps?: Record<string, AppConfig>;
  /** The name people see for this computer in the web client (ADR-0050); the host name when absent. */
  deviceName?: string;
}

const child = process.argv.slice(2).includes(CHILD_FLAG);
/** Human-readable messages. In child mode stdout belongs to the shell's JSON lines. */
const log = child ? console.error : console.log;

let cache: AgentCache | null = null;
let sync: Sync | null = null;
let api: LocalApi | null = null;
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  // An open connection must not keep a stopped agent alive.
  setTimeout(() => process.exit(0), 3000).unref();
  await api?.close();
  await sync?.stop();
  cache?.close();
  process.exit(0);
};

/** Child mode: reports a failure to the shell, then exits with 1. The message never holds the key. */
async function fail(code: string, message: string): Promise<never> {
  console.error(`coreline agent: ${message}`);
  await emit({ event: "error", code, message });
  process.exit(1);
}

let apiKey!: string;
/** Requests to the shell (ADR-0056); null without `--child`, or when the shell answers none. */
let shell: ShellChannel | null = null;
if (child) {
  // The shell may vanish at any time; a write to a closed pipe must not crash the shutdown that follows.
  process.stdout.on("error", () => {});
  let handshakeDone = false;
  // Deck quit, crashed or was killed: on every OS its end of the pipe closes and stdin ends or fails.
  const gone = () => {
    if (handshakeDone) void shutdown();
  };
  process.stdin.once("end", gone);
  process.stdin.once("close", gone);
  process.stdin.on("error", gone);
  try {
    const handshake = await readHandshake(process.stdin, { onLine: (line) => shell?.handleLine(line) });
    apiKey = handshake.apiKey;
    if (handshake.answers?.length) shell = new ShellChannel(handshake.answers);
  } catch (e) {
    await fail("handshake", (e as Error).message);
  }
  handshakeDone = true;
  // Ended while the handshake was being parsed.
  if (process.stdin.readableEnded || process.stdin.destroyed) void shutdown();
  process.on("uncaughtException", (e) => void fail((e as NodeJS.ErrnoException).code ?? "crash", e.message));
}

/**
 * The languages Deck's system prefers (ADR-0120), sent as Accept-Language: the server's schema names follow them when
 * the account has no language. Programs this agent starts do not need it.
 */
const acceptLanguage = acceptLanguageHeader(envVar(process.env, "ACCEPT_LANGUAGE"));
delete process.env.CORELINE_ACCEPT_LANGUAGE;
const path = envVar(process.env, "AGENT_CONFIG") ?? join(configDir(), "agent.json");
let config!: Config;
try {
  config = JSON.parse(await readFile(path, "utf8")) as Config;
} catch (e) {
  if (!child) throw e;
  // A JSON syntax error quotes part of the file, which may still hold a key.
  await fail("config", `cannot read ${path}: ${e instanceof SyntaxError ? "not valid JSON" : (e as Error).message}`);
}
if (child) {
  if (config.apiKey !== undefined) console.error(`coreline agent: ignoring apiKey in ${path}; in child mode the key comes from the shell`);
} else {
  if (!config.server || !config.apiKey || !Array.isArray(config.views)) throw new Error(`${path} needs server, apiKey, and views`);
  apiKey = config.apiKey;
}
if (!config.server || !Array.isArray(config.views)) await fail("config", `${path} needs server and views`);
if (!config.localToken) {
  // The file is written back as it was read plus the token: a key handed over by the shell is never added to it.
  config.localToken = randomBytes(24).toString("base64url");
  await writeFile(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmod(path, 0o600);
}
const server = config.server.replace(/\/$/, "");

/** Who this API key belongs to: the server's answer, else the user the window stored, else the key itself. */
async function identity(): Promise<string> {
  try {
    const res = await fetch(`${server}/api/auth/me`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const me = (await res.json()) as { user?: { id?: unknown } };
      if (Number.isInteger(me.user?.id)) return userIdentity(me.user!.id as number);
    }
  } catch {
    // Offline: the agent still serves the cache it has for this user.
  }
  if (Number.isInteger(config.user?.id) && config.keyHash === keyHash(apiKey)) return userIdentity(config.user!.id!);
  return keyIdentity(apiKey);
}

const who = await identity();
const owner = ownerHash(server, who);
// A relative cachePath counts from the config folder, as the window removes it.
const explicit = config.cachePath ? resolve(dirname(path), config.cachePath) : null;
const dataDir = explicit ? dirname(explicit) : userDataDir(dirname(path), server, who);
const cachePath = explicit ?? join(dataDir, "cache.sqlite");
const contextPath = join(dataDir, "context.json");
await mkdir(dataDir, { recursive: true, mode: 0o700 });
const views = defaultViews(config.views);

cache = new AgentCache(cachePath);
// Whatever the path, data of another owner is never served: the cache is emptied and the active task dropped.
if (cache.claim(owner)) await rm(contextPath, { force: true });
// The local API starts after the sync; changes arriving before that have no listeners yet anyway.
let publish: LocalApi["publish"] | null = null;
let runCommand: LocalApi["runCommand"] | null = null;
// This computer as a Coreline Deck, so the web client can send it commands through the server (ADR-0050).
const device = await loadDevice(dirname(path), config.deviceName);
sync = new Sync({
  deck: { ...device, version: AGENT_VERSION, commands: COMMAND_KINDS, features: DECK_FEATURES },
  onCommand: (kind, args, deadline) => (runCommand ? runCommand(kind, args, deadline) : Promise.resolve({ ok: false, error: { code: "failed", message: "Coreline Deck is still starting" } })),
  server,
  token: apiKey,
  ...(acceptLanguage ? { acceptLanguage } : {}),
  views,
  cache,
  onChange: (c) => publish?.(c),
  onUnauthorized: () => {
    console.error("coreline agent: the server refused the API key (401); stopping");
    // The shell learns why the agent stops, so it can show "signed out" rather than restart it.
    if (child) void emit({ event: "unauthorized" }).then(() => shutdown());
    else void shutdown();
  },
});
sync.start();
const port = config.port ?? 7801;
api = await startLocalApi({
  cache,
  sync,
  port,
  token: config.localToken,
  apps: config.apps ?? {},
  call: serverCaller(server, apiKey, acceptLanguage),
  contextPath,
  owner,
  onShutdown: () => void shutdown(),
  pluginsDir: plugins,
  // The installed software goes with the Deck's presence, so the web knows what this computer can open (ADR-0052).
  onInstalls: (installs) => sync?.setInstalled(installedSummary(installs, config.apps ?? {})),
  // Deck installs the Photoshop and Premiere panels; a launch asks it first (ADR-0056).
  ...(shell?.answersKind("panel")
    ? { ensurePanel: async (app: string, project: number, timeoutMs: number) => panelOutcome(await shell!.request("panel", { app, project }, timeoutMs), timeoutMs) }
    : {}),
});
publish = api.publish;
runCommand = api.runCommand;
// A first scan right away (a few directory listings), so the presence lists the software before anyone asks.
void api.scan().catch((e: unknown) => console.error(`coreline agent: software scan failed: ${(e as Error).message}`));
const bound = (api.server.address() as { port: number }).port;
log(`coreline agent: http://127.0.0.1:${bound} (token in ${path}), cache ${cachePath}`);
if (child && !stopping) void emit({ event: "ready", port: bound, version: AGENT_VERSION, owner, pid: process.pid });

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
