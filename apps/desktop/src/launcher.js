// What the window does, without Electron (ADR-0033): sign-in and sign-out, the agent's lifetime, projects, software,
// and launch. main.js only connects these to the window, so the tests drive the same code.

import {
  ApiError,
  forgetLocalData,
  forgetSession,
  keyHash,
  keyOwnerHash,
  myProjects,
  openSession,
  ownerHash,
  readConfig,
  removeExplicitCache,
  removeSharedData,
  whoami,
  writeConfig,
  writeSession,
} from "./account.js";
import { agentCall, agentEntry, agentState, agentVersion, startAgent, stopAgent } from "./agent-process.js";

/** Port the agent listens on when the config names none. */
export const DEFAULT_PORT = 7801;

/**
 * @typedef {{ id: number, login: string, name: string }} User
 * @typedef {{ server: string, apiKey: string, apiKeyId: number | null, user: User, owner?: string }} Session
 *   `owner`: the owner hash the agent reports when it is not the user's (offline, with a stored user it cannot trust).
 * @typedef {import("./agent-process.js").Running} Running
 * @typedef {{ ok: false, code: string, message: string }} Failure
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
const foreign = () => new ApiError(0, "agent_owner", "the local agent serves another account than this window");

/**
 * @param {any} user
 * @returns {User | null}
 */
function storedUser(user) {
  if (!user || !Number.isInteger(user.id) || typeof user.login !== "string") return null;
  return { id: user.id, login: user.login, name: typeof user.name === "string" ? user.name : user.login };
}

export class Launcher {
  /**
   * @param {{ configPath: string, entry?: string, execPath?: string, startTimeoutMs?: number }} opts
   */
  constructor(opts) {
    this.opts = opts;
    /** @type {Session | null} */
    this.session = null;
    /** @type {Running | null} */
    this.running = null;
    /** True while the server cannot be reached; the session is kept and the agent works from its cache. */
    this.offline = false;
    /** Sign-in, sign-out, and agent starts run one at a time, so two of them never start or stop the agent together. */
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
    /** Owner reported by an agent this window just started that did not match; not restarted again for it. */
    /** @type {string | null} */
    this.foreignOwner = null;
  }

  /**
   * The owner hash the agent must report for this session (data-dir.ts): the user's, or the key's when the stored
   * user is not trusted.
   * @param {Session} session
   */
  static ownerOf(session) {
    return session.owner ?? ownerHash(session.server, session.user.id);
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

  state() {
    return { ok: /** @type {const} */ (true), signedIn: this.session !== null, offline: this.offline, server: this.session?.server ?? "", user: this.session?.user ?? null };
  }

  /**
   * Restores the stored session. Only a 401 signs out: an unreachable server keeps the session, marks it offline,
   * and still starts the agent, which serves what this computer has saved. The agent start is not awaited.
   */
  boot() {
    return this.serial(async () => {
      const cfg = await readConfig(this.opts.configPath);
      const user = storedUser(cfg?.user);
      if (!cfg || typeof cfg.server !== "string" || typeof cfg.apiKey !== "string" || !user) return;
      let current = user;
      /** @type {string | undefined} */
      let owner;
      this.foreignOwner = null;
      try {
        const me = await whoami(cfg.server, cfg.apiKey);
        current = { id: me.user.id, login: me.user.login, name: me.user.name };
        this.offline = false;
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          // The key was revoked elsewhere. Nobody is signed in, and no agent goes on serving that user's copy.
          await this.stopAny();
          return;
        }
        this.offline = true;
        // Offline the agent trusts the stored user only for the key it was written with; the window does the same,
        // or it would keep replacing an agent that serves the key's own folder.
        if (cfg.keyHash !== keyHash(cfg.apiKey)) owner = keyOwnerHash(cfg.server, cfg.apiKey);
      }
      this.session = {
        server: cfg.server,
        apiKey: cfg.apiKey,
        apiKeyId: Number.isInteger(cfg.apiKeyId) ? cfg.apiKeyId : null,
        user: current,
        ...(owner ? { owner } : {}),
      };
      void this.serial(() => this.ensureAgent()).catch(() => {
        // Shown when a project's software is opened, which tries again.
      });
    });
  }

