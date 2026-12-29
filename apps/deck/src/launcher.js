// What Deck does, without Electron (ADR-0033, ADR-0047, ADR-0049): sign-in and sign-out, the agent as Deck's child,
// projects, software, launch, and the status the tray shows. main.js only connects these to the tray and the window,
// so the tests drive the same code.

import { EventEmitter } from "node:events";
import {
  accountLanguage,
  ApiError,
  forgetLocalData,
  forgetSession,
  localSignInLogin,
  myProjects,
  openLocalSession,
  openProviderSession,
  openSession,
  providerSignIn,
  signInProviders,
  readConfig,
  removeExplicitCache,
  removeSharedData,
  whoami,
  writeConfig,
  writeSession,
  writeUserLanguage,
} from "./account.js";
import { AgentProcess, agentCall, shutdownDetached } from "./agent-process.js";
import { migrateKey } from "./key-store.js";
import { ProgramsFeed } from "./programs.js";

/** Port the agent listens on when the config names none. Plugins find it in the config. */
export const DEFAULT_PORT = 7801;

/**
 * @typedef {{ id: number, login: string, name: string, language: string | null }} User language: the account's own choice
 *   (ADR-0120), null to follow this computer
 * @typedef {{ server: string, apiKey: string, apiKeyId: number | null, user: User }} Session
 * @typedef {import("./agent-process.js").Running} Running
 * @typedef {{ ok: false, code: string, message: string }} Failure
 * @typedef {"signedOut" | "connecting" | "online" | "offline"} Status
 * @typedef {{ type: string, id: number, name: string }} ActiveTask
 * @typedef {{ load(): Promise<string | null>, save(key: string): Promise<void>, clear(): Promise<void> }} Keys
 */

/**
 * @param {unknown} error
 * @returns {Failure}
 */
export function failure(error) {
  if (error instanceof ApiError) return { ok: false, code: error.code, message: error.message };
  return { ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) };
}

const notSignedIn = () => new ApiError(401, "unauthorized", "not signed in");

/**
 * @param {any} user
 * @returns {User | null}
 */
function storedUser(user) {
  if (!user || !Number.isInteger(user.id) || typeof user.login !== "string") return null;
  return { id: user.id, login: user.login, name: typeof user.name === "string" ? user.name : user.login, language: accountLanguage(user.language) };
}

/** How long Deck says "Connecting" before "Offline" while nothing has shown the server to be unreachable. */
export const CONNECT_GRACE_MS = 15_000;
/** How often the agent's connection is read while Deck is connecting: localhost calls. */
const CONNECT_POLL_MS = 1_000;

/**
 * The status the window and the tray show. "Offline" only when the server is shown to be unreachable (Deck's own
 * call failed) or the agent has not connected within the grace time; before that, "Connecting": at the start the
 * update check, the agent start and its first connection take a few seconds.
 * @param {{ signedIn: boolean, running: boolean, connected: boolean, offline: boolean, held: boolean, connectingSince: number | null, now: number }} s
 * @returns {Status}
 */
export function connectionStatus(s) {
  if (!s.signedIn) return "signedOut";
  if (s.running && s.connected) return "online";
  if (s.offline) return "offline";
  if (s.held) return "connecting";
  if (s.connectingSince !== null && s.now - s.connectingSince < CONNECT_GRACE_MS) return "connecting";
  return "offline";
}

/**
 * Deck's state. Emits `change` whenever what the tray or the window shows may have changed.
 */
