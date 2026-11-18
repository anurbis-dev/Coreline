// Agent entry point. Config: $CORELINE_AGENT_CONFIG or ~/.cuetrack/agent.json
// { "server": "https://coreline.example", "apiKey": "ctk_...", "port": 7801, "views": [{ "name": "my_tasks", "type": "task", "filter": {...} }] }
// An empty views list subscribes to my_tasks (assignees contains me, due ascending) without rewriting the file.
// The local token for the localhost API is generated on first start and written back to the config (mode 600).
// The cache and the active task (context.json, GET/PUT /context) live in a folder per server and user next to the
// config (ADR-0033), so another user's agent never serves them. Launch environment variables do not write context.json.

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { envVar } from "@coreline/shared/node";
import { AgentCache } from "./cache.ts";
import { keyHash, keyIdentity, ownerHash, userDataDir, userIdentity } from "./data-dir.ts";
import { defaultViews, serverCaller, startLocalApi } from "./local-api.ts";
import { Sync, type ViewConfig } from "./sync.ts";
import type { AppConfig, LocalApi } from "./local-api.ts";

// Electron sets this so its binary runs as Node. Programs this process starts must not inherit it.
delete process.env.ELECTRON_RUN_AS_NODE;

interface Config {
  server: string;
  apiKey: string;
  port?: number;
  views: ViewConfig[];
  /** An explicit cache file; context.json is then kept next to it. The cache records its owner and is emptied for another. */
  cachePath?: string;
  localToken?: string;
  /** Written by the desktop window: who the API key belongs to. The server's answer wins when it is reachable. */
  user?: { id?: number };
  /** SHA-256 of `apiKey` when `user` was written. `user` counts only while it matches, so a key changed by hand is noticed. */
  keyHash?: string;
  /** Software the agent can start with task context (ADR-0014), for example { "blender": { "path": "/usr/bin/blender" } }. */
  apps?: Record<string, AppConfig>;
}

const path = envVar(process.env, "AGENT_CONFIG") ?? join(homedir(), ".cuetrack", "agent.json");
const config = JSON.parse(await readFile(path, "utf8")) as Config;
if (!config.server || !config.apiKey || !Array.isArray(config.views)) throw new Error(`${path} needs server, apiKey, and views`);
if (!config.localToken) {
  config.localToken = randomBytes(24).toString("base64url");
  await writeFile(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmod(path, 0o600);
}
const server = config.server.replace(/\/$/, "");

/** Who this API key belongs to: the server's answer, else the user the window stored, else the key itself. */
async function identity(): Promise<string> {
  try {
    const res = await fetch(`${server}/api/auth/me`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const me = (await res.json()) as { user?: { id?: unknown } };
      if (Number.isInteger(me.user?.id)) return userIdentity(me.user!.id as number);
    }
  } catch {
    // Offline: the agent still serves the cache it has for this user.
  }
  if (Number.isInteger(config.user?.id) && config.keyHash === keyHash(config.apiKey)) return userIdentity(config.user!.id!);
  return keyIdentity(config.apiKey);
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

const cache = new AgentCache(cachePath);
// Whatever the path, data of another owner is never served: the cache is emptied and the active task dropped.
if (cache.claim(owner)) await rm(contextPath, { force: true });
// The local API starts after the sync; changes arriving before that have no listeners yet anyway.
let publish: LocalApi["publish"] | null = null;
const sync = new Sync({
  server,
  token: config.apiKey,
  views,
  cache,
  onChange: (c) => publish?.(c),
  onUnauthorized: () => {
    console.error("coreline agent: the server refused the API key (401); stopping");
    void shutdown();
  },
});
sync.start();
const port = config.port ?? 7801;
let api: LocalApi | null = null;
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  // An open connection must not keep a stopped agent alive.
  setTimeout(() => process.exit(0), 3000).unref();
  await api?.close();
  await sync.stop();
  cache.close();
  process.exit(0);
};
api = await startLocalApi({
  cache,
  sync,
  port,
  token: config.localToken,
  apps: config.apps ?? {},
  call: serverCaller(server, config.apiKey),
  contextPath,
  owner,
  onShutdown: () => void shutdown(),
});
publish = api.publish;
console.log(`coreline agent: http://127.0.0.1:${port} (token in ${path}), cache ${cachePath}`);

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
