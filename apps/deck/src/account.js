// Sign-in for Coreline Deck (ADR-0033, ADR-0049). The password is sent once and never written. The stored credential
// is an API key in the OS credential store (key-store.js); agent.json keeps the server, the user and the local token.

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { configDir, envVar } from "./legacy.js";

/** Name of the API key Deck creates. Reused for the same user so sign-in does not pile up keys. Unchanged since the
 * ADR-0033 window, so a key it created is reused too. */
export const DESKTOP_KEY_NAME = "desktop";

/**
 * @param {string} [configPath]
 * @returns {string}
 */
export function defaultConfigPath(configPath) {
  return configPath ?? envVar(process.env, "AGENT_CONFIG") ?? join(configDir(), "agent.json");
}

/** How long Deck waits for the server. */
export const API_TIMEOUT_MS = 15_000;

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
      // A server that does not answer counts as unreachable, rather than holding a sign-in or a start for minutes.
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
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
  return /** @type {{ user: { id: number, login: string, name: string, language?: unknown } }} */ (await api(server, apiKey, "GET", "/api/auth/me"));
}

/**
 * The account's own language choice as the server sends it (ADR-0115, ADR-0120): a short lowercase code, or null for
 * "follow this computer". Anything else counts as no choice.
 * @param {unknown} value
 * @returns {string | null}
 */
export function accountLanguage(value) {
  return typeof value === "string" && /^[a-z]{2,3}$/.test(value) ? value : null;
}

/**
 * Stores the account language with the signed-in user in agent.json (ADR-0120), so the next start is in that language
 * before the server answers. Only `user.language` changes: the agent keeps its token.
 * @param {string} path
 * @param {string | null} language
 */