export class Launcher extends EventEmitter {
  /**
   * @param {{ configPath: string, keys: Keys, agent?: Omit<import("./agent-process.js").AgentProcess["opts"], "configPath">, held?: boolean, openUrl?: (url: string) => unknown, hostName?: string }} opts
   */
  constructor(opts) {
    super();
    this.opts = opts;
    this.keys = opts.keys;
    /**
     * While true the agent does not start (ADR-0056): Deck checks for a newer version first and, when there is one,
     * installs it before any program connects. `release()` lets the agent start.
     */
    this.held = opts.held === true;
    /** Resolves once boot() has read the stored session (before it asks the server). @type {Promise<void>} */
    this.restored = Promise.resolve();
    /** @type {Session | null} */
    this.session = null;
    /** True while Deck's own calls cannot reach the server; the session is kept and the agent works from its cache. */
    this.offline = false;
    /** Whether the agent's sync connection to the server is up (GET /status), for the tray. */
    this.connected = false;
    /** Since when the agent is expected to connect (start, sign-in, a lost connection); null when not waiting. @type {number | null} */
    this.connectingSince = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    this.connectTimer = null;
    /** @type {ActiveTask | null} */
    this.task = null;
    /** Entity type names by key, in the account language (ADR-0120), as the agent's schema copy has them. @type {Map<string, string>} */
    this.typeNameCache = new Map();
    /** Bumped when the names may be stale, so a read that started before does not store old ones. */
    this.typeNameGeneration = 0;
    /** Sign-in, sign-out, and agent starts run one at a time, so two of them never start or stop the agent together. */
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
    /** A provider sign-in waiting for the browser (ADR-0117); cancelSignIn() stops it. @type {AbortController | null} */
    this.providerWait = null;
    this.agent = new AgentProcess({ ...(opts.agent ?? {}), configPath: opts.configPath });
    this.agent.on("ready", () => {
      void this.poll();
      this.emit("change");
    });
    this.agent.on("exit", () => {
      // A crashed agent is started again: it reconnects within the grace time or shows "Offline".
      if (this.connected && this.session) this.beginConnecting();
      this.connected = false;
      this.emit("change");
    });
    // The server refused the key: show "signed out" and do not restart the agent with that key.
    this.agent.on("unauthorized", () => void this.serial(() => this.dropSession()));
  }

