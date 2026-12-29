/**
 * Localhost agent client for UXP panels (ADR-0032). Same routes as coreline_common/client.py.
 * No npm dependency. `discoverFromEnvAndFile` does not touch disk.
 */

import { text } from "./strings.js";

export const TOKEN_HEADER = "X-Coreline-Agent-Token";
// Sent too, with the same token, while agents from before the rename (ADR-0035) may still run: they read only this one.
export const LEGACY_TOKEN_HEADER = "X-Cuetrack-Agent-Token";
const DEFAULT_URL = "http://127.0.0.1:7801";
// The agent's config folder, then the one from before the rename (ADR-0035), for an agent not updated yet.
const AGENT_DIRS = [".coreline", ".cuetrack"];

/**
 * `CORELINE_<name>`, or the deprecated `CUETRACK_<name>` when the new one is unset (ADR-0035). Strings only.
 * Programs started by an older agent have only the old names.
 */
export function envVar(env, name) {
  const source = env && typeof env === "object" ? env : {};
  for (const key of [`CORELINE_${name}`, `CUETRACK_${name}`]) {
    if (Object.prototype.hasOwnProperty.call(source, key) && typeof source[key] === "string") return source[key];
  }
  return undefined;
}

// Short calls read the agent's cache. File calls (work files, publish) copy or
// create files, possibly on network storage, and get a long timeout.
export const DEFAULT_TIMEOUT_MS = 5000;
export const FILE_TIMEOUT_MS = 900000;

/**
 * A failed agent call. `code` and `params` are the strings.js id, when this client wrote the message.
 * `status` is the agent's HTTP status when it answered with an error, else null.
 */
export class AgentError extends Error {
  constructor(message, code = null, params = {}, status = null) {
    super(message);
    this.name = "AgentError";
    this.code = code;
    this.params = params;
    this.status = status;
  }
}

/** The agent did not answer in time. For a file call it may still be working. */
export class AgentTimeoutError extends AgentError {
  constructor(message, code, params) {
    super(message, code, params);
    this.name = "AgentTimeoutError";
  }
}

function agentError(code, params) {
  return new AgentError(text(code, params), code, params);
}

function isTimeout(err) {
  return Boolean(err) && (err.name === "TimeoutError" || err.name === "AbortError");
}

function asId(value) {
  if (typeof value === "boolean" || value == null || value === "") {
    throw new TypeError("expected an integer id");
  }
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n)) {
    throw new TypeError("expected an integer id");
  }
  return n;
}

/** @returns {{ url: string, method: string, headers: Record<string, string>, body: string | undefined }} */
export function buildRequest({ baseUrl, token, method, path, body }) {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  const hasBody = body !== undefined && body !== null;
  return {
    url: base + path,
    method,
    headers: {
      [TOKEN_HEADER]: token == null ? "" : String(token),
      [LEGACY_TOKEN_HEADER]: token == null ? "" : String(token),
      "Content-Type": "application/json",
    },
    body: hasBody ? JSON.stringify(body) : undefined,
  };
}

function parseAgentFile(fileText) {
  if (fileText == null || fileText === "") return { url: null, token: null };
  let data;
  try {
    data = JSON.parse(fileText);
  } catch {
    return { url: null, token: null };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { url: null, token: null };
  const port = Object.prototype.hasOwnProperty.call(data, "port") ? data.port : 7801;
  const url = typeof port === "number" && Number.isInteger(port) ? `http://127.0.0.1:${port}` : null;
  const token = typeof data.localToken === "string" ? data.localToken : null;
  return { url, token };
}

/**
 * Env wins per value. Missing url or token comes from `{ port, localToken }`
 * in `fileText`. Does not read the home directory.
 */
export function discoverFromEnvAndFile({ env, fileText } = {}) {
  const source = env && typeof env === "object" ? env : {};
  const rawUrl = envVar(source, "AGENT_URL");
  let url = rawUrl ? rawUrl.replace(/\/+$/, "") : null;
  let token = envVar(source, "AGENT_TOKEN") ?? null;
  if (url === null || token === null) {
    const file = parseAgentFile(fileText);
    if (url === null) url = file.url;
    if (token === null) token = file.token;
  }
  return { url: (url || DEFAULT_URL).replace(/\/+$/, ""), token: token || "" };
}

function readProcessEnv() {
  const env = globalThis.process && globalThis.process.env;
  return env && typeof env === "object" ? env : {};
}

function needsAgentFile(env) {
  return !envVar(env, "AGENT_URL") || envVar(env, "AGENT_TOKEN") === undefined;
}

function fileUrlFor(home, dir) {
  const slash = `${home}/${dir}/agent.json`.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(slash)) return `file:/${slash}`;
  if (slash.startsWith("/")) return `file:${slash}`;
  return slash;
}

