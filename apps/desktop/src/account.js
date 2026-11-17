// Sign-in for the desktop launcher (ADR-0033). The password is sent once and never written.
// The stored credential is an API key in the agent config, the same file the agent and the plugins already use.

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Name of the API key the window creates. Reused for the same user so sign-in does not pile up keys. */
export const DESKTOP_KEY_NAME = "desktop";

/**
 * @param {string} [configPath]
 * @returns {string}
 */
export function defaultConfigPath(configPath) {
  return configPath ?? process.env.CUETRACK_AGENT_CONFIG ?? join(homedir(), ".cuetrack", "agent.json");
}

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Server origin, without a trailing path. The API lives at the root of the server.
 * @param {string} input
 */
export function normalizeServer(input) {
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new ApiError(400, "invalid", "server must be an http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ApiError(400, "invalid", "server must be an http(s) URL");
  return url.origin;
}

/**
 * @param {string} server
 * @param {string | null} token
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
export async function api(server, token, method, path, body) {
  /** @type {Response} */
  let res;
  try {
    res = await fetch(server + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (e) {
    throw new ApiError(0, "network", (e instanceof Error ? e.message : String(e)));
  }
  const text = await res.text();
  /** @type {any} */
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const code = typeof data?.error?.code === "string" ? data.error.code : "internal";
    const message = typeof data?.error?.message === "string" ? data.error.message : res.statusText;
    throw new ApiError(res.status, code, message);
  }
  return data;
}

/**
 * @param {string} server
 * @param {string} apiKey
 */
export async function whoami(server, apiKey) {
  return /** @type {{ user: { id: number, login: string, name: string } }} */ (await api(server, apiKey, "GET", "/api/auth/me"));
}

/**
 * Projects this user is a member of.
 * @param {string} server
 * @param {string} apiKey
 * @returns {Promise<Array<{ id: number, display: string | null }>>}
 */
export async function myProjects(server, apiKey) {
  const data = /** @type {{ projects: Array<{ id: number, display: string | null }> }} */ (await api(server, apiKey, "GET", "/api/me/projects"));
  return (data.projects ?? []).map((p) => ({ id: p.id, display: p.display ?? null }));
}

/**
 * Checks the password, stores an API key for this user, and drops the short-lived session.
 * A key already saved for the same user on this server is kept.
 * @param {string} serverInput
 * @param {string} login
 * @param {string} password
 * @param {{ server?: string, apiKey?: string, apiKeyId?: number | null, user?: { id: number } } | null} [previous]
 */
export async function openSession(serverInput, login, password, previous = null) {
  const server = normalizeServer(serverInput);
  const session = /** @type {{ token: string, user: { id: number, login: string, name: string } }} */ (
    await api(server, null, "POST", "/api/auth/login", { login, password, returnToken: true })
  );
  let apiKey = previous?.apiKey;
  let apiKeyId = previous?.apiKeyId;
  let reuse = previous?.server === server && previous?.user?.id === session.user.id && typeof apiKey === "string" && Number.isInteger(apiKeyId);
  if (reuse && apiKey) {
    try {
      const me = await whoami(server, apiKey);
      reuse = me.user.id === session.user.id;
    } catch {
      reuse = false;
    }
  }
  if (!reuse) {
    if (previous?.apiKeyId && previous.server === server) {
      try {
        await api(server, session.token, "DELETE", `/api/auth/api-keys/${previous.apiKeyId}`);
      } catch {
        // The old key may already be gone. The new one still replaces it locally.
      }
    }
    const created = /** @type {{ id: number, token: string }} */ (await api(server, session.token, "POST", "/api/auth/api-keys", { name: DESKTOP_KEY_NAME }));
    apiKey = created.token;
    apiKeyId = created.id;
  }
  try {
    await api(server, session.token, "POST", "/api/auth/logout");
  } catch {
    // The session expires on its own. The API key is what the agent uses.
  }
  if (typeof apiKey !== "string" || typeof apiKeyId !== "number") throw new ApiError(500, "internal", "could not store an API key");
  return {
    server,
    apiKey,
    apiKeyId,
    user: { id: session.user.id, login: session.user.login, name: session.user.name },
  };
}

/**
 * @param {string} path
 * @returns {Promise<Record<string, any> | null>}
 */
export async function readConfig(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * @param {string} path
 * @param {Record<string, unknown>} config
 */
export async function writeConfig(path, config) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(config, null, 2));
  await chmod(path, 0o600);
}

/**
 * Merges a signed-in session into the agent config without dropping views, apps, or the local token.
 * @param {string} path
 * @param {{ server: string, apiKey: string, apiKeyId: number, user: { id: number, login: string, name: string } }} session
 */
export async function writeSession(path, session) {
  const existing = (await readConfig(path)) ?? {};
  const next = {
    ...existing,
    server: session.server,
    apiKey: session.apiKey,
    apiKeyId: session.apiKeyId,
    user: session.user,
    views: Array.isArray(existing.views) ? existing.views : [],
  };
  await writeConfig(path, next);
  return next;
}

/**
 * Revokes the desktop API key when the server answers, then removes it from the file.
 * @param {string} path
 */
export async function forgetSession(path) {
  const cfg = await readConfig(path);
  if (!cfg) return { revoked: false };
  let revoked = false;
  if (typeof cfg.server === "string" && typeof cfg.apiKey === "string" && Number.isInteger(cfg.apiKeyId)) {
    try {
      await api(cfg.server, cfg.apiKey, "DELETE", `/api/auth/api-keys/${cfg.apiKeyId}`);
      revoked = true;
    } catch {
      // Offline sign-out still forgets the key on this computer.
    }
  }
  delete cfg.apiKey;
  delete cfg.apiKeyId;
  delete cfg.user;
  await writeConfig(path, cfg);
  return { revoked };
}