  /**
   * @template T
   * @param {() => Promise<T>} run
   * @returns {Promise<T>}
   */
  serial(run) {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  /** @returns {Status} */
  status() {
    return connectionStatus({
      signedIn: this.session !== null,
      running: this.agent.running !== null,
      connected: this.connected,
      offline: this.offline,
      held: this.held,
      connectingSince: this.connectingSince,
      now: Date.now(),
    });
  }

  /**
   * The agent is expected to connect now: its connection is read every second until it is up or the grace time ends,
   * so "Online" shows as soon as it connects and "Offline" once the grace time is over.
   */
  beginConnecting() {
    this.connectingSince = Date.now();
    if (this.connectTimer) return;
    this.connectTimer = setInterval(() => {
      void this.poll().then(({ connected }) => {
        const since = this.connectingSince;
        if (!connected && since !== null && Date.now() - since < CONNECT_GRACE_MS && this.session) return;
        this.stopConnecting();
        // From "Connecting" to "Offline" nothing else changes, so the window and the tray are told here.
        this.emit("change");
      });
    }, CONNECT_POLL_MS);
    this.connectTimer.unref?.();
  }

  stopConnecting() {
    if (this.connectTimer) clearInterval(this.connectTimer);
    this.connectTimer = null;
  }

  state() {
    return {
      ok: /** @type {const} */ (true),
      signedIn: this.session !== null,
      offline: this.offline,
      status: this.status(),
      server: this.session?.server ?? "",
      user: this.session?.user ?? null,
      task: this.session ? this.task : null,
      // The account's language choice (ADR-0120); null: Deck follows the system.
      language: this.session?.user.language ?? null,
    };
  }

  /**
   * The account language as the server said it last (ADR-0120): kept on the session and in agent.json, so the next start
   * is in that language before the server answers. Emits `change` when it differs.
   * @param {Session} session the session it was read for; a sign-out or another sign-in meanwhile keeps theirs
   * @param {unknown} value
   */
  async noteLanguage(session, value) {
    const language = accountLanguage(value);
    if (this.session !== session || session.user.language === language) return;
    // In place: other calls in flight compare the session by identity.
    session.user = { ...session.user, language };
    this.forgetTypeNames();
    try {
      await writeUserLanguage(this.opts.configPath, language);
    } catch {
      // Kept for this run; the next start reads it from the server again.
    }
    this.emit("change");
  }

  /**
   * Moves a key left in agent.json into the key store, restores the stored session and starts the agent. The server
   * is asked in parallel: only a 401 signs out, an unreachable server keeps the session and marks it offline (the
   * agent serves what this computer has saved). Resolves after the server check; the agent start is not awaited.
   */
  async boot() {
    this.restored = this.serial(async () => {
      const path = this.opts.configPath;
      await migrateKey(path, this.keys);
      const cfg = await readConfig(path);
      const user = storedUser(cfg?.user);
      const apiKey = await this.keys.load();
      if (!cfg || typeof cfg.server !== "string" || !apiKey || !user) return;
      this.session = { server: cfg.server, apiKey, apiKeyId: Number.isInteger(cfg.apiKeyId) ? cfg.apiKeyId : null, user };
      if (!this.held) this.startAgent();
    });
    await this.restored;
    this.emit("change");
    const session = this.session;
    if (!session) return;
    try {
      const me = await whoami(session.server, session.apiKey);
      this.offline = false;
      if (this.session === session) {
        this.session = { ...session, user: { id: me.user.id, login: me.user.login, name: me.user.name, language: session.user.language } };
        await this.noteLanguage(this.session, me.user.language);
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // The key was revoked elsewhere. Nobody is signed in, and no agent goes on serving that user's copy.
        await this.serial(() => (this.session === session ? this.dropSession() : Promise.resolve()));
      } else {
        this.offline = true;
      }
    }
    this.emit("change");
  }

  /** Starts the agent in the background; a failure is shown when a project's software is opened, which tries again. */
  startAgent() {
    this.beginConnecting();
    void this.serial(() => this.ensureAgent()).catch(() => {});
  }

  /** The start's update check is done (ADR-0056): the agent may start now. */
  release() {
    if (!this.held) return;
    this.held = false;
    if (this.session) this.startAgent();
    this.emit("change");
  }

  /**
   * How many programs are connected to the agent now, for installing an update at a moment that interrupts nobody
   * (ADR-0056); null when no agent runs.
   * @returns {Promise<number | null>}
   */
  async programCount() {
    const agent = this.agent.running;
    if (!agent) return null;
    try {
      const data = /** @type {{ programs?: unknown }} */ (await agentCall(agent.base, agent.token, "GET", "/programs"));
      return Array.isArray(data?.programs) ? data.programs.length : 0;
    } catch {
      // Cannot tell: do not interrupt anyone.
      return -1;
    }
  }

  /** The key no longer works: stop the agent, forget the key, keep the local copy until another user signs in. */
  async dropSession() {
    await this.agent.stop();
    this.session = null;
    this.offline = false;
    this.connected = false;
    this.task = null;
    await this.keys.clear();
    this.emit("change");
  }

  /**
   * The running agent, started first when needed. An old detached agent (ADR-0033) holding the port with this
   * config's token is asked to shut down, then Deck's own child takes the port. Call inside `serial`.
   * @returns {Promise<Running>}
   */
  async ensureAgent() {
    const session = this.session;
    if (!session) throw notSignedIn();
    if (this.held) throw new ApiError(503, "updating", "Coreline Deck is checking for updates");
    if (this.agent.running) return this.agent.running;
    const path = this.opts.configPath;
    let cfg = await readConfig(path);
    if (!cfg?.server) throw notSignedIn();
    if (!Number.isInteger(cfg.port)) {
      cfg = { ...cfg, port: DEFAULT_PORT };
      await writeConfig(path, cfg);
    }
    try {
      return await this.agent.start(session.apiKey);
    } catch (error) {
      const token = typeof cfg.localToken === "string" ? cfg.localToken : "";
      if (!(error instanceof ApiError) || error.code !== "agent_busy" || !token) throw error;
      if (!(await shutdownDetached({ port: /** @type {number} */ (cfg.port), token }))) throw error;
      return await this.agent.start(session.apiKey);
    }
  }

  /**
   * The login the server offers for local sign-in to this machine (ADR-0029), or null; the sign-in form then shows
   * "Continue as <login>". The server alone decides, as for `coreline login --local`.
   * @param {unknown} server
   */
  async localLogin(server) {
    return typeof server === "string" ? localSignInLogin(server) : null;
  }

  /**
   * The identity providers the server offers, for "Sign in with …" buttons (ADR-0117).
   * @param {unknown} server
   */
  async providers(server) {
    return typeof server === "string" ? signInProviders(server) : [];
  }

  /** Stops a provider sign-in that is waiting for the browser (ADR-0117). */
  cancelSignIn() {
    this.providerWait?.abort();
  }

  /**
   * Signs in, with login and password, with `local: true` through the server's local sign-in (ADR-0029), or with
   * `provider` through the studio's identity provider in the browser (ADR-0117). The running agent is stopped first,
   * because it serves the previous identity. Signing in as another user or on another server removes the previous
   * user's local copy and the pre-ADR-0033 shared one.
   * @param {unknown} input
   */
  signIn(input) {
    const body = /** @type {{ server?: unknown, login?: unknown, password?: unknown, code?: unknown, local?: unknown, provider?: unknown } | null} */ (input);
    const local = body?.local === true;
    const provider = typeof body?.provider === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(body.provider) ? body.provider : null;
    if (!body || typeof body.server !== "string" || (!local && !provider && (typeof body.login !== "string" || typeof body.password !== "string"))) {
      return Promise.resolve(failure(new ApiError(400, "invalid", "server, login, and password are required")));
    }
    const server = body.server;
    if (provider) return this.providerSignIn(server, provider);
    const login = typeof body.login === "string" ? body.login : "";
    const password = typeof body.password === "string" ? body.password : "";
    const code = typeof body.code === "string" ? body.code.slice(0, 64) : "";
    return this.openAndStore((previous) => (local ? openLocalSession(server, previous) : openSession(server, login, password, previous, code)));
  }

  /**
   * The browser part runs outside the sign-in queue, so the tray and the agent keep working while the person signs in
   * at the provider (up to ten minutes); only storing the result is queued.
   * @param {string} server
   * @param {string} provider
   */
  async providerSignIn(server, provider) {
    if (!this.opts.openUrl) return failure(new ApiError(400, "invalid", "this Deck cannot open a browser"));
    this.providerWait?.abort();
    const wait = new AbortController();
    this.providerWait = wait;
    /** @type {{ token: string, user: { id: number, login: string, name: string, language?: unknown } }} */
    let session;
    try {
      session = await providerSignIn(server, provider, { openUrl: this.opts.openUrl, ...(this.opts.hostName ? { hostName: this.opts.hostName } : {}), signal: wait.signal });
    } catch (error) {
      return failure(error);
    } finally {
      if (this.providerWait === wait) this.providerWait = null;
    }
    return this.openAndStore((previous) => openProviderSession(server, session, previous));
  }

  /**
   * Opens Deck's key with `open` and stores it as the signed-in session.
   * @param {(previous: Record<string, any> | null) => Promise<Session & { apiKeyId: number }>} open
   */
  openAndStore(open) {
    return this.serial(async () => {
      try {
        const path = this.opts.configPath;
        const previous = await readConfig(path);
        const previousKey = this.session?.apiKey ?? (await this.keys.load());
        await this.agent.stop();
        this.session = null;
        this.connected = false;
        this.task = null;
        const previousSession = previous ? { ...previous, ...(previousKey ? { apiKey: previousKey } : {}) } : null;
        const opened = await open(previousSession);
        const before = storedUser(previous?.user);
        if (!before || typeof previous?.server !== "string" || previous.server !== opened.server || before.id !== opened.user.id) {
          // Another user (or an unknown one) used this config: an explicit cache file is theirs.
          await removeExplicitCache(path, previous?.cachePath);
          if (before && typeof previous?.server === "string") await forgetLocalData(path, previous.server, before.id);
        }
        await removeSharedData(path);
        await this.keys.save(opened.apiKey);
        await writeSession(path, opened);
        this.session = opened;
        this.offline = false;
        this.beginConnecting();
        try {
          await this.ensureAgent();
        } catch {
          // Signed in all the same. The software list starts the agent again and shows why it could not.
        }
        this.emit("change");
        return this.state();
      } catch (error) {
        this.emit("change");
        return failure(error);
      }
    });
  }

  /**
   * Signs out: stops the agent, revokes the key, and removes it and this user's local copy.
   */
  signOut() {
    return this.serial(async () => {
      try {
        await this.agent.stop();
        const path = this.opts.configPath;
        const cfg = await readConfig(path);
        const user = this.session?.user ?? storedUser(cfg?.user);
        const server = this.session?.server ?? cfg?.server;
        const apiKey = this.session?.apiKey ?? (await this.keys.load());
        await forgetSession(path, apiKey);
        await this.keys.clear();
        if (user && typeof server === "string") await forgetLocalData(path, server, user.id);
        await removeExplicitCache(path, cfg?.cachePath);
        await removeSharedData(path);
        this.session = null;
        this.offline = false;
        this.connected = false;
        this.task = null;
        this.emit("change");
        return this.state();
      } catch (error) {
        this.session = null;
        this.emit("change");
        return failure(error);
      }
    });
  }

  async projects() {
    const session = this.session;
    if (!session) return failure(notSignedIn());
    try {
      const projects = await myProjects(session.server, session.apiKey);
      if (this.offline) {
        this.offline = false;
        this.emit("change");
      }
      return { ok: /** @type {const} */ (true), projects };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        await this.serial(() => (this.session === session ? this.dropSession() : Promise.resolve()));
      } else if (error instanceof ApiError && error.code === "network") {
        this.offline = true;
        this.emit("change");
      }
      return failure(error);
    }
  }

