// Localhost API of the agent (ADR-0011, ADR-0014). Reads come from the cache, so answers do not wait for the network.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PathError, uiLanguageOf, type UiLanguage } from "@coreline/shared";
import { CONFIG_DIR, envPair, latestWorkFile, makeFolders, nextWorkFile, publishFile, TargetExistsError, type ApiCall } from "@coreline/shared/node";
import type { AgentCache, CachedRecord } from "./cache.ts";
import { currentOs } from "@coreline/shared/node";
import type { PipelineConfig, SoftwareDef } from "@coreline/shared";
import { CORELINE_PLUGIN, enabledPlugins, launchPlugins, pluginStatuses, type PluginStatus } from "./plugins.ts";
import { pickInstall, scanSoftware, versionAllowed, type Install, type ScanOptions } from "./software.ts";
import type { Sync, ViewConfig } from "./sync.ts";
import { EXPIRE_MS, HEARTBEAT_MS, parseProgram, ProgramRegistry, RegistryFull } from "./programs.ts";

/** Tasks assigned to the signed-in user, soonest due date first. Used when the config's views list is empty. */
export function defaultViews(views: ViewConfig[]): ViewConfig[] {
  if (views.length > 0) return views;
  return [{ name: "my_tasks", type: "task", filter: { field: "assignees", op: "contains", value: { me: true } }, sort: [{ field: "due", dir: "asc" }] }];
}

interface SchemaDocument {
  entityTypes?: Array<{
    key: string;
    label?: string;
    fields?: Array<{ key: string; label: string; type: string; settings?: { statusList?: string } }>;
  }>;
  statusLists?: Record<string, { statuses?: Array<{ key: string; label: string; color?: string; hidden?: boolean }> }>;
}

interface PanelField {
  key: string;
  label: string;
  type: string;
  statuses?: Array<{ key: string; label: string; color: string }>;
}

/** What a panel needs from GET /api/schema: field key, label, type, and non-hidden statuses. */
function panelMeta(doc: SchemaDocument, type: string): { key: string; label: string; fields: PanelField[] } | null {
  const entity = doc.entityTypes?.find((t) => t.key === type);
  if (!entity) return null;
  const fields = (entity.fields ?? []).map((f) => {
    const field: PanelField = { key: f.key, label: f.label, type: f.type };
    if (f.type === "status") {
      const listKey = f.settings?.statusList;
      const statuses = (typeof listKey === "string" ? doc.statusLists?.[listKey]?.statuses : undefined) ?? [];
      field.statuses = statuses.filter((s) => s.hidden !== true).map((s) => ({ key: s.key, label: s.label, color: s.color ?? "" }));
    }
    return field;
  });
  // The type's own name (ADR-0120), in the account's language as the server resolved it, for Deck's program rows.
  return { key: entity.key, label: typeof entity.label === "string" && entity.label ? entity.label : entity.key, fields };
}

export const TOKEN_HEADER = "x-coreline-agent-token";
/** Sent by plugins installed before the rename (ADR-0035); accepted for one transition period. */
export const LEGACY_TOKEN_HEADER = "x-cuetrack-agent-token";

/** How long GET /language trusts the account language it read from the server (ADR-0121). */
export const LANGUAGE_TTL_MS = 30_000;

/** Version of this agent, from its package.json. The window reuses a running agent only of its own version. */
export const AGENT_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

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

/** The server could not be reached and nothing usable is saved on this computer. */
export class Unreachable extends ServerError {
  constructor(body: unknown) {
    super(503, body);
  }
}

/**
 * A value fit for the Accept-Language header from a list of language tags (`ru-RU,en-US`, ADR-0120), or null. Tags that
 * are not plain BCP 47 shapes are dropped, so nothing else can reach the header.
 */
export function acceptLanguageHeader(value: string | null | undefined): string | null {
  const tags = (value ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => /^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/.test(tag))
    .slice(0, 8);
  return tags.length ? tags.join(",") : null;
}

/** Calls the server with the agent's API key, and the system languages as Accept-Language when Deck gave them. */
export function serverCaller(server: string, apiKey: string, acceptLanguage: string | null = null): ApiCall {
  return async (method, path, body) => {
    const res = await fetch(server + path, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(acceptLanguage ? { "accept-language": acceptLanguage } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) {
      // A proxy may answer with HTML: the status still counts, the body only when it is JSON.
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = { error: { code: "http", message: `HTTP ${res.status}` } };
      }
      throw new ServerError(res.status, body);
    }
    return text ? JSON.parse(text) : null;
  };
}

/** What a launch or another local action answers: the HTTP status and body, and for refusals a code for the web. */
interface Outcome {
  status: number;
  body: unknown;
  code?: string;
}

interface LaunchInput {
  app?: string;
  version?: string;
  project?: number;
  task?: { type?: string; id?: number };
  /** Any record of a project as the context (ADR-0052): a shot, an asset, a sequence. A task goes in `task`. */
  entity?: { type?: string; id?: number };
}

/** Installed software as a Deck reports it with its presence (ADR-0052): keys and versions found by the scan. */
export interface InstalledSummary {
  key: string;
  /** Distinct versions, newest first; null when the path does not tell. */
  versions: Array<string | null>;
  /** Set in the agent config (`apps`), so it starts whatever the scan found. */
  configured?: true;
}

