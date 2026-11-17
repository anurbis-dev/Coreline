// Agent entry point. Config: $CUETRACK_AGENT_CONFIG or ~/.cuetrack/agent.json
// { "server": "https://cuetrack.example", "apiKey": "ctk_...", "port": 7801, "views": [{ "name": "my_tasks", "type": "task", "filter": {...} }] }
// An empty views list subscribes to my_tasks (assignees contains me, due ascending) without rewriting the file.
// The local token for the localhost API is generated on first start and written back to the config (mode 600).
// The active task is context.json next to this file (GET/PUT /context). Launch environment variables do not write it.

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AgentCache } from "./cache.ts";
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
  cachePath?: string;
  localToken?: string;
  /** Software the agent can start with task context (ADR-0014), for example { "blender": { "path": "/usr/bin/blender" } }. */
  apps?: Record<string, AppConfig>;
}

const path = process.env.CUETRACK_AGENT_CONFIG ?? join(homedir(), ".cuetrack", "agent.json");
const config = JSON.parse(await readFile(path, "utf8")) as Config;
if (!config.server || !config.apiKey || !Array.isArray(config.views)) throw new Error(`${path} needs server, apiKey, and views`);
if (!config.localToken) {
  config.localToken = randomBytes(24).toString("base64url");
  await writeFile(path, JSON.stringify(config, null, 2));
  await chmod(path, 0o600);
}
const cachePath = config.cachePath ?? join(dirname(path), "cache.sqlite");
await mkdir(dirname(cachePath), { recursive: true });
const views = defaultViews(config.views);

const cache = new AgentCache(cachePath);
// The local API starts after the sync; changes arriving before that have no listeners yet anyway.
let publish: LocalApi["publish"] | null = null;
const sync = new Sync({ server: config.server.replace(/\/$/, ""), token: config.apiKey, views, cache, onChange: (c) => publish?.(c) });
sync.start();
const port = config.port ?? 7801;
const api = await startLocalApi({
  cache,
  sync,
  port,
  token: config.localToken,
  apps: config.apps ?? {},
  call: serverCaller(config.server.replace(/\/$/, ""), config.apiKey),
  contextPath: join(dirname(path), "context.json"),
});
publish = api.publish;
console.log(`cuetrack agent: http://127.0.0.1:${port} (token in ${path}), cache ${cachePath}`);

const shutdown = async () => {
  await sync.stop();
  cache.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
