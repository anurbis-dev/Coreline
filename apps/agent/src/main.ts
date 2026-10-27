// Agent entry point. Config: $CUETRACK_AGENT_CONFIG or ~/.cuetrack/agent.json
// { "server": "https://cuetrack.example", "apiKey": "ctk_...", "port": 7801, "views": [{ "name": "my_tasks", "type": "task", "filter": {...} }] }
// The local token for the localhost API is generated on first start and written back to the config (mode 600).

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AgentCache } from "./cache.ts";
import { startLocalApi } from "./local-api.ts";
import { Sync, type ViewConfig } from "./sync.ts";

interface Config {
  server: string;
  apiKey: string;
  port?: number;
  views: ViewConfig[];
  cachePath?: string;
  localToken?: string;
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

const cache = new AgentCache(cachePath);
const sync = new Sync({ server: config.server.replace(/\/$/, ""), token: config.apiKey, views: config.views, cache });
sync.start();
const port = config.port ?? 7801;
await startLocalApi({ cache, sync, port, token: config.localToken });
console.log(`cuetrack agent: http://127.0.0.1:${port} (token in ${path}), cache ${cachePath}`);

const shutdown = async () => {
  await sync.stop();
  cache.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