  /**
   * The project's software as this computer has it (ADR-0018, ADR-0052): installs, allowed versions, plugins.
   * @param {unknown} projectId
   * @param {boolean} [rescan] look for installed software again first
   */
  async software(projectId, rescan = false) {
    if (!this.session) return failure(notSignedIn());
    if (!Number.isInteger(projectId)) return failure(new ApiError(400, "invalid", "project is required"));
    try {
      const agent = await this.serial(() => this.ensureAgent());
      const data = /** @type {Record<string, unknown>} */ (await agentCall(agent.base, agent.token, "GET", `/software?project=${projectId}${rescan ? "&rescan=1" : ""}`));
      return { ok: /** @type {const} */ (true), ...data };
    } catch (error) {
      return failure(error);
    }
  }

  /** @param {unknown} input */
  async launch(input) {
    const body = /** @type {{ app?: unknown, project?: unknown, version?: unknown } | null} */ (input);
    if (!this.session) return failure(notSignedIn());
    if (!body || typeof body.app !== "string" || !Number.isInteger(body.project)) {
      return failure(new ApiError(400, "invalid", "app and project are required"));
    }
    try {
      const agent = await this.serial(() => this.ensureAgent());
      /** @type {{ app: string, project: number, version?: string }} */
      const payload = { app: body.app, project: /** @type {number} */ (body.project) };
      if (typeof body.version === "string" && body.version) payload.version = body.version;
      const data = /** @type {Record<string, unknown>} */ (await agentCall(agent.base, agent.token, "POST", "/launch", payload));
      return { ok: /** @type {const} */ (true), ...data };
    } catch (error) {
      return failure(error);
    }
  }