async function readAgentFileUxp() {
  const req = globalThis.require;
  if (typeof req !== "function") return null;
  let fs;
  let home;
  try {
    fs = req("uxp").storage.localFileSystem;
    home = req("os").homedir();
  } catch {
    return null;
  }
  if (!fs || typeof fs.getEntryWithUrl !== "function" || typeof home !== "string" || !home) return null;
  const sep = home.includes("\\") ? "\\" : "/";
  const base = home.replace(/[\\/]+$/, "");
  const urls = AGENT_DIRS.flatMap((dir) => [`${base}${sep}${dir}${sep}agent.json`, fileUrlFor(home, dir)]);
  for (const url of urls) {
    try {
      const entry = await fs.getEntryWithUrl(url);
      return await entry.read();
    } catch {
      // Try the next shape, then the old folder. A sandbox denial fails all and the caller falls back.
    }
  }
  return null;
}

function readAgentFileNode() {
  const proc = globalThis.process;
  if (!proc || !proc.versions || !proc.versions.node || typeof proc.getBuiltinModule !== "function") return null;
  try {
    const fs = proc.getBuiltinModule("fs");
    const os = proc.getBuiltinModule("os");
    const path = proc.getBuiltinModule("path");
    for (const dir of AGENT_DIRS) {
      const file = path.join(os.homedir(), dir, "agent.json");
      if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
    }
    return null;
  } catch {
    return null;
  }
}

async function readAgentFileText() {
  const fromUxp = await readAgentFileUxp();
  if (typeof fromUxp === "string") return fromUxp;
  return readAgentFileNode();
}

/**
 * `CORELINE_AGENT_URL` and `CORELINE_AGENT_TOKEN` (or their old CUETRACK_ names) win. Otherwise reads
 * `~/.coreline/agent.json`, else `~/.cuetrack/agent.json`, when the host allows it (UXP `fullAccess`, or Node).
 * Pass `{ env, fileText }` to skip the real home directory. Does not connect.
 */
export async function discover(options = {}) {
  const env = options.env ?? readProcessEnv();
  let fileText = null;
  if (Object.prototype.hasOwnProperty.call(options, "fileText")) {
    fileText = options.fileText;
  } else if (needsAgentFile(env)) {
    fileText = options.readFileText ? await options.readFileText() : await readAgentFileText();
  }
  return discoverFromEnvAndFile({ env, fileText });
}

function errorText(payload, text, response) {
  if (payload && typeof payload === "object" && Object.prototype.hasOwnProperty.call(payload, "error")) {
    let message = payload.error;
    if (message && typeof message === "object") {
      message = message.message != null ? message.message : String(message);
    }
    return message;
  }
  return text || response.statusText || String(response.status);
}

export class AgentClient {
  constructor(options = {}) {
    this.url = options.url == null ? null : String(options.url).replace(/\/+$/, "");
    this.token = options.token == null ? null : options.token;
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    this.fileTimeout = options.fileTimeout ?? FILE_TIMEOUT_MS;
    this._discover = options;
  }

  async ensure() {
    if (this.url != null && this.token != null) return;
    const found = await discover(this._discover);
    if (this.url == null) this.url = found.url;
    if (this.token == null) this.token = found.token;
  }