/** Summarises a scan (plus programs set in the agent config) for the Deck's presence. */
export function installedSummary(installs: Install[], apps: Record<string, AppConfig> = {}): InstalledSummary[] {
  const byKey = new Map<string, InstalledSummary>();
  for (const i of installs) {
    const entry = byKey.get(i.key) ?? { key: i.key, versions: [] };
    if (!entry.versions.includes(i.version)) entry.versions.push(i.version);
    byKey.set(i.key, entry);
  }
  for (const key of Object.keys(apps)) byKey.set(key, { ...(byKey.get(key) ?? { key, versions: [] }), configured: true });
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * The Photoshop or Premiere panel a launch waited for (ADR-0056). Deck installs it; the agent asks Deck over the child
 * channel and starts the program when Deck answers or the wait runs out:
 * - `installed`: the panel is installed and current;
 * - `failed`: Deck could not install it (`message` says why);
 * - `manual`: Creative Cloud must install it after one confirmation (no installer agent on this computer);
 * - `unsupported`: no Creative Cloud installer on this system, or Deck does not install panels (a development run);
 * - `timeout`: still installing when the wait ran out; the program starts, Deck finishes the install for the next start.
 */
export interface PanelOutcome {
  status: "installed" | "failed" | "manual" | "unsupported" | "timeout";
  version: string | null;
  message: string | null;
}

/** How long a launch waits for Deck to install a missing or outdated panel before it starts the program anyway. */
export const PANEL_WAIT_MS = 20_000;
/** Kept free before a web command's deadline, so the program still starts in time after the wait (ADR-0050). */
export const PANEL_MARGIN_MS = 2_000;

/**
 * Deck's answer to a panel request, as a launch reports it. `reply` is the shell's reply (child.ts `ShellReply`).
 * @param waitedMs how long the launch was willing to wait, for the timeout message
 */
export function panelOutcome(reply: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }, waitedMs: number): PanelOutcome {
  const seconds = Math.round(waitedMs / 1000);
  if (!reply.ok) {
    if (reply.error.code === "timeout") return { status: "timeout", version: null, message: `the Coreline panel was still being installed after ${seconds} s; the program started without it and Coreline Deck finishes the install for the next start` };
    if (reply.error.code === "unsupported") return { status: "unsupported", version: null, message: null };
    return { status: "failed", version: null, message: reply.error.message };
  }
  const r = (reply.result ?? {}) as { status?: unknown; version?: unknown; message?: unknown };
  const version = typeof r.version === "string" ? r.version : null;
  const message = typeof r.message === "string" && r.message ? r.message : null;
  if (r.status === "installed" || r.status === "manual" || r.status === "unsupported") return { status: r.status, version, message };
  return { status: "failed", version, message: message ?? "Coreline Deck did not install the panel" };
}

/** The answer to a command from the web (ADR-0050), sent back as `command_result`. */
export type CommandResult = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

/** Command kinds this agent runs (ADR-0050). The server sends no others. */
export const COMMAND_KINDS = ["launch", "set_context"];
/** Optional abilities this agent declares with its presence (ADR-0052): `launch_entity` takes `args.entity`. */
export const DECK_FEATURES = ["launch_entity"];

