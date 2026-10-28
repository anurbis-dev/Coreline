// Localhost API of the agent (ADR-0011, ADR-0014). Reads come from the cache, so answers do not wait for the network.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { PathError } from "@cuetrack/shared";
import { makeFolders, nextWorkFile, publishFile, TargetExistsError, type ApiCall } from "@cuetrack/shared/node";
import type { AgentCache, CachedRecord } from "./cache.ts";
import type { Sync } from "./sync.ts";

export const TOKEN_HEADER = "x-cuetrack-agent-token";

export interface AppConfig {
  /** Executable to start, for example the path to blender. */
  path: string;
  args?: string[];
}

/** A server API error, with its HTTP status and body. */
export class ServerError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`server answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

/** Calls the server with the agent's API key. */
export function serverCaller(server: string, apiKey: string): ApiCall {
  return async (method, path, body) => {
    const res = await fetch(server + path, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new ServerError(res.status, data);
    return data;
  };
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
  /** Server API for folders, work files, and publishing (ADR-0016). */
  call?: ApiCall;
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
    if (req.method === "POST" && path.length === 1 && (path[0] === "folders" || path[0] === "workfile" || path[0] === "publish")) return onDisk(path[0], req, reply);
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

  /** Folders, work files, and publishes on this machine, with paths from the server's pipeline configuration. */
  function onDisk(action: string, req: IncomingMessage, reply: (status: number, body: unknown) => void): void {
    let raw = "";
    req.on("data", (d) => (raw = (raw + d).slice(0, 65_536)));
    req.on("end", async () => {
      if (!opts.call) return reply(503, { error: "the agent has no server connection configured" });
      let b: { type?: unknown; id?: unknown; project?: unknown; template?: unknown; values?: unknown; file?: unknown; description?: unknown };
      try {
        b = JSON.parse(raw || "{}");
      } catch {
        return reply(400, { error: "body must be JSON" });
      }
      if (typeof b.type !== "string" || !Number.isInteger(b.id)) return reply(400, { error: "type and id are required" });
      const target = { type: b.type, id: b.id as number, ...(Number.isInteger(b.project) ? { project: b.project as number } : {}) };
      const values = (b.values && typeof b.values === "object" ? b.values : {}) as Record<string, string | number | null>;
      try {
        if (action === "folders") return reply(200, { folders: await makeFolders(opts.call, target) });
        if (typeof b.template !== "string") return reply(400, { error: "template is required" });
        if (action === "workfile") return reply(200, await nextWorkFile(opts.call, { ...target, template: b.template, values }));
        if (typeof b.file !== "string") return reply(400, { error: "file is required" });
        return reply(201, await publishFile(opts.call, { ...target, template: b.template, source: b.file, values, ...(typeof b.description === "string" ? { description: b.description } : {}) }));
      } catch (e) {
        if (e instanceof ServerError) return reply(e.status, e.body);
        if (e instanceof TargetExistsError) return reply(409, { error: e.message });
        if (e instanceof PathError) return reply(400, { error: e.message });
        return reply(500, { error: (e as Error).message });
      }
    });
  }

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