  async _json(method, path, body, { timeout, timeoutCode } = {}) {
    await this.ensure();
    const built = buildRequest({ baseUrl: this.url, token: this.token, method, path, body });
    const init = { method: built.method, headers: built.headers };
    if (built.body !== undefined) init.body = built.body;
    const limit = timeout ?? this.timeout;
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(limit);
    }
    const timedOut = () => {
      const code = timeoutCode || "error.timeout";
      const params = { path, seconds: Math.round(limit / 1000) };
      return new AgentTimeoutError(text(code, params), code, params);
    };
    let response;
    let raw;
    try {
      response = await fetch(built.url, init);
    } catch (err) {
      if (isTimeout(err)) throw timedOut();
      throw agentError("error.unreachable", { url: this.url, reason: err && err.message ? err.message : err });
    }
    try {
      raw = await response.text();
    } catch (err) {
      if (isTimeout(err)) throw timedOut();
      throw err;
    }
    let payload = null;
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
    } else {
      payload = {};
    }
    if (!response.ok) {
      const params = { method, path, message: errorText(payload, raw, response) };
      throw new AgentError(text("error.http", params), "error.http", params, response.status);
    }
    return payload;
  }

  view(name) {
    return this._json("GET", `/views/${encodeURIComponent(String(name))}`);
  }

  record(entityType, recordId) {
    return this._json("GET", `/records/${encodeURIComponent(String(entityType))}/${asId(recordId)}`);
  }

  workfile(entityType, recordId, template, values = {}, latest = false) {
    const body = {
      type: entityType,
      id: asId(recordId),
      template,
      values: values || {},
    };
    if (latest) body.latest = true;
    return this._json("POST", "/workfile", body, { timeout: this.fileTimeout });
  }

  publish(entityType, recordId, template, file, values = {}, description) {
    const body = {
      type: entityType,
      id: asId(recordId),
      template,
      file,
      values: values || {},
    };
    if (description) body.description = description;
    // A timeout here means the agent may still finish the copy: the message says to check first.
    return this._json("POST", "/publish", body, { timeout: this.fileTimeout, timeoutCode: "error.timeout_publish" });
  }

  update(entityType, recordId, version, fields) {
    return this._json("POST", "/update", {
      type: entityType,
      id: asId(recordId),
      version: asId(version),
      fields,
    });
  }

  /** Panel fields for one entity type, with names in `language` when given (ADR-0121). */
  meta(entityType, language) {
    const query = language ? `?language=${encodeURIComponent(String(language))}` : "";
    return this._json("GET", `/meta/${encodeURIComponent(String(entityType))}${query}`);
  }

  /** The Coreline account's interface language: { language: "en" | "ru" | null } (ADR-0121). */
  language() {
    return this._json("GET", "/language");
  }

  context() {
    return this._json("GET", "/context");
  }

  setContext(entityType, recordId) {
    return this._json("PUT", "/context", { type: entityType, id: asId(recordId) });
  }

  /**
   * GET /plugins (ADR-0056): the plugins `project` enables for `program`, as `{ program, project, source, used,
   * plugins }`. Without `project`, the project the agent last started the program in (`project` null when none).
   */
  plugins(program, project = null) {
    const query = `program=${encodeURIComponent(String(program))}${project == null ? "" : `&project=${asId(project)}`}`;
    return this._json("GET", `/plugins?${query}`);
  }

  // Connected programs (ADR-0047). `Presence` calls these; panels do not.

  /** POST /programs: register this program or repeat it as the heartbeat. Answers { program, heartbeatMs, expiresMs }. */
  registerProgram(body) {
    return this._json("POST", "/programs", body);
  }

  /** DELETE /programs/:id when the program closes. */
  unregisterProgram(id) {
    return this._json("DELETE", `/programs/${encodeURIComponent(String(id))}`);
  }
}

// Connected programs (ADR-0047) ------------------------------------------------------------------

/** Used until the agent answers with its own heartbeatMs. */
export const HEARTBEAT_MS = 15000;
/** An agent answer outside this range is not followed. */
export const MIN_HEARTBEAT_MS = 1000;
export const MAX_HEARTBEAT_MS = 300000;
/** An agent without /programs (404) is asked again rarely, in case it is updated while the program runs. */
export const OLD_AGENT_MS = 300000;

function sessionId() {
  const crypto = globalThis.crypto;
  if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID().replace(/-/g, "");
  let id = "";
  for (let i = 0; i < 32; i++) id += Math.floor(Math.random() * 16).toString(16);
  return id;
}

/** Text of at most 64 characters without control characters, or null. */
function cleanVersion(value) {
  if (value == null) return null;
  const clean = String(value).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64);
  return clean || null;
}

/** { type, id } the agent accepts (a type of 1-64 characters, a positive integer id), or null. */
function cleanTask(task) {
  if (!task || typeof task !== "object") return null;
  const [type, id] = Array.isArray(task) ? task : [task.type, task.id];
  if (!type || typeof id === "boolean" || id == null || id === "") return null;
  const n = Number(id);
  const text = String(type);
  return Number.isInteger(n) && n > 0 && text === cleanVersion(text) ? { type: text, id: n } : null;
}

