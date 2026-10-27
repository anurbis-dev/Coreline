// Localhost API of the agent (ADR-0011). Reads only from the cache, so answers do not wait for the network.

import { createServer, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { AgentCache } from "./cache.ts";
import type { Sync } from "./sync.ts";

export const TOKEN_HEADER = "x-cuetrack-agent-token";

export function startLocalApi(opts: { cache: AgentCache; sync: Sync; port: number; token: string }): Promise<Server> {
  const expected = Buffer.from(opts.token);
  const server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    // Web pages may call localhost too: refuse anything a browser sends, and names other than loopback (DNS rebinding).
    if (req.headers.origin) return reply(403, { error: "browser requests are not allowed" });
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") return reply(403, { error: "unexpected host" });
    const given = Buffer.from(String(req.headers[TOKEN_HEADER] ?? ""));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(401, { error: "missing or wrong agent token" });
    if (req.method !== "GET") return reply(405, { error: "read-only" });

    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname.split("/").filter(Boolean);
    if (path[0] === "status" && path.length === 1) {
      return reply(200, { connected: opts.sync.connected, seq: opts.cache.seq, lastError: opts.sync.lastError });
    }
    if (path[0] === "records" && path.length === 3) {
      const record = opts.cache.getRecord(decodeURIComponent(path[1]!), Number(path[2]));
      return record ? reply(200, record) : reply(404, { error: "not in the local cache" });
    }
    if (path[0] === "views" && path.length === 2) {
      const view = opts.cache.getView(decodeURIComponent(path[1]!));
      if (!view) return reply(404, { error: "unknown view" });
      return reply(200, { type: view.type, records: view.ids.map((id) => opts.cache.getRecord(view.type, id)).filter((r) => r !== null) });
    }
    return reply(404, { error: "not found" });
  });
  return new Promise((resolve) => server.listen(opts.port, "127.0.0.1", () => resolve(server)));
}