export async function writeUserLanguage(path, language) {
  const cfg = await readConfig(path);
  if (!cfg?.user || typeof cfg.user !== "object") return;
  if ((cfg.user.language ?? null) === language) return;
  await writeConfig(path, { ...cfg, user: { ...cfg.user, language } });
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
 * @param {string} [code] The authenticator code or a recovery code, when the account has a second factor (ADR-0114).
 */
export async function openSession(serverInput, login, password, previous = null, code = "") {
  const server = normalizeServer(serverInput);
  /** @typedef {{ token: string, user: { id: number, login: string, name: string, language?: unknown }, passwordChangeRequired?: boolean, twoFactorSetupRequired?: boolean }} Session */
  const answer = /** @type {Session | { twoFactorRequired: true, challenge: string }} */ (
    await api(server, null, "POST", "/api/auth/login", { login, password, returnToken: true })
  );
  /** @type {Session} */
  let session;
  if ("twoFactorRequired" in answer && answer.twoFactorRequired === true) {
    // The account has a second factor (ADR-0114): the right password alone opens no session. Without a code the form
    // asks for one and sends the password again with it; a recovery code is told apart by its length.
    const factor = code.trim();
    if (!factor) throw new ApiError(401, TWO_FACTOR_REQUIRED, "enter the code from your authenticator app");
    const digits = factor.replace(/\s+/g, "");
    session = /** @type {Session} */ (
      await api(server, null, "POST", "/api/auth/login/2fa", {
        challenge: answer.challenge,
        ...(/^\d{6}$/.test(digits) ? { code: digits } : { recoveryCode: factor }),
        returnToken: true,
      })
    );
  } else session = /** @type {Session} */ (answer);
  if (session.passwordChangeRequired === true) {
    // The account must set a new password first (ADR-0054): such a session can do nothing else, so it cannot create
    // Deck's key. The person changes the password in the browser (<server>/account), then signs in here again.
    await closeSession(server, session.token);
    throw new ApiError(403, PASSWORD_CHANGE_REQUIRED, "set a new password in the browser, then sign in again");
  }
  if (session.twoFactorSetupRequired === true) {
    // The studio requires a second factor the account has not set up (ADR-0114): like a forced password change, that
    // happens in the browser, and the restricted session can create no key. A stored key is not reused either.
    await closeSession(server, session.token);
    throw new ApiError(403, TWO_FACTOR_SETUP_REQUIRED, "turn on two-step verification in the browser, then sign in again");
  }
  return keyForSession(server, session, previous);
}

/** The server's answer when the studio requires a second factor the account has not set up (ADR-0114). */
export const TWO_FACTOR_SETUP_REQUIRED = "two_factor_setup_required";

/** Deck's own answer when the account has a second factor and the form must ask for a code (ADR-0114). */
export const TWO_FACTOR_REQUIRED = "two_factor_required";

/** The server's answer when the account must set a new password before anything else (ADR-0054). */
export const PASSWORD_CHANGE_REQUIRED = "password_change_required";

/**
 * Where the person changes their password: the web client's "My account" page on that server.
 * @param {string} serverInput
 */
export function accountPage(serverInput) {
  return `${normalizeServer(serverInput)}/account`;
}

/**
 * Ends a short-lived session; a failure only leaves it to expire on its own.
 * @param {string} server
 * @param {string} token
 */
async function closeSession(server, token) {
  try {
    await api(server, token, "POST", "/api/auth/logout");
  } catch {
    // The session expires on its own.
  }
}

/**
 * The login the server offers for local sign-in to this machine (ADR-0029), or null. The server decides: it answers
 * with a login only when `LOCAL_SIGN_IN` is set and the request comes from its own machine, as for `coreline login
 * --local`. An unreachable server or an older one without the route is null.
 * @param {string} serverInput
 * @returns {Promise<string | null>}
 */
export async function localSignInLogin(serverInput) {
  let server;
  try {
    server = normalizeServer(serverInput);
  } catch {
    return null;
  }
  try {
    const body = /** @type {{ login?: unknown }} */ (await api(server, null, "GET", "/api/auth/local"));
    return typeof body?.login === "string" && body.login ? body.login : null;
  } catch {
    return null;
  }
}

/**
 * Signs in without a password through the server's local sign-in (ADR-0029), then creates or reuses Deck's API key
 * exactly like a password sign-in. The server refuses (404) unless it offers local sign-in to this machine.
 * @param {string} serverInput
 * @param {{ server?: string, apiKey?: string, apiKeyId?: number | null, user?: { id: number } } | null} [previous]
 */
export async function openLocalSession(serverInput, previous = null) {
  const server = normalizeServer(serverInput);
  const session = /** @type {{ token: string, user: { id: number, login: string, name: string, language?: unknown } }} */ (
    await api(server, null, "POST", "/api/auth/local", { returnToken: true })
  );
  return keyForSession(server, session, previous);
}

/**
 * The server's identity providers for "Sign in with …" buttons (ADR-0114, ADR-0117); none when the server is
 * unreachable or older.
 * @param {string} serverInput
 * @returns {Promise<Array<{ key: string, name: string }>>}
 */
export async function signInProviders(serverInput) {
  try {
    const server = normalizeServer(serverInput);
    const body = /** @type {{ providers?: unknown }} */ (await api(server, null, "GET", "/api/auth/providers"));
    if (!Array.isArray(body?.providers)) return [];
    return body.providers
      .filter((p) => p && typeof p.key === "string" && typeof p.name === "string")
      .map((p) => ({ key: String(p.key), name: String(p.name) }));
  } catch {
    return [];
  }
}

/** How long Deck waits for the browser: the server forgets the request after ten minutes (ADR-0117). */
export const PROVIDER_WAIT_MS = 10 * 60 * 1000;

/** Deck's own answers for a provider sign-in that ended without one (ADR-0117). */
export const SIGN_IN_CANCELLED = "sign_in_cancelled";
export const SIGN_IN_TIMEOUT = "sign_in_timeout";

/**
 * Signs in through the studio's identity provider in the system browser (ADR-0117, RFC 8252): a one-off listener on
 * 127.0.0.1 receives a one-time code, which is exchanged with this sign-in's PKCE verifier for a short-lived session.
 * The browser is then sent to the server's "you can close this tab" page. Turn the session into Deck's key with
 * openProviderSession.
 * @param {string} serverInput
 * @param {string} provider
 * @param {{ openUrl: (url: string) => unknown, hostName?: string, signal?: AbortSignal, timeoutMs?: number }} options
 * @returns {Promise<{ token: string, user: { id: number, login: string, name: string, language?: unknown } }>}
 */
export async function providerSignIn(serverInput, provider, options) {
  const server = normalizeServer(serverInput);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  /** @param {string} [error] */
  const done = (error) => `${server}/app-signed-in?${new URLSearchParams({ app: "deck", ...(error ? { error } : {}) })}`;
  let redirect = "";
  let busy = false;
  /** @type {(value: { token: string, user: { id: number, login: string, name: string, language?: unknown } } | Error) => void} */
  let finish = () => {};
  /** @type {Promise<{ token: string, user: { id: number, login: string, name: string, language?: unknown } } | Error>} */
  const result = new Promise((resolve) => (finish = resolve));
  const listener = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // Only the expected path with this sign-in's state counts; anything else is ignored and Deck keeps waiting.
    if (req.method !== "GET" || url.pathname !== "/callback" || url.searchParams.get("state") !== state || busy) {
      res.writeHead(404).end();
      return;
    }
    busy = true;
    const code = url.searchParams.get("code");
    /** @param {string} location */
    const answer = (location) => res.writeHead(303, { location, "cache-control": "no-store" }).end();
    if (!code) {
      const error = url.searchParams.get("error") ?? "failed";
      answer(done(error));
      finish(new ApiError(403, error, "the provider sign-in was refused"));
      return;
    }
    api(server, null, "POST", "/api/auth/handoff/token", { code, codeVerifier: verifier, redirectUri: redirect }).then(
      (session) => {
        answer(done());
        finish(session);
      },
      (/** @type {unknown} */ e) => {
        answer(done("failed"));
        finish(e instanceof Error ? e : new ApiError(500, "internal", String(e)));
      },
    );
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = listener.address();
  redirect = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/callback`;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {(() => void) | undefined} */
  let onAbort;
  try {
    const query = new URLSearchParams({
      provider,
      client: "deck",
      ...(options.hostName ? { name: options.hostName } : {}),
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    });
    await options.openUrl(`${server}/api/auth/handoff/authorize?${query}`);
    /** @type {Promise<Error>} */
    const timeout = new Promise((resolve) => (timer = setTimeout(() => resolve(new ApiError(408, SIGN_IN_TIMEOUT, "gave up waiting for the browser")), options.timeoutMs ?? PROVIDER_WAIT_MS)));
    /** @type {Promise<Error>} */
    const cancelled = new Promise((resolve) => {
      onAbort = () => resolve(new ApiError(499, SIGN_IN_CANCELLED, "sign-in cancelled"));
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener("abort", onAbort, { once: true });
    });
    const got = await Promise.race([result, timeout, cancelled]);
    if (got instanceof Error) throw got;
    if (typeof got?.token !== "string" || typeof got?.user?.id !== "number") throw new ApiError(500, "internal", "the server answered without a session");
    return got;
  } finally {
    clearTimeout(timer);
    if (onAbort) options.signal?.removeEventListener("abort", onAbort);
    listener.close();
  }
}

/**
 * Turns a session from a provider sign-in into Deck's API key, like a password sign-in (ADR-0117).
 * @param {string} serverInput
 * @param {{ token: string, user: { id: number, login: string, name: string, language?: unknown } }} session
 * @param {{ server?: string, apiKey?: string, apiKeyId?: number | null, user?: { id: number } } | null} [previous]
 */
export async function openProviderSession(serverInput, session, previous = null) {
  return keyForSession(normalizeServer(serverInput), session, previous);
}

/**
 * Turns a fresh session into Deck's API key: the stored key when it still belongs to this user on this server, else a
 * new one (the old one revoked). The session itself is closed afterwards.
 * @param {string} server
 * @param {{ token: string, user: { id: number, login: string, name: string, language?: unknown } }} session
 * @param {{ server?: string, apiKey?: string, apiKeyId?: number | null, user?: { id: number } } | null} previous
 */
async function keyForSession(server, session, previous) {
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
    // The stored key is replaced: revoke it with itself, so this also works when it belongs to another user or server.
    if (previous?.server && typeof previous.apiKey === "string" && Number.isInteger(previous.apiKeyId)) {
      try {
        await api(previous.server, previous.apiKey, "DELETE", `/api/auth/api-keys/${previous.apiKeyId}`);
      } catch {
        // The old key may already be gone, or its server unreachable. The new one still replaces it locally.
      }
    }
    let created;
    try {
      created = /** @type {{ id: number, token: string }} */ (await api(server, session.token, "POST", "/api/auth/api-keys", { name: DESKTOP_KEY_NAME }));
    } catch (e) {
      // For example password_change_required from a server that does not say so in the sign-in answer.
      await closeSession(server, session.token);
      throw e;
    }
    apiKey = created.token;
    apiKeyId = created.id;
  }
  // The API key is what the agent uses.
  await closeSession(server, session.token);
  if (typeof apiKey !== "string" || typeof apiKeyId !== "number") throw new ApiError(500, "internal", "could not store an API key");
  return {
    server,
    apiKey,
    apiKeyId,
    user: { id: session.user.id, login: session.user.login, name: session.user.name, language: accountLanguage(session.user.language) },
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
  // Created private: the file holds the API key and must never be readable by others, not even briefly.
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  await chmod(path, 0o600);
}

/**
 * Who an agent's data belongs to, as GET /status reports it (ADR-0033). Same rule as apps/agent/src/data-dir.ts
 * (a test checks both): a hash of the server origin and the user id.
 * @param {string} server
 * @param {number} userId
 */
export function ownerHash(server, userId) {
  return identityHash(server, `user:${userId}`);
}

/**
 * The owner an agent reports when it cannot trust the stored user: the API key itself (data-dir.ts `keyIdentity`).
 * @param {string} server
 * @param {string} apiKey
 */
export function keyOwnerHash(server, apiKey) {
  return identityHash(server, `key:${keyHash(apiKey)}`);
}

/**
 * @param {string} server
 * @param {string} identity
 */
function identityHash(server, identity) {
  const origin = new URL(server).origin;
  return createHash("sha256").update(`${origin}\n${identity}`).digest("hex").slice(0, 24);
}

/**
 * SHA-256 of an API key, stored next to `user` so the agent trusts `user` only for this key.
 * @param {string} apiKey
 */
export function keyHash(apiKey) {
  return createHash("sha256").update(apiKey).digest("hex");
}

/**
 * The folder where the agent keeps one user's cache and active task: `<config folder>/users/<owner hash>`.
 * @param {string} configPath
 * @param {string} server
 * @param {number} userId
 */
export function userDataDir(configPath, server, userId) {
  return join(dirname(configPath), "users", ownerHash(server, userId));
}

/**
 * Removes one user's local copy of the data. The agent must be stopped first.
 * @param {string} configPath
 * @param {string} server
 * @param {number} userId
 */
export async function forgetLocalData(configPath, server, userId) {
  await rm(userDataDir(configPath, server, userId), { recursive: true, force: true });
}

/**
 * Removes the cache and active task of agents before ADR-0033, which kept one shared copy next to the config
 * whoever was signed in. Its owner is unknown, so nobody may be served from it.
 * @param {string} configPath
 */
export async function removeSharedData(configPath) {
  const dir = dirname(configPath);
  for (const name of ["cache.sqlite", "cache.sqlite-wal", "cache.sqlite-shm", "context.json"]) await rm(join(dir, name), { force: true });
}

/**
 * Removes the cache named by `cachePath` in the config, and the active task next to it. Every user of the config
 * shares that file, so it goes on sign-out and when another user signs in. The agent must be stopped first.
 * @param {string} configPath
 * @param {unknown} cachePath
 */
export async function removeExplicitCache(configPath, cachePath) {
  if (typeof cachePath !== "string" || !cachePath) return;
  const file = resolve(dirname(configPath), cachePath);
  for (const path of [file, `${file}-wal`, `${file}-shm`, join(dirname(file), "context.json")]) await rm(path, { force: true });
}

/**
 * Merges a signed-in session into the agent config without dropping views or apps. The API key itself is not
 * written: Deck keeps it in the OS credential store (key-store.js) and hands it to the agent on stdin. `keyHash` is
 * written so the agent trusts the stored `user` for that key offline. Every session gets a new local token
 * (ADR-0033): an agent left over from an earlier session can then neither be reused nor reached with it.
 * @param {string} path
 * @param {{ server: string, apiKey: string, apiKeyId: number, user: { id: number, login: string, name: string, language?: string | null } }} session
 */
export async function writeSession(path, session) {
  const { apiKey: _plain, ...existing } = (await readConfig(path)) ?? {};
  const next = {
    ...existing,
    server: session.server,
    apiKeyId: session.apiKeyId,
    user: session.user,
    keyHash: keyHash(session.apiKey),
    localToken: randomBytes(24).toString("base64url"),
    views: Array.isArray(existing.views) ? existing.views : [],
  };
  await writeConfig(path, next);
  return next;
}

/**
 * Revokes Deck's API key when the server answers, then removes the session from the file. The caller clears the key
 * store.
 * @param {string} path
 * @param {string | null} apiKey
 */
export async function forgetSession(path, apiKey) {
  const cfg = await readConfig(path);
  if (!cfg) return { revoked: false };
  let revoked = false;
  if (typeof cfg.server === "string" && typeof apiKey === "string" && Number.isInteger(cfg.apiKeyId)) {
    try {
      await api(cfg.server, apiKey, "DELETE", `/api/auth/api-keys/${cfg.apiKeyId}`);
      revoked = true;
    } catch {
      // Offline sign-out still forgets the key on this computer.
    }
  }
  delete cfg.apiKey;
  delete cfg.apiKeyId;
  delete cfg.user;
  delete cfg.keyHash;
  delete cfg.localToken;
  await writeConfig(path, cfg);
  return { revoked };
}