  /**
   * Reads the agent's connection to the server and the active task, for the tray. Cheap localhost calls; main.js
   * repeats it on a timer. Emits `change` when something differs.
   */
  async poll() {
    const agent = this.agent.running;
    let connected = false;
    /** @type {ActiveTask | null} */
    let task = null;
    const session = this.session;
    if (agent && session) {
      try {
        const status = /** @type {{ connected?: unknown, language?: unknown }} */ (await agentCall(agent.base, agent.token, "GET", "/status"));
        connected = status?.connected === true;
        // The agent hears the account language from the server's socket (ADR-0120); absent until it connected once.
        if (status && "language" in status) await this.noteLanguage(session, status.language);
        const context = /** @type {{ type?: unknown, id?: unknown }} */ (await agentCall(agent.base, agent.token, "GET", "/context"));
        if (typeof context?.type === "string" && Number.isInteger(context.id)) {
          const id = /** @type {number} */ (context.id);
          /** @type {any} */
          const record = await agentCall(agent.base, agent.token, "GET", `/records/${encodeURIComponent(context.type)}/${id}`).catch(() => null);
          const name = record?.fields?.name ?? record?.fields?.code;
          task = { type: context.type, id, name: typeof name === "string" && name ? name : `#${id}` };
        }
      } catch {
        // The agent is restarting; its exit already marked Deck offline.
      }
    }
    const changed = connected !== this.connected || JSON.stringify(task) !== JSON.stringify(this.task);
    // A lost connection: "Connecting" while the agent reconnects, "Offline" only if it does not within the grace time.
    if (this.connected && !connected && this.session) this.beginConnecting();
    if (connected) this.connectingSince = null;
    this.connected = connected;
    this.task = task;
    if (changed) this.emit("change");
    return { connected, task };
  }