  /**
   * Starts the agent, or uses the one answering with this config's token, but only when it reports this window's
   * agent version and serves this session's server and user (ADR-0033); any other is stopped and replaced. Every
   * use checks that it still answers, so an agent that stopped is started again. Call inside `serial`.
   * @param {{ stopped?: boolean }} [opts] `stopped`: the caller just stopped any agent, so the port is not checked again.
   * @returns {Promise<Running>}
   */
  async ensureAgent(opts = {}) {
    const session = this.session;
    if (!session) throw notSignedIn();
    const path = this.opts.configPath;
    let cfg = await readConfig(path);
    if (!cfg?.server || !cfg.apiKey) throw notSignedIn();
    if (!Number.isInteger(cfg.port)) {
      cfg = { ...cfg, port: DEFAULT_PORT };
      await writeConfig(path, cfg);
    }
    const port = /** @type {number} */ (cfg.port);
    const token = typeof cfg.localToken === "string" ? cfg.localToken : "";
    /** @type {import("./agent-process.js").AgentState} */
    const found = token && !opts.stopped ? await agentState(port, token) : { state: "closed" };
    const owner = Launcher.ownerOf(session);
    if (found.state === "answering") {
      if (found.status?.version === agentVersion && found.status?.owner === owner) {
        if (!this.running || this.running.port !== port || this.running.token !== token) {
          this.running = { child: null, port, token, base: `http://127.0.0.1:${port}` };
        }
        return this.running;
      }
      if (found.status?.version === agentVersion && this.foreignOwner !== null && found.status?.owner === this.foreignOwner) {
        throw foreign();
      }
      // Another version, or data of another server or user: never reused.
      if (!(await stopAgent({ port, token, child: this.running?.child ?? null }))) {
        throw new ApiError(0, "agent_stop", "the local agent did not stop");
      }
    }
    // A child of this window that no longer answers is ended before a new one takes the port.
    if (this.running?.child) await stopAgent(this.running, 2000);
    this.running = null;
    this.running = await startAgent({
      configPath: path,
      entry: this.opts.entry ?? agentEntry,
      ...(this.opts.execPath ? { execPath: this.opts.execPath } : {}),
      ...(this.opts.startTimeoutMs ? { timeoutMs: this.opts.startTimeoutMs } : {}),
    });
    // A fresh agent decides its owner itself (the server's answer, the stored user, or the key). If that is not the
    // session's, restarting cannot change it: report it instead of replacing the agent on every use.
    const fresh = await agentState(port, this.running.token);
    // It exited between ready and this check (for example a 401 for its key): that is a stopped agent.
    if (fresh.state !== "answering") throw new ApiError(0, "agent_down", "the local agent stopped right after it started");
    const reported = fresh.status?.owner;
    if (reported !== owner) {
      this.foreignOwner = typeof reported === "string" ? reported : null;
      throw foreign();
    }
    this.foreignOwner = null;
    return this.running;
  }

  /** Stops the agent answering with this config's token, also one this window did not start. Call inside `serial`. */
  async stopAny() {
    const cfg = await readConfig(this.opts.configPath);
    const port = this.running?.port ?? (Number.isInteger(cfg?.port) ? cfg?.port : DEFAULT_PORT);
    const token = this.running?.token ?? (typeof cfg?.localToken === "string" ? cfg.localToken : "");
    const stopped = await stopAgent({ port, token, child: this.running?.child ?? null });
    if (stopped) this.running = null;
    return stopped;
  }

