// Localhost API of the agent (ADR-0011, ADR-0014). Reads come from the cache, so answers do not wait for the network.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { AgentCache, CachedRecord } from "./cache.ts";
import type { Sync } from "./sync.ts";

export const TOKEN_HEADER = "x-cuetrack-agent-token";

export interface AppConfig {
  /** Executable to start, for example the path to blender. */
  path: string;
  args?: string[];
}

export interface LocalApi {
  server: Server;
  /** Pushes cache changes to every open /events stream. */
  publish(change: { records: CachedRecord[]; removed: Array<{ view: string; id: number }> }): void;
  close(): Promise<void>;
}

export function startLocalApi(opts: {
  cache: AgentCache;
  sync: Sync;
  port: number;
  token: string;
  apps?: Record<string, AppConfig>;
  /** Base URL children use to reach this API; defaults to http://127.0.0.1:<port>. */
  selfUrl?: string;
}): Promise<LocalApi> {
  const expected = Buffer.from(opts.token);
  const streams = new Set<ServerResponse>();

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

    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname.split("/").filter(Boolean);
    if (req.method === "POST" && path[0] === "launch" && path.length === 1) return launch(req, reply);
    if (req.method !== "GET") return reply(405, { error: "method not allowed" });

    if (path[0] === "status" && path.length === 1) {
      return reply(200, { connected: opts.sync.connected, seq: opts.cache.seq, lastError: opts.sync.lastError, apps: Object.keys(opts.apps ?? {}) });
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
    if (path[0] === "events" && path.length === 1) {
      // Server-sent events: integrations follow changes without polling.
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`event: hello\ndata: ${JSON.stringify({ seq: opts.cache.seq })}\n\n`);
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    return reply(404, { error: "not found" });
  });

  function launch(req: IncomingMessage, reply: (status: number, body: unknown) => void): void {
    let raw = "";
    req.on("data", (d) => (raw = (raw + d).slice(0, 10_000)));
    req.on("end", () => {
      let body: { app?: string; task?: { type?: string; id?: number } };
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return reply(400, { error: "body must be JSON" });
      }
      const app = body.app ? opts.apps?.[body.app] : undefined;
      if (!app) return reply(400, { error: `unknown app "${String(body.app)}"; configure it under "apps" in the agent config` });
      const task = body.task?.type && Number.isInteger(body.task.id) ? opts.cache.getRecord(body.task.type, body.task.id!) : null;
      if (body.task && !task) return reply(404, { error: "the task is not in the local cache" });
      const project = task?.fields.project as { id?: number } | undefined;
      // The child gets everything it needs to talk to the agent and to know its context.
      const env = {
        ...process.env,
        CUETRACK_AGENT_URL: opts.selfUrl ?? `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        CUETRACK_AGENT_TOKEN: opts.token,
        ...(task ? { CUETRACK_TASK_TYPE: task.type, CUETRACK_TASK_ID: String(task.id) } : {}),
        ...(project?.id ? { CUETRACK_PROJECT_ID: String(project.id) } : {}),
      };
      try {
        const child = spawn(app.path, app.args ?? [], { env, detached: true, stdio: "ignore" });
        child.on("error", () => {});
        child.unref();
        reply(202, { pid: child.pid ?? null, app: body.app, task: task ? { type: task.type, id: task.id } : null });
      } catch (e) {
        reply(500, { error: `could not start ${body.app}: ${(e as Error).message}` });
      }
    });
  }

  const publish: LocalApi["publish"] = (change) => {
    const data = `event: change\ndata: ${JSON.stringify(change)}\n\n`;
    for (const s of streams) s.write(data);
  };
  // Keeps idle streams open through proxies and lets clients notice a dead agent.
  const ping = setInterval(() => {
    for (const s of streams) s.write(": ping\n\n");
  }, 15_000);
  ping.unref();

  return new Promise((resolve) =>
    server.listen(opts.port, "127.0.0.1", () =>
      resolve({
        server,
        publish,
        close: () =>
          new Promise<void>((done) => {
            clearInterval(ping);
            for (const s of streams) s.end();
            server.close(() => done());
          }),
      }),
    ),
  );
}
