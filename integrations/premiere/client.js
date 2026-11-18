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

/** A failed agent call. `code` and `params` are the strings.js id, when this client wrote the message. */
export class AgentError extends Error {
  constructor(message, code = null, params = {}) {
    super(message);
    this.name = "AgentError";
    this.code = code;
    this.params = params;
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
      throw agentError("error.http", { method, path, message: errorText(payload, raw, response) });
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

  meta(entityType) {
    return this._json("GET", `/meta/${encodeURIComponent(String(entityType))}`);
  }

  context() {
    return this._json("GET", "/context");
  }

  setContext(entityType, recordId) {
    return this._json("PUT", "/context", { type: entityType, id: asId(recordId) });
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