  /**
   * Signs in. The running agent is stopped first, because it serves the previous identity. Signing in as another
   * user or on another server removes the previous user's local copy and the pre-ADR-0033 shared one.
   * @param {unknown} input
   */
  signIn(input) {
    const body = /** @type {{ server?: unknown, login?: unknown, password?: unknown } | null} */ (input);
    if (!body || typeof body.server !== "string" || typeof body.login !== "string" || typeof body.password !== "string") {
      return Promise.resolve(failure(new ApiError(400, "invalid", "server, login, and password are required")));
    }
    const { server, login, password } = body;
    return this.serial(async () => {
      try {
        const path = this.opts.configPath;
        const previous = await readConfig(path);
        if (!(await this.stopAny())) throw new ApiError(0, "agent_stop", "the local agent did not stop");
        this.session = null;
        const opened = await openSession(server, login, password, previous);
        const before = storedUser(previous?.user);
        if (!before || typeof previous?.server !== "string" || previous.server !== opened.server || before.id !== opened.user.id) {
          // Another user (or an unknown one) used this config: an explicit cache file is theirs.
          await removeExplicitCache(path, previous?.cachePath);
          if (before && typeof previous?.server === "string") await forgetLocalData(path, previous.server, before.id);
        }
        await removeSharedData(path);
        await writeSession(path, opened);
        this.session = opened;
        this.offline = false;
        this.foreignOwner = null;
        try {
          await this.ensureAgent({ stopped: true });
        } catch {
          // Signed in all the same. The software list starts the agent again and shows why it could not.
        }
        return this.state();
      } catch (error) {
        return failure(error);
      }
    });
  }

  /**
   * Signs out: stops the agent (refused while it does not stop), revokes the key, and removes this user's local copy.
   */
  signOut() {
    return this.serial(async () => {
      try {
        if (!(await this.stopAny())) return failure(new ApiError(0, "agent_stop", "the local agent did not stop"));
        const path = this.opts.configPath;
        const cfg = await readConfig(path);
        const user = this.session?.user ?? storedUser(cfg?.user);
        const server = this.session?.server ?? cfg?.server;
        await forgetSession(path);
        if (user && typeof server === "string") await forgetLocalData(path, server, user.id);
        await removeExplicitCache(path, cfg?.cachePath);
        await removeSharedData(path);
        this.session = null;
        this.offline = false;
        this.foreignOwner = null;
        return this.state();
      } catch (error) {
        this.session = null;
        return failure(error);
      }
    });
  }

  async projects() {
    const session = this.session;
    if (!session) return failure(notSignedIn());
    try {
      const projects = await myProjects(session.server, session.apiKey);
      this.offline = false;
      if (session.owner !== undefined || this.foreignOwner !== null) {
        // Online again after an offline start: the agent now takes the server's answer, so the window does too.
        /** @type {Session["user"] | null} */
        let user = null;
        try {
          const me = await whoami(session.server, session.apiKey);
          user = { id: me.user.id, login: me.user.login, name: me.user.name };
        } catch {
          // Without the server's answer the offline owner stays in force; the next projects() tries again.
        }
        if (user && this.session === session) {
          this.session = { server: session.server, apiKey: session.apiKey, apiKeyId: session.apiKeyId, user };
          this.foreignOwner = null;
        }
      }
      return { ok: /** @type {const} */ (true), projects };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        this.session = null;
        await this.serial(() => this.stopAny()).catch(() => false);
      } else if (error instanceof ApiError && error.code === "network") {
        this.offline = true;
      }
      return failure(error);
    }
  }

  /** @param {unknown} projectId */
  async software(projectId) {
    if (!this.session) return failure(notSignedIn());
    if (!Number.isInteger(projectId)) return failure(new ApiError(400, "invalid", "project is required"));
    try {
      const agent = await this.serial(() => this.ensureAgent());
      const data = /** @type {Record<string, unknown>} */ (await agentCall(agent.base, agent.token, "GET", `/software?project=${projectId}`));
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
}