/**
 * Tells the local agent that this program is running, for Coreline Deck's list of connected programs (ADR-0047).
 * `start()` registers with POST /programs and repeats it at the interval the agent answers with; `setTask` sends a
 * changed task at once (pass it as a `Selection`'s `onChange`); `stop()` says goodbye with DELETE /programs/:id.
 * Nothing here throws into the panel or logs: an agent that is not running, or one from before ADR-0047 that answers
 * 404, only makes the next attempt wait.
 */
export class Presence {
  /**
   * @param {{ program: string, version?: string | null, client?: () => Promise<AgentClient> | AgentClient,
   *   pid?: number | null, project?: number | null, task?: unknown, minHeartbeatMs?: number }} options
   */
  constructor(options) {
    this.id = sessionId();
    this.program = options.program;
    this.version = cleanVersion(options.version);
    this.pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : null;
    // A client per call by default: the agent may start, or restart on another port, while the panel is open.
    this._client = options.client ?? (async () => new AgentClient(await discover()));
    this._project = Number.isInteger(options.project) && options.project > 0 ? options.project : null;
    this._task = cleanTask(options.task);
    this._interval = HEARTBEAT_MS;
    this._min = options.minHeartbeatMs ?? MIN_HEARTBEAT_MS;
    this._timer = null;
    this._running = null;
    this._again = false;
    this._started = false;
    this._stopped = false;
    /** The last answer: true registered, false refused or unreachable, null not asked yet. */
    this.registered = null;
    // Whether the agent ever accepted this session: then stop() says goodbye even after a failed heartbeat.
    this._known = false;
  }

  /** What POST /programs sends. The agent replaces the project with the task's when its cache has the task. */
  body() {
    const body = { id: this.id, program: this.program };
    if (this.pid) body.pid = this.pid;
    if (this.version) body.version = this.version;
    if (this._task) body.task = { ...this._task };
    if (this._project) body.project = this._project;
    return body;
  }

  /** Registers now and keeps the registration alive. Calling it again does nothing. */
  start() {
    if (this._started || this._stopped) return this;
    this._started = true;
    this._beat();
    return this;
  }

  /** The task the panel acts on: [type, id], { type, id }, or null. A change is sent at once. */
  setTask(task) {
    const next = cleanTask(task);
    if (next?.type === this._task?.type && next?.id === this._task?.id) return;
    this._task = next;
    if (this._started && !this._stopped) this._beat();
  }

  /** Says goodbye to the agent. Safe to call twice. */
  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    clearTimeout(this._timer);
    this._timer = null;
    // The last POST lands first, so it cannot register this program again after the goodbye.
    await this._running;
    if (!this._known) return;
    try {
      const client = await this._client();
      await client.unregisterProgram(this.id);
    } catch {
      // The entry expires on the agent.
    }
  }

  _beat() {
    clearTimeout(this._timer);
    this._timer = null;
    if (this._running) {
      // A change while a POST is on its way is sent right after it.
      this._again = true;
      return;
    }
    this._running = this._send().then((wait) => {
      this._running = null;
      if (this._stopped) return;
      if (this._again) {
        this._again = false;
        this._beat();
        return;
      }
      this._timer = setTimeout(() => this._beat(), wait);
    });
  }

  async _send() {
    try {
      const client = await this._client();
      const answer = await client.registerProgram(this.body());
      this.registered = true;
      this._known = true;
      const every = answer && answer.heartbeatMs;
      if (typeof every === "number" && Number.isFinite(every)) this._interval = Math.min(Math.max(every, this._min), MAX_HEARTBEAT_MS);
      return this._interval;
    } catch (error) {
      this.registered = false;
      return error instanceof AgentError && error.status === 404 ? OLD_AGENT_MS : this._interval;
    }
  }
}

/** Initial task: both env vars, else GET /context. Never writes the context file. */
export async function contextTask(client, env) {
  const source = env ?? readProcessEnv();
  const entityType = envVar(source, "TASK_TYPE");
  const recordId = envVar(source, "TASK_ID");
  if (entityType && recordId) return [entityType, asId(recordId)];
  const data = await client.context();
  if (data && typeof data === "object" && data.type && data.id != null) {
    return [data.type, asId(data.id)];
  }
  return null;
}