export interface LocalApi {
  server: Server;
  /** Pushes cache changes to every open /events stream. */
  publish(change: { records: CachedRecord[]; removed: Array<{ view: string; id: number }> }): void;
  /** Runs a command from the web client through the same code as POST /launch and PUT /context. */
  runCommand(kind: string, args: unknown, deadline?: number): Promise<CommandResult>;
  /** Scans for installed software now (also reported to `onInstalls`). */
  scan(): Promise<Install[]>;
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
  /** Software detection options (tests point it at a fake file tree). */
  scan?: Partial<ScanOptions>;
  /** Active task file. The agent puts it in the signed-in user's data folder (ADR-0033). Default: ~/.coreline/context.json. */
  contextPath?: string;
  /** Called after `POST /shutdown` has been answered. Without it the route does not exist. */
  onShutdown?: () => void;
  /** Hash of the server and user whose data this agent serves (data-dir.ts), reported by GET /status. */
  owner?: string;
  /** Clock of the connected-programs registry (tests move it to expire entries). */
  now?: () => number;
  /** The integrations folder Deck ships (ADR-0052); null or absent: launches add no plugins. */
  pluginsDir?: string | null;
  /** Called after every software scan, for the Deck's presence (ADR-0052). */
  onInstalls?: (installs: Install[]) => void;
  /**
   * Asks Deck to install or update the Coreline panel of a UXP host (Photoshop, Premiere) before a launch starts it
   * (ADR-0056): resolves when Deck answers or after `timeoutMs`. Absent (no Deck, or one that does not install panels):
   * launches do not wait.
   */
  ensurePanel?: (app: string, project: number, timeoutMs: number) => Promise<PanelOutcome>;
}): Promise<LocalApi> {
  const expected = Buffer.from(opts.token);
  const streams = new Set<ServerResponse>();
  /** Writes one server-sent event to every open /events stream. */
  const emit = (event: string, body: unknown) => {
    const data = `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`;
    for (const s of streams) s.write(data);
  };
  // Programs connected on this workstation (ADR-0047). Changes go to /events, so Deck's window follows them live.
  const programs = new ProgramRegistry({ ...(opts.now ? { now: opts.now } : {}), onChange: (change) => emit("programs", change) });
  // Only a path: the config folder is moved by the entry point (main.ts), not by a library call.
  const contextPath = opts.contextPath ?? join(homedir(), CONFIG_DIR, "context.json");
  /** GET /api/schema per asked language ("" = the server's choice for this key), until a schema event (ADR-0121). */
  const schemaDocs = new Map<string, SchemaDocument>();
  let schemaGeneration = 0;
  /**
   * The account's interface language when the sync socket cannot say it (ADR-0121): read from GET /api/auth/me, kept for
   * LANGUAGE_TTL_MS, and while offline. Also updated by the socket's language changes.
   */
  let accountLanguage: { language: UiLanguage | null; at: number } | null = null;
  let languageAsk: Promise<UiLanguage | null> | null = null;
  const clock = opts.now ?? Date.now;
  /**
   * Tasks the web opened that no view of the agent holds (ADR-0050). Kept in memory only, read fresh from the server on
   * every command, and dropped on a schema event: sync does not follow them, so they never go into the cache.
   */
  const extra = new Map<string, CachedRecord>();
  const recordOf = (type: string, id: number) => opts.cache.getRecord(type, id) ?? extra.get(`${type}:${id}`) ?? null;
  /** The project a record belongs to: its `project` link, or itself for a project. Undefined for neither. */
  const projectOf = (record: CachedRecord): number | undefined => {
    if (record.type === "project") return record.id;
    const id = (record.fields.project as { id?: unknown } | null | undefined)?.id;
    return Number.isInteger(id) ? (id as number) : undefined;
  };
  const dropSchema = opts.sync.whenSchema(() => {
    extra.clear();
    schemaDocs.clear();
    schemaGeneration++;
    emit("schema", {});
  });
  // The account language changed (ADR-0120): the copy read without a language holds names in the old one (copies
  // asked for one language stay valid). Deck and the DCC panels hear it on /events and read the language again.
  const dropLanguage = opts.sync.whenLanguage((language) => {
    schemaDocs.delete("");
    schemaGeneration++;
    accountLanguage = { language: uiLanguageOf(language), at: clock() };
    emit("schema", { language });
  });
  // A project's pipeline configuration changed (ADR-0052): its software is read again on the next ask, and Deck's
  // window is told, so it shows the new list without polling. Null is the studio configuration, under every project.
  const dropPipeline = opts.sync.whenPipeline((project) => {
    pipelineGeneration++;
    if (project === null) projectSoftware.clear();
    else projectSoftware.delete(project);
    // Its install locations may have changed too: the next ask scans with them again.
    if (project === null) scanned?.projects.clear();
    else scanned?.projects.delete(project);
    emit("software", { project });
  });

  const server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      route(req, res, reply);
    } catch (e) {
      // A malformed escape such as /meta/%E0%A4%A is the caller's mistake; nothing here may stop the process.
      if (res.headersSent) return void res.end();
      if (e instanceof URIError) return reply(400, { error: "malformed path" });
      reply(500, { error: (e as Error).message });
    }
  });

  function route(req: IncomingMessage, res: ServerResponse, reply: (status: number, body: unknown) => void): void {
    // Web pages may call localhost too: refuse anything a browser sends, and names other than loopback (DNS rebinding).
    if (req.headers.origin) return reply(403, { error: "browser requests are not allowed" });
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") return reply(403, { error: "unexpected host" });
    const given = Buffer.from(String(req.headers[TOKEN_HEADER] ?? req.headers[LEGACY_TOKEN_HEADER] ?? ""));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(401, { error: "missing or wrong agent token" });

    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname.split("/").filter(Boolean);
    if (req.method === "POST" && path[0] === "shutdown" && path.length === 1 && opts.onShutdown) {
      // The window stops the agent on sign-out or a user switch, also one it did not start (ADR-0033).
      res.once("finish", () => setImmediate(() => opts.onShutdown?.()));
      return reply(202, { stopping: true });
    }
    if (req.method === "POST" && path[0] === "launch" && path.length === 1) return launch(req, reply);
    if (req.method === "GET" && path[0] === "plugins" && path.length === 1) {
      const q = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      return void pluginsOf(q.get("program"), q.get("project")).then(
        (r) => reply(r.status, r.body),
        (e) => (e instanceof ServerError ? reply(e.status, e.body) : reply(500, { error: (e as Error).message })),
      );
    }
    if (req.method === "GET" && path[0] === "software" && path.length === 1) {
      const q = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      return void software(q.get("project") ? Number(q.get("project")) : null, q.get("rescan") === "1").then(
        (r) => reply(200, r),
        (e) => (e instanceof ServerError ? reply(e.status, e.body) : reply(500, { error: (e as Error).message })),
      );
    }
    if (req.method === "POST" && path[0] === "update" && path.length === 1) return update(req, reply);
    if (req.method === "POST" && path.length === 1 && (path[0] === "folders" || path[0] === "workfile" || path[0] === "publish")) return onDisk(path[0], req, reply);
    if (req.method === "GET" && path[0] === "meta" && path.length === 2) {
      const asked = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("language");
      const language = asked === null || asked === "" ? null : uiLanguageOf(asked);
      if (asked && !language) return reply(400, { error: "unknown language" });
      return void meta(decodeURIComponent(path[1]!), language).then(
        (r) => reply(r.status, r.body),
        (e) => (e instanceof ServerError ? reply(e.status, e.body) : reply(500, { error: (e as Error).message })),
      );
    }
    if (req.method === "GET" && path[0] === "language" && path.length === 1) {
      return void languageOfAccount().then(
        (language) => reply(200, { language }),
        (e) => (e instanceof ServerError ? reply(e.status, e.body) : reply(503, { error: `the server is not reachable: ${(e as Error).message}` })),
      );
    }
    if ((req.method === "GET" || req.method === "PUT") && path[0] === "context" && path.length === 1) return contextRoute(req, reply);
    if (path[0] === "programs" && path.length === 1 && req.method === "POST") return registerProgram(req, reply);
    if (path[0] === "programs" && path.length === 2 && req.method === "DELETE") {
      return reply(200, { removed: programs.remove(decodeURIComponent(path[1]!)) });
    }
    if (req.method !== "GET") return reply(405, { error: "method not allowed" });

    if (path[0] === "status" && path.length === 1) {
      return reply(200, {
        connected: opts.sync.connected,
        // The account's own language choice (ADR-0120): null for none, absent until the server said.
        ...(opts.sync.language !== undefined ? { language: opts.sync.language } : {}),
        seq: opts.cache.seq,
        lastError: opts.sync.lastError,
        apps: Object.keys(opts.apps ?? {}),
        version: AGENT_VERSION,
        owner: opts.owner ?? null,
        // Where launched programs load the Coreline plugins from (ADR-0052); null: no plugins are added.
        pluginsDir: opts.pluginsDir ?? null,
      });
    }
    if (path[0] === "programs" && path.length === 1) return reply(200, { programs: programs.list(), heartbeatMs: HEARTBEAT_MS, expiresMs: EXPIRE_MS });
    if (path[0] === "records" && path.length === 3) {
      const record = recordOf(decodeURIComponent(path[1]!), Number(path[2]));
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
  }

  /** Folders, work files, and publishes on this machine, with paths from the server's pipeline configuration. */
  function onDisk(action: string, req: IncomingMessage, reply: (status: number, body: unknown) => void): void {
    let raw = "";
    req.on("data", (d) => (raw = (raw + d).slice(0, 65_536)));
    req.on("end", async () => {
      if (!opts.call) return reply(503, { error: "the agent has no server connection configured" });
      let b: { type?: unknown; id?: unknown; project?: unknown; template?: unknown; values?: unknown; file?: unknown; description?: unknown; latest?: unknown };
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
        if (action === "workfile") {
          const work = { ...target, template: b.template, values };
          if (b.latest === true) return reply(200, await latestWorkFile(opts.call, work));
          return reply(200, await nextWorkFile(opts.call, work));
        }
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

  function acceptJson(req: IncomingMessage, limit: number, reply: (status: number, body: unknown) => void, run: (body: Record<string, unknown>) => Promise<void>): void {
    let raw = "";
    req.on("data", (d) => (raw = (raw + d).slice(0, limit)));
    req.on("end", () => {
      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw || "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return reply(400, { error: "body must be JSON" });
        body = parsed as Record<string, unknown>;
      } catch {
        return reply(400, { error: "body must be JSON" });
      }
      run(body).catch((e: unknown) => (e instanceof ServerError ? reply(e.status, e.body) : reply(500, { error: (e as Error).message })));
    });
  }

  /**
   * One record update. The cache is not written here: sync applies the server's change when it arrives.
   * A 409 is the server's body, including `error.current`.
   */
  function update(req: IncomingMessage, reply: (status: number, body: unknown) => void): void {
    acceptJson(req, 65_536, reply, async (b) => {
      if (!opts.call) return reply(503, { error: "the agent has no server connection configured" });
      if (typeof b.type !== "string" || !Number.isInteger(b.id) || !Number.isInteger(b.version) || !b.fields || typeof b.fields !== "object" || Array.isArray(b.fields))
        return reply(400, { error: "type, id, version, and fields are required" });
      const data = (await opts.call("POST", "/api/batch", { ops: [{ op: "update", type: b.type, id: b.id, version: b.version, fields: b.fields }] })) as { records?: unknown[] };
      const record = data.records?.[0];
      if (!record) return reply(500, { error: "the server returned no record" });
      reply(200, record);
    });
  }

  /**
   * Panel fields for one entity type, from the permission-filtered schema, cached until a schema event. With a language,
   * names are in that language (ADR-0119, ADR-0121); without, the server resolves the account's.
   */
  async function meta(type: string, language: UiLanguage | null): Promise<{ status: number; body: unknown }> {
    if (!opts.call) return { status: 503, body: { error: "the agent has no server connection configured" } };
    const key = language ?? "";
    let doc = schemaDocs.get(key);
    if (!doc) {
      const generation = schemaGeneration;
      const fetched = (await opts.call("GET", language ? `/api/schema?language=${language}` : "/api/schema")) as SchemaDocument;
      // A schema event during this fetch dropped the cache. Do not put the pre-event body back.
      if (schemaGeneration === generation) schemaDocs.set(key, fetched);
      doc = fetched;
    }
    const panel = panelMeta(doc, type);
    if (!panel) return { status: 404, body: { error: "unknown type" } };
    return { status: 200, body: panel };
  }

  /**
   * The signed-in account's interface language (`users.language`, null: none chosen), for the panels in integrated
   * software (ADR-0121). One source: the sync socket's `hello` and `language` messages (ADR-0120), pushed by the server
   * on every change. Before the first `hello` (offline start, or a server too old to send it), GET /api/auth/me at most
   * every LANGUAGE_TTL_MS, and the last answer while the server cannot be reached. One request at a time.
   */
  async function languageOfAccount(): Promise<UiLanguage | null> {
    if (opts.sync.language !== undefined) return uiLanguageOf(opts.sync.language);
    if (accountLanguage && clock() - accountLanguage.at < LANGUAGE_TTL_MS) return accountLanguage.language;
    if (!opts.call) {
      if (accountLanguage) return accountLanguage.language;
      throw new ServerError(503, { error: "the agent has no server connection configured" });
    }
    languageAsk ??= (async () => {
      try {
        const me = (await opts.call!("GET", "/api/auth/me")) as { user?: { language?: unknown } } | null;
        const language = uiLanguageOf(me?.user?.language);
        accountLanguage = { language, at: clock() };
        return language;
      } catch (e) {
        if (accountLanguage) return accountLanguage.language;
        throw e;
      } finally {
        languageAsk = null;
      }
    })();
    return languageAsk;
  }

  /**
   * A plugin registers its program, or repeats the call as its heartbeat (ADR-0047). The project comes from the task's
   * cached record when the cache has it, so plugins need not know it; otherwise the project the plugin sent is kept.
   */
  function registerProgram(req: IncomingMessage, reply: (status: number, body: unknown) => void): void {
    acceptJson(req, 4096, reply, async (b) => {
      const input = parseProgram(b);
      if (typeof input === "string") return reply(400, { error: input });
      if (input.task) {
        const project = (opts.cache.getRecord(input.task.type, input.task.id)?.fields.project as { id?: unknown } | undefined)?.id;
        if (Number.isInteger(project)) input.project = project as number;
      }
      try {
        reply(200, { program: programs.put(input), heartbeatMs: HEARTBEAT_MS, expiresMs: EXPIRE_MS });
      } catch (e) {
        if (e instanceof RegistryFull) return reply(503, { error: e.message });
        throw e;
      }
    });
  }

  /** Active task for this machine. Environment variables are not read and do not overwrite the file. */
  function contextRoute(req: IncomingMessage, reply: (status: number, body: unknown) => void): void {
    if (req.method === "GET") {
      readContext()
        .then((body) => reply(200, body))
        .catch((e: unknown) => reply(500, { error: (e as Error).message }));
      return;
    }
    acceptJson(req, 10_000, reply, async (b) => {
      if (typeof b.type !== "string" || b.type === "" || !Number.isInteger(b.id)) return reply(400, { error: "type and id are required" });
      reply(200, await saveContext(b.type, b.id as number));
    });
  }

  async function readContext(): Promise<{ type: string | null; id: number | null }> {
    let raw: string;
    try {
      raw = await readFile(contextPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { type: null, id: null };
      throw e;
    }
    const data = JSON.parse(raw) as { type?: unknown; id?: unknown };
    if (typeof data.type === "string" && Number.isInteger(data.id)) return { type: data.type, id: data.id as number };
    return { type: null, id: null };
  }

  // --- Software (ADR-0018) ------------------------------------------------------------------------

  let scanned: { at: number; installs: Install[]; projects: Set<number> } | null = null;
  /** Bumped by every pipeline notice, so a configuration fetched before one is not cached after it. */
  let pipelineGeneration = 0;
  const projectSoftware = new Map<number, { at: number; software: Record<string, SoftwareDef> }>();

  /**
   * The software a project uses, from its pipeline configuration (cached for a minute). The last answer is saved in
   * the cache, so programs still start with the project's variables while the server cannot be reached (ADR-0033).
   * A refusal from the server is passed on; only a failed connection falls back to the saved copy.
   */
  async function softwareOf(project: number): Promise<Record<string, SoftwareDef>> {
    const hit = projectSoftware.get(project);
    if (hit && Date.now() - hit.at < 60_000) return hit.software;
    if (!opts.call) throw new ServerError(503, { error: "the agent has no server connection configured" });
    const generation = pipelineGeneration;
    let e: { config: PipelineConfig };
    try {
      e = (await opts.call("GET", `/api/pipeline/projects/${project}/effective`)) as { config: PipelineConfig };
    } catch (error) {
      // A gateway error from a proxy in front of the server means the server is down, like a failed connection.
      if (error instanceof ServerError && ![502, 503, 504].includes(error.status)) throw error;
      const saved = opts.cache.getSaved<Record<string, SoftwareDef>>(`software:${project}`);
      if (saved) return saved;
      throw new Unreachable({ error: `cannot reach the server, and no software configuration of project ${project} is saved on this computer` });
    }
    const software = e.config.software ?? {};
    // A notice arrived while this was in flight: answer with it, but do not keep a copy that may be older.
    if (generation !== pipelineGeneration) return software;
    projectSoftware.set(project, { at: Date.now(), software });
    opts.cache.putSaved(`software:${project}`, software);
    return software;
  }

  /** Installed programs (scanned at most every 10 minutes unless asked), with studio locations of known projects. */
  async function installs(rescan: boolean): Promise<Install[]> {
    if (!scanned || rescan || Date.now() - scanned.at > 600_000) {
      const extra: Record<string, SoftwareDef> = {};
      for (const { software } of projectSoftware.values()) for (const [k, v] of Object.entries(software)) if (v.paths) extra[k] = { ...extra[k], ...v, paths: { ...extra[k]?.paths, ...v.paths } };
      scanned = { at: Date.now(), installs: await scanSoftware({ os: currentOs(), ...opts.scan, extra: { ...extra, ...opts.scan?.extra } }), projects: new Set(projectSoftware.keys()) };
      opts.onInstalls?.(scanned.installs);
    }
    return scanned.installs;
  }

  /** Everything installed, or, for a project, each program it uses with the installed versions it allows. */
  async function software(project: number | null, rescan: boolean): Promise<unknown> {
    if (project === null) return { installed: await installs(rescan) };
    const used = await softwareOf(project);
    // A project with its own install locations is scanned with them the first time it is asked about.
    const all = await installs(rescan || (Object.values(used).some((u) => u.paths) && !scanned?.projects.has(project)));
    return {
      project,
      software: Object.entries(used).map(([key, def]) => {
        const mine = all.filter((i) => i.key === key);
        const configured = Boolean(opts.apps?.[key]);
        return {
          key,
          label: def.label ?? mine[0]?.label ?? key,
          icon: def.icon ?? mine[0]?.icon ?? key,
          versions: def.versions ?? [],
          args: def.args ?? [],
          env: def.env ?? {},
          installed: mine.map((i) => ({ version: i.version, path: i.path, allowed: versionAllowed(i.version, def.versions) })),
          // A path set in the agent config can start even when the catalog found nothing.
          configured,
          available: configured || mine.some((i) => versionAllowed(i.version, def.versions)),
          // Plugins the project enables for this software and how each gets into the program (ADR-0052).
          plugins: pluginStatuses(key, def, opts.pluginsDir ?? null),
        };
      }),
    };
  }

  /** The project each program was last started in by this agent (ADR-0056): the panels ask which project they serve. */
  const launched = new Map<string, { project: number | null; at: string }>();

  /**
   * The plugins a project enables for a program (ADR-0056), for a panel that is installed for every project and must
   * tell the artist when Coreline is switched off for the one at hand. Without `project`: the project this agent last
   * started the program in. `used` is false when the project does not list the program; `plugins` is then null.
   */
  async function pluginsOf(program: string | null, projectParam: string | null): Promise<Outcome> {
    if (!program) return { status: 400, body: { error: "program is required" } };
    let project: number | null = null;
    let source: "request" | "launch" | null = null;
    if (projectParam !== null && projectParam !== "") {
      project = Number(projectParam);
      if (!Number.isInteger(project)) return { status: 400, body: { error: "project must be an id" } };
      source = "request";
    } else {
      const last = launched.get(program);
      if (last && last.project !== null) {
        project = last.project;
        source = "launch";
      }
    }
    if (project === null) return { status: 200, body: { program, project: null, source: null, used: false, plugins: null } };
    const def = (await softwareOf(project))[program];
    return { status: 200, body: { program, project, source, used: def !== undefined, plugins: def !== undefined ? enabledPlugins(program, def) : null } };
  }

  /**
   * Waits for Deck to install the panel of a UXP host the project enables Coreline for (ADR-0056), at most
   * PANEL_WAIT_MS and never past a web command's deadline. Null when nothing was waited for.
   */
  async function panelFor(app: string, project: number | null, plugins: PluginStatus[], deadline: number): Promise<PanelOutcome | null> {
    if (!opts.ensurePanel || project === null) return null;
    // `manual` is how the agent sees a UXP panel: the launch cannot load it, Deck installs it.
    if (!plugins.some((p) => p.key === CORELINE_PLUGIN && p.loading === "manual")) return null;
    const limit = Math.min(PANEL_WAIT_MS, deadline - Date.now() - PANEL_MARGIN_MS);
    if (limit <= 0) return { status: "timeout", version: null, message: "no time was left to install the Coreline panel; the program started without it" };
    try {
      return await opts.ensurePanel(app, project, limit);
    } catch (e) {
      return { status: "failed", version: null, message: (e as Error).message };
    }
  }

  /**
   * Starts a program in a project's or a task's context. Programs listed under "apps" in the agent config start as
   * configured; others are found on this machine and must be used by the project, in an allowed version.
   * The HTTP route and the web's `launch` command (ADR-0050) both run this; `code` names the refusal for the web.
   */
  async function startProgram(body: LaunchInput, deadline = Infinity): Promise<Outcome> {
    if (typeof body.app !== "string") return { status: 400, body: { error: "app is required" }, code: "program_required" };
    if (body.task && body.entity) return { status: 400, body: { error: "give task or entity, not both" }, code: "invalid" };
    const task = body.task?.type && Number.isInteger(body.task.id) ? recordOf(body.task.type, body.task.id!) : null;
    if (body.task && !task) return { status: 404, body: { error: "the task is not in the local cache" }, code: "task_not_found" };
    const entity = body.entity?.type && Number.isInteger(body.entity.id) ? recordOf(body.entity.type, body.entity.id!) : null;
    if (body.entity && !entity) return { status: 404, body: { error: "the record is not in the local cache" }, code: "task_not_found" };
    const context = task ?? entity;
    const contextProject = context ? projectOf(context) : undefined;
    // A record other than a task is opened in its project's software, so it needs one. A task whose project the
    // reader cannot see starts without a project, as before.
    if (entity && contextProject === undefined) return { status: 400, body: { error: `${entity.type} ${entity.id} belongs to no project` }, code: "not_in_project" };
    if (body.project !== undefined && contextProject !== undefined && body.project !== contextProject) return { status: 400, body: { error: `the ${task ? "task" : "record"} belongs to another project` }, code: "invalid" };
    const project = contextProject ?? (Number.isInteger(body.project) ? body.project! : null);

    let executable: string;
    let args: string[] = [];
    let extraEnv: Record<string, string> = {};
    let version: string | null = null;
    let def: SoftwareDef | undefined;
    const configured = opts.apps?.[body.app];
    try {
      // Project variables (software.env) apply even when the executable path comes from the agent config.
      // No server call is configured in some tests; those launches keep working without project variables.
      // A program set in the agent config also starts when the server is unreachable and nothing is saved yet,
      // as it did before projects had software: without project variables.
      if (project !== null && opts.call) {
        try {
          def = (await softwareOf(project))[body.app];
        } catch (error) {
          if (!configured || !(error instanceof Unreachable)) throw error;
        }
      }
      extraEnv = def?.env ?? {};
      if (configured) {
        executable = configured.path;
        args = configured.args ?? def?.args ?? [];
      } else {
        if (project !== null && !def) return { status: 400, body: { error: `${body.app} is not used in project ${project}` }, code: "not_in_project" };
        let install = pickInstall(await installs(def?.paths !== undefined && !scanned?.projects.has(project!)), body.app, def, body.version);
        // A program installed since the last scan is found on a fresh one.
        install ??= pickInstall(await installs(true), body.app, def, body.version);
        if (!install) return { status: 404, body: { error: `no allowed ${body.app}${body.version ? ` ${body.version}` : ""} is installed on this machine` }, code: "not_installed" };
        executable = install.path;
        version = install.version;
        args = def?.args ?? [];
      }
    } catch (e) {
      if (e instanceof Unreachable) return { status: e.status, body: e.body, code: "unreachable" };
      if (e instanceof ServerError) return { status: e.status, body: e.body, code: "failed" };
      return { status: 500, body: { error: (e as Error).message }, code: "failed" };
    }
    // The child gets everything it needs to talk to the agent and to know its context. Each variable is set under
    // its CUETRACK_ name too, for plugins and studio scripts from before the rename (ADR-0035).
    // CORELINE_ENTITY_* name the record the program opens for (a task too); CORELINE_TASK_* only a task.
    const base = {
      ...process.env,
      ...extraEnv,
      ...envPair("AGENT_URL", opts.selfUrl ?? `http://127.0.0.1:${(server.address() as { port: number }).port}`),
      ...envPair("AGENT_TOKEN", opts.token),
      ...(task ? { ...envPair("TASK_TYPE", task.type), ...envPair("TASK_ID", String(task.id)) } : {}),
      ...(context ? { ...envPair("ENTITY_TYPE", context.type), ...envPair("ENTITY_ID", String(context.id)) } : {}),
      ...(project !== null ? envPair("PROJECT_ID", String(project)) : {}),
    };
    // Plugins the project enables (ADR-0052): prepended to the studio's search paths, arguments before the project's.
    // Without a project, or without its configuration of this program (offline with nothing saved, a program only in
    // the agent config), nothing says they are enabled, so nothing is added.
    const plugins: { env: Record<string, string | undefined>; args: string[]; plugins: PluginStatus[] } =
      project !== null && def !== undefined ? launchPlugins({ softwareKey: body.app, entry: def, pluginsDir: opts.pluginsDir ?? null, os: currentOs(), base }) : { env: base, args: [], plugins: [] };
    // A Photoshop or Premiere panel that is missing or outdated is installed first (ADR-0056), within a time limit.
    const panel = await panelFor(body.app, project, plugins.plugins, deadline);
    if (Date.now() > deadline) return { status: 504, body: { error: "too late: the server stopped waiting, so nothing was started" }, code: "timeout" };
    try {
      const child = spawn(executable, [...plugins.args, ...args], { env: plugins.env, detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
      launched.set(body.app, { project, at: new Date().toISOString() });
      return {
        status: 202,
        body: {
          pid: child.pid ?? null,
          app: body.app,
          version,
          path: executable,
          project,
          task: task ? { type: task.type, id: task.id } : null,
          entity: context ? { type: context.type, id: context.id } : null,
          plugins: plugins.plugins,
          ...(panel ? { panel } : {}),
        },
      };
    } catch (e) {
      return { status: 500, body: { error: `could not start ${body.app}: ${(e as Error).message}` }, code: "failed" };
    }
  }

  function launch(req: IncomingMessage, reply: (status: number, body: unknown) => void): void {
    let raw = "";
    req.on("data", (d) => (raw = (raw + d).slice(0, 10_000)));
    req.on("end", async () => {
      let body: LaunchInput;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return reply(400, { error: "body must be JSON" });
      }
      startProgram(body).then(
        (outcome) => reply(outcome.status, outcome.body),
        (e: unknown) => reply(500, { error: (e as Error).message }),
      );
    });
  }

  /** Writes the active task and tells /events (plugins and Deck's window follow it). */
  async function saveContext(type: string, id: number): Promise<{ type: string; id: number }> {
    const saved = { type, id };
    await writeFile(contextPath, JSON.stringify(saved, null, 2), { mode: 0o600 });
    await chmod(contextPath, 0o600);
    emit("context", saved);
    return saved;
  }

  // --- Commands from the web client through the server (ADR-0050) --------------------------------------------

  /**
   * The task (or other record) a command names, read fresh from the server with the agent's key (the same user), so its
   * project and fields are current and a record the person no longer sees is refused. Offline, the cached copy serves.
   */
  async function freshRecord(task: { type: string; id: number }): Promise<CachedRecord | null> {
    const cached = opts.cache.getRecord(task.type, task.id);
    if (!opts.call) return cached;
    let record: CachedRecord;
    try {
      record = (await opts.call("GET", `/api/records/${encodeURIComponent(task.type)}/${task.id}`)) as CachedRecord;
    } catch (e) {
      if (e instanceof ServerError && (e.status === 404 || e.status === 403)) {
        extra.delete(`${task.type}:${task.id}`);
        return null;
      }
      // A failed connection, or a proxy saying the server is down: the copy this computer has.
      if (!(e instanceof ServerError) || [502, 503, 504].includes(e.status)) return cached ?? extra.get(`${task.type}:${task.id}`) ?? null;
      throw e;
    }
    const fresh = { type: record.type, id: record.id, version: record.version, fields: record.fields };
    // A record a view holds is refreshed in the cache (an older version never wins); any other stays in memory.
    if (cached) opts.cache.putRecords([fresh]);
    else extra.set(`${task.type}:${task.id}`, fresh);
    return fresh;
  }

  const runCommand: LocalApi["runCommand"] = async (kind, input, deadline = Infinity) => {
    const fail = (code: string, message: string): CommandResult => ({ ok: false, error: { code, message } });
    const args = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    const isRef = (v: unknown): v is { type: string; id: number } => {
      const r = v as { type?: unknown; id?: unknown } | null | undefined;
      return typeof r?.type === "string" && r.type !== "" && Number.isInteger(r.id);
    };
    // `task` is the task to work on; `entity` any other record of a project (ADR-0052), for `launch` only.
    const asEntity = kind === "launch" && args.task === undefined && args.entity !== undefined;
    const given = asEntity ? args.entity : args.task;
    if (!isRef(given)) return fail("invalid", asEntity ? "entity { type, id } is required" : "task { type, id } is required");
    const ref = { type: given.type, id: given.id };
    try {
      if (kind === "set_context") return { ok: true, result: await saveContext(ref.type, ref.id) };
      if (kind !== "launch") return fail("unknown_command", `this Coreline Deck does not know the command "${kind}"; update it`);
      if (args.task !== undefined && args.entity !== undefined) return fail("invalid", "give task or entity, not both");
      const record = await freshRecord(ref);
      if (!record) return fail("task_not_found", `${ref.type} ${ref.id} is not available to this Coreline Deck`);
      let app = typeof args.program === "string" ? args.program : undefined;
      if (app === undefined) {
        // Without a program: the project's only program that can start here.
        const project = projectOf(record);
        const list = project !== undefined ? ((await software(project, false)) as { software: Array<{ key: string; available: boolean }> }).software.filter((s) => s.available) : [];
        if (list.length !== 1) return fail("program_required", "choose the program to open");
        app = list[0]!.key;
      }
      const outcome = await startProgram({ app, ...(asEntity ? { entity: ref } : { task: ref }), ...(typeof args.version === "string" ? { version: args.version } : {}) }, deadline);
      if (outcome.status < 300) return { ok: true, result: outcome.body };
      const body = outcome.body as { error?: unknown } | null;
      const message = typeof body?.error === "string" ? body.error : typeof (body?.error as { message?: unknown })?.message === "string" ? (body!.error as { message: string }).message : `HTTP ${outcome.status}`;
      return fail(outcome.code ?? "failed", message);
    } catch (e) {
      if (e instanceof Unreachable) return fail("unreachable", "Coreline Deck cannot reach the server");
      if (e instanceof ServerError) return fail(e.status === 404 ? "task_not_found" : "failed", e.message);
      return fail("failed", (e as Error).message);
    }
  };

  const publish: LocalApi["publish"] = (change) => emit("change", change);
  // Keeps idle streams open through proxies and lets clients notice a dead agent. Also expires silent programs, so
  // their removal reaches /events without anyone asking for the list.
  const ping = setInterval(() => {
    for (const s of streams) s.write(": ping\n\n");
    programs.sweep();
  }, HEARTBEAT_MS);
  ping.unref();

  return new Promise((resolve) =>
    server.listen(opts.port, "127.0.0.1", () =>
      resolve({
        server,
        publish,
        runCommand,
        scan: () => installs(true),
        close: () =>
          new Promise<void>((done) => {
            clearInterval(ping);
            dropSchema();
            dropLanguage();
            dropPipeline();
            for (const s of streams) s.end();
            server.close(() => done());
          }),
      }),
    ),
  );
}