  /** The schema or the account language changed (ADR-0120): type names are read again on the next ask. */
  forgetTypeNames() {
    this.typeNameCache.clear();
    this.typeNameGeneration++;
  }

  /**
   * The names of entity types in the account language (ADR-0120), resolved by the server for the agent's account and
   * read from the agent's `GET /meta/<type>`; a type the agent cannot name is left out, and the window shows its key.
   * @param {readonly string[]} types
   * @returns {Promise<Record<string, string>>}
   */
  async typeNames(types) {
    /** @type {Record<string, string>} */
    const names = {};
    const agent = this.agent.running;
    if (!agent || !this.session) return names;
    const generation = this.typeNameGeneration;
    await Promise.all(
      [...new Set(types)].map(async (type) => {
        const known = this.typeNameCache.get(type);
        if (known !== undefined) {
          names[type] = known;
          return;
        }
        try {
          const meta = /** @type {{ label?: unknown }} */ (await agentCall(agent.base, agent.token, "GET", `/meta/${encodeURIComponent(type)}`));
          if (typeof meta?.label !== "string" || !meta.label) return;
          names[type] = meta.label;
          if (generation === this.typeNameGeneration) this.typeNameCache.set(type, meta.label);
        } catch {
          // Offline, or a type this account cannot read: the key stands in, and the next list asks again.
        }
      }),
    );
    return names;
  }

  /**
   * Follows the connected programs of the running agent, for the window. Null while no agent runs.
   * @param {(list: import("./programs.js").Program[]) => void} onList
   * @param {() => void} [onEnd]
   * @param {(project: number | null) => void} [onSoftware] a project's configuration changed (ADR-0052)
   * @param {() => void} [onSchema] the agent dropped its schema copy: a schema change or a new account language (ADR-0120)
   */
  programs(onList, onEnd, onSoftware, onSchema) {
    const agent = this.agent.running;
    if (!agent) return null;
    return new ProgramsFeed({
      base: agent.base,
      token: agent.token,
      onList,
      ...(onEnd ? { onEnd } : {}),
      ...(onSoftware ? { onSoftware } : {}),
      onSchema: () => {
        this.forgetTypeNames();
        // The account language may have changed: read it now rather than at the next poll.
        void this.poll();
        onSchema?.();
      },
    });
  }

  /** Who is signed in where, as a key for per-user settings such as the last project; null when signed out. */
  sessionKey() {
    return this.session ? `${this.session.server}|${this.session.user.id}` : null;
  }

  /** Stops the agent for Deck's quit. */
  async quit() {
    this.stopConnecting();
    return this.serial(() => this.agent.stop());
  }
}
