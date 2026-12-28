// Sign-in, API keys, and administration of users, groups, and roles (ADR-0009).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { MAX_PASSWORD_LENGTH, normalizeLogin, passwordProblem, UI_LANGUAGES, type UiLanguage } from "@coreline/shared";
import type { Authenticated, SignedIn, User } from "../auth/auth.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { schemaTypeVersions } from "../meta/meta.ts";
import { MIN_PASSWORD_LENGTH } from "../auth/password.ts";
import { ROLE_ABILITIES } from "../auth/permissions.ts";
import { ADMIN_ROLE, AuthError, checkedEmail, checkedLogin, journalUser, passwordState, rowToUser, SsoRequiredError, TemporaryPasswordExpiredError, USER_COLUMNS } from "../auth/auth.ts";
import type { ApiDeps } from "./routes.ts";
import { LoginLimiter } from "../auth/limiter.ts";

export { LoginLimiter };

export const SESSION_COOKIE = "coreline_session";
/** The cookie's name before the rename (ADR-0035): still accepted, and cleared on the next sign-in or sign-out. */
export const LEGACY_SESSION_COOKIE = "cuetrack_session";
const LOGIN = { type: "string", minLength: 1, maxLength: 64 } as const;
const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const ID = { type: "integer", minimum: 1 } as const;
const REF = { type: "object", required: ["type", "id"], additionalProperties: false, properties: { type: KEY, id: ID } } as const;
const PASSWORD_INPUT = { type: "string", maxLength: MAX_PASSWORD_LENGTH } as const;
const NEW_PASSWORD = { type: "string", minLength: MIN_PASSWORD_LENGTH, maxLength: MAX_PASSWORD_LENGTH } as const;
const EMAIL = { type: ["string", "null"], maxLength: 320 } as const;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** The host name of a Host header or URL origin, without the port; null when it cannot be read. */
function hostName(value: string): string | null {
  try {
    return new URL(value.includes("://") ? value : `http://${value}`).hostname;
  } catch {
    return null;
  }
}

/**
 * Whether a request comes from this machine and was not relayed (ADR-0029): a loopback peer, no forwarding headers,
 * a local Host (a rebinding DNS name is refused), and a local Origin when one is sent.
 */
export function isLocalRequest(req: Pick<FastifyRequest, "headers"> & { socket: { remoteAddress?: string | undefined } }): boolean {
  const h = req.headers;
  if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) return false;
  if (h["x-forwarded-for"] !== undefined || h.forwarded !== undefined) return false;
  const host = hostName(String(h.host ?? ""));
  if (!host || !LOCAL_HOSTS.has(host)) return false;
  if (h.origin !== undefined) {
    const origin = hostName(String(h.origin));
    if (!origin || !LOCAL_HOSTS.has(origin)) return false;
  }
  return true;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/** The session token from a Cookie header, under the current name or the one from before the rename. */
export function sessionCookie(header: string | undefined): string | undefined {
  return readCookie(header, SESSION_COOKIE) ?? readCookie(header, LEGACY_SESSION_COOKIE);
}

/** The answer to a sign-in; the token only on request (scripts, Decks), browsers rely on the HttpOnly cookie. */
/** Set-Cookie values for a session; each also expires the cookie of the old name, so a browser keeps one. */
export function sessionCookieHeaders(value: string, maxAgeSeconds: number, secure: boolean): string[] {
  const attributes = (age: number) => `Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
  return [`${SESSION_COOKIE}=${encodeURIComponent(value)}; ${attributes(maxAgeSeconds)}`, `${LEGACY_SESSION_COOKIE}=; ${attributes(0)}`];
}

/** Error code of a password sign-in refused because the studio signs in through its provider (ADR-0114). */
export const SSO_REQUIRED = "sso_required";

/** Seconds until a session expires, for the cookie's Max-Age. */
export const maxAge = (expiresAt: string) => Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));

export function signedInBody(session: SignedIn, returnToken: boolean | undefined) {
  return {
    user: session.user,
    expiresAt: session.expiresAt,
    passwordChangeRequired: session.passwordChangeRequired,
    twoFactorSetupRequired: session.twoFactorSetupRequired,
    ...(returnToken ? { token: session.token } : {}),
  };
}

interface Guards {
  signedIn(req: FastifyRequest): Authenticated;
  requireAdmin(req: FastifyRequest): number;
  /** The current schema, for the access report. */
  schema(): Promise<LoadedSchema>;
}

/** An account in the administrators' list: no hash, but whether there is a password and how it stands (ADR-0054). */
function adminUser(u: Record<string, any>) {
  return {
    ...rowToUser(u),
    createdAt: new Date(u.created_at).toISOString(),
    lastSignInAt: u.last_sign_in_at ? new Date(u.last_sign_in_at).toISOString() : null,
    password: passwordState(u),
    twoFactor: u.totp_enabled_at !== null && u.totp_enabled_at !== undefined,
    identities: Number(u.identity_count ?? 0),
    sessions: Number(u.session_count),
    apiKeys: Number(u.key_count),
  };
}

/** The journal's `{ field: [before, after] }` for what an administrator changed on an account. */
export function userDiff(before: User, after: User): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const k of ["login", "name", "email", "active", "isAdmin"] as const) if (before[k] !== after[k]) changes[k] = [before[k], after[k]];
  if (JSON.stringify(before.person) !== JSON.stringify(after.person)) changes.person = [before.person, after.person];
  return changes;
}

/** The right temporary password, too old (ADR-0054): the person asks an administrator for a new one. */
const expired = (reply: FastifyReply, e: TemporaryPasswordExpiredError) => reply.code(403).send({ error: { code: "temporary_password_expired", message: e.message } });

const tooMany = (reply: FastifyReply) => reply.code(429).send({ error: { code: "too_many_attempts", message: "too many attempts, try again later" } });

/** The session making the request, or null for an API key. */
const sessionOf = (req: FastifyRequest) => req.authenticated?.sessionId ?? null;

export function registerAuthRoutes(api: FastifyInstance, deps: ApiDeps, guards: Guards): void {
  const limiter = new LoginLimiter();
  // Wrong current passwords when changing one's own: like failed sign-ins, per account.
  const passwordLimiter = new LoginLimiter(10);
  // Password and session actions per administrator: generous for real work, a brake on a runaway script.
  const adminLimiter = new LoginLimiter(60);
  const cookie = (value: string, maxAgeSeconds: number) => sessionCookieHeaders(value, maxAgeSeconds, deps.secureCookies);

  api.post(
    "/auth/login",
    {
      schema: {
        body: {
          type: "object",
          required: ["login", "password"],
          additionalProperties: false,
          properties: { login: LOGIN, password: { type: "string", minLength: 1, maxLength: 1000 }, returnToken: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { login: string; password: string; returnToken?: boolean };
      const keys = [`login:${body.login.trim().toLowerCase()}`, `ip:${req.ip}`];
      if (limiter.blocked(keys)) return reply.code(429).send({ error: { code: "too_many_attempts", message: "too many failed sign-ins, try again later" } });
      let result;
      try {
        result = await deps.auth.passwordSignIn(body.login, body.password, { userAgent: req.headers["user-agent"] });
      } catch (e) {
        // The password was right, so this is no failed attempt.
        if (e instanceof TemporaryPasswordExpiredError) return expired(reply, e);
        // The studio signs in through its provider (ADR-0114). Counted as a failure for every login alike: a break-glass
        // login with a wrong password gets this same answer, and its password must not be guessable without a limit.
        if (e instanceof SsoRequiredError) {
          limiter.fail(keys);
          return reply.code(403).send({ error: { code: SSO_REQUIRED, message: e.message } });
        }
        throw e;
      }
      if (!result) {
        limiter.fail(keys);
        return reply.code(401).send({ error: { code: "unauthorized", message: "wrong login or password" } });
      }
      // A second factor is asked next (ADR-0114); the password counts as right, but the login's failures stay until it passes.
      if ("challenge" in result) return { twoFactorRequired: true, challenge: result.challenge.challenge, expiresAt: result.challenge.expiresAt };
      const session = result.session;
      limiter.clear(keys[0]!);
      reply.header("set-cookie", cookie(session.token, maxAge(session.expiresAt)));
      // The token goes into the body only on request (scripts, the desktop agent); browsers rely on the HttpOnly cookie.
      return signedInBody(session, body.returnToken);
    },
  );

  // Local sign-in without a password (ADR-0029): only when configured, and only for requests from this machine.
  const localLogin = (req: FastifyRequest) => (deps.localSignIn && isLocalRequest(req) ? deps.localSignIn : null);
  api.get("/auth/local", async (req) => ({ login: localLogin(req) }));
  api.post(
    "/auth/local",
    { schema: { body: { type: ["object", "null"], additionalProperties: false, properties: { returnToken: { type: "boolean" } } } } },
    async (req, reply) => {
      const login = localLogin(req);
      const session = login ? await deps.auth.localSession(login, { userAgent: req.headers["user-agent"] }) : null;
      if (!session) return reply.code(404).send({ error: { code: "not_found", message: "local sign-in is not available" } });
      reply.header("set-cookie", cookie(session.token, maxAge(session.expiresAt)));
      const returnToken = (req.body as { returnToken?: boolean } | null)?.returnToken;
      return signedInBody(session, returnToken);
    },
  );

  api.post("/auth/logout", async (req, reply) => {
    const bearer = /^Bearer (cts_.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const token = bearer ?? sessionCookie(req.headers.cookie);
    if (token) await deps.auth.logout(token);
    reply.header("set-cookie", cookie("", 0));
    return { ok: true };
  });

  api.get("/auth/me", async (req) => {
    const a = guards.signedIn(req);
    return { user: a.user, via: a.via, passwordChangeRequired: a.passwordChangeRequired, twoFactorSetupRequired: a.twoFactorSetupRequired, ...(await cacheState(deps)) };
  });

  // --- My account (ADR-0054) -------------------------------------------------------------------

  api.get("/auth/account", async (req) => {
    const a = guards.signedIn(req);
    return { account: await deps.auth.account(a.user.id, a.sessionId) };
  });

  // The user's own interface language (ADR-0115): a language the web client has, or null for the browser's.
  api.put(
    "/auth/language",
    {
      schema: {
        body: {
          type: "object",
          required: ["language"],
          additionalProperties: false,
          properties: { language: { anyOf: [{ type: "string", enum: [...UI_LANGUAGES] }, { type: "null" }] } },
        },
      },
    },
    async (req) => {
      const a = guards.signedIn(req);
      const { language } = req.body as { language: UiLanguage | null };
      return { user: await deps.auth.setLanguage(a.user.id, language) };
    },
  );

  // The user's own new password: the current one is checked when the account has one and the user is not an
  // administrator (an administrator can set any password from the admin routes anyway). Wrong answers count like
  // failed sign-ins, per account, so a stolen session cannot guess the password.
  api.post(
    "/auth/password",
    {
      schema: {
        body: {
          type: "object",
          required: ["newPassword"],
          additionalProperties: false,
          properties: { currentPassword: PASSWORD_INPUT, newPassword: NEW_PASSWORD, signOutOthers: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      const a = guards.signedIn(req);
      const body = req.body as { currentPassword?: string; newPassword: string; signOutOthers?: boolean };
      const keys = [`password:${a.user.id}`];
      if (passwordLimiter.blocked(keys)) return tooMany(reply);
      let result;
      try {
        result = await deps.auth.changeOwnPassword(a.user.id, body.currentPassword ?? null, body.newPassword, {
          keepSessionId: a.sessionId,
          skipCurrent: a.user.isAdmin,
          ...(body.signOutOthers !== undefined ? { signOutOthers: body.signOutOthers } : {}),
        });
      } catch (e) {
        if (e instanceof TemporaryPasswordExpiredError) return expired(reply, e);
        throw e;
      }
      if (!result.ok) {
        passwordLimiter.fail(keys);
        return reply.code(400).send({ error: { code: "wrong_password", message: "the current password is wrong" } });
      }
      passwordLimiter.clear(keys[0]!);
      return { ok: true, sessionsRevoked: result.sessionsRevoked };
    },
  );

  api.delete("/auth/sessions", async (req) => {
    const a = guards.signedIn(req);
    // Every other session: the one asking stays signed in.
    return { revoked: await deps.auth.revokeSessions(a.user.id, { actorId: a.user.id, keepSessionId: a.sessionId }) };
  });

  api.delete("/auth/sessions/:id", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req, reply) => {
    const a = guards.signedIn(req);
    const ok = await deps.auth.revokeSession(a.user.id, (req.params as { id: number }).id, a.user.id);
    if (!ok) return reply.code(404).send({ error: { code: "not_found", message: "no such session" } });
    return { ok: true };
  });

  api.get("/auth/api-keys", async (req) => ({ keys: await deps.auth.listApiKeys(guards.signedIn(req).user.id) }));

  api.post(
    "/auth/api-keys",
    {
      schema: {
        body: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: { name: { type: "string", minLength: 1, maxLength: 100 }, expiresAt: { type: ["string", "null"], format: "date-time" } },
        },
      },
    },
    async (req, reply) => {
      const { name, expiresAt } = req.body as { name: string; expiresAt?: string | null };
      const key = await deps.auth.createApiKey(guards.signedIn(req).user.id, name, expiresAt ?? null);
      return reply.code(201).send({ id: key.id, token: key.token, note: "Store this token now; it is not shown again." });
    },
  );

  api.delete("/auth/api-keys/:id", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req, reply) => {
    const revoked = await deps.auth.revokeApiKey(guards.signedIn(req).user.id, (req.params as { id: number }).id);
    if (!revoked) return reply.code(404).send({ error: { code: "not_found", message: "no such active API key" } });
    return { ok: true };
  });

  // --- Administration -------------------------------------------------------------------------

  api.get("/admin/users", async (req) => {
    guards.requireAdmin(req);
    const r = await deps.pool.query(
      `SELECT ${USER_COLUMNS}, u.password_hash IS NOT NULL AS has_password,
         (SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > now()) AS session_count,
         (SELECT count(*) FROM api_keys k WHERE k.user_id = u.id AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())) AS key_count,
         (SELECT count(*) FROM user_identities i WHERE i.user_id = u.id) AS identity_count
       FROM users u ORDER BY u.login`,
    );
    return { users: r.rows.map(adminUser) };
  });

  api.post(
    "/admin/users",
    {
      schema: {
        body: {
          type: "object",
          required: ["login", "name"],
          additionalProperties: false,
          properties: {
            login: LOGIN,
            name: { type: "string", minLength: 1, maxLength: 200 },
            email: EMAIL,
            password: NEW_PASSWORD,
            mustChangePassword: { type: "boolean" },
            isAdmin: { type: "boolean" },
            person: { anyOf: [REF, { type: "null" }] },
          },
        },
      },
    },
    async (req, reply) => {
      const adminId = guards.requireAdmin(req);
      return reply.code(201).send({ user: await deps.auth.createUser(req.body as Parameters<ApiDeps["auth"]["createUser"]>[0], adminId) });
    },
  );

  api.patch(
    "/admin/users/:id",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            login: LOGIN,
            name: { type: "string", minLength: 1, maxLength: 200 },
            email: EMAIL,
            active: { type: "boolean" },
            isAdmin: { type: "boolean" },
            password: NEW_PASSWORD,
            person: { anyOf: [REF, { type: "null" }] },
          },
        },
      },
    },
    async (req, reply) => {
      const adminId = guards.requireAdmin(req);
      const id = (req.params as { id: number }).id;
      const b = req.body as { login?: string; name?: string; email?: string | null; active?: boolean; isAdmin?: boolean; password?: string; person?: { type: string; id: number } | null };
      if (id === adminId && (b.active === false || b.isAdmin === false)) {
        return reply.code(400).send({ error: { code: "invalid", message: "you cannot deactivate or demote yourself" } });
      }
      const user = await deps.auth.getUser(id);
      if (!user) return reply.code(404).send({ error: { code: "not_found", message: `user ${id} does not exist` } });
      // A client account is never an administrator and never stands for a production record (ADR-0098).
      if (user.kind === "client" && (b.isAdmin === true || (b.person !== undefined && b.person !== null))) {
        return reply.code(400).send({ error: { code: "invalid", message: "a client account cannot be an administrator or be linked to a person" } });
      }
      const login = b.login === undefined ? undefined : checkedLogin(b.login);
      // Local sign-in names this account in .env (ADR-0029): renaming it would lock the machine's owner out.
      if (login !== undefined && login !== user.login && deps.localSignIn && normalizeLogin(deps.localSignIn) === user.login) {
        return reply.code(400).send({ error: { code: "invalid", message: `"${user.login}" signs in locally (LOCAL_SIGN_IN); change LOCAL_SIGN_IN first` } });
      }
      const email = b.email === undefined ? undefined : checkedEmail(b.email);
      if (b.password !== undefined) {
        // Checked before anything is written, so a weak password changes nothing.
        const problem = passwordProblem(b.password, login ?? user.login);
        if (problem) throw new AuthError(problem === "same_as_login" ? "password must not be the login" : "password does not meet the rule");
      }
      // isAdmin is a shortcut for the user's own studio-wide assignment of the built-in Administrator role (ADR-0044);
      // an administrator through a group stays one. Deactivating or demoting the last administrator is refused.
      try {
        await deps.perms.keepingAnAdmin(async (c) => {
          const before = (await c.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1 FOR UPDATE`, [id])).rows[0];
          await c.query(
            `UPDATE users SET login = coalesce($7, login), name = coalesce($2, name), active = coalesce($3, active),
               email = CASE WHEN $8 THEN $9 ELSE email END,
               person_type = CASE WHEN $4 THEN $5 ELSE person_type END, person_id = CASE WHEN $4 THEN $6 ELSE person_id END, updated_at = now()
             WHERE id = $1`,
            [id, b.name ?? null, b.active ?? null, "person" in b, b.person?.type ?? null, b.person?.id ?? null, login ?? null, email !== undefined, email ?? null],
          );
          if (b.isAdmin === true) {
            await c.query("INSERT INTO role_assignments (role_id, user_id) SELECT id, $1 FROM roles WHERE key = $2 ON CONFLICT DO NOTHING", [id, ADMIN_ROLE]);
          } else if (b.isAdmin === false) {
            await c.query("DELETE FROM role_assignments WHERE user_id = $1 AND project_id IS NULL AND role_id = (SELECT id FROM roles WHERE key = $2)", [id, ADMIN_ROLE]);
          }
          const after = (await c.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [id])).rows[0];
          const changes = userDiff(rowToUser(before), rowToUser(after));
          if (b.active === false) {
            const n = (await c.query("DELETE FROM sessions WHERE user_id = $1", [id])).rowCount ?? 0;
            if (n) changes.sessionsRevoked = n;
            // A client's pending invite ends too, so reactivating the account never revives a leaked link (ADR-0098).
            if ((await c.query("DELETE FROM client_invites WHERE user_id = $1", [id])).rowCount) changes.invite = "revoked";
          }
          if (Object.keys(changes).length) await journalUser(c, adminId, id, "update", changes);
        });
      } catch (e) {
        if ((e as { code?: string }).code === "23505") throw new AuthError(`login "${login}" is taken`);
        throw e;
      }
      // The old way to set a password; it ends the user's sessions (the administrator's own current one survives).
      if (b.password) await deps.auth.setPassword(id, b.password, { actorId: adminId, keepSessionId: id === adminId ? sessionOf(req) : null });
      return { user: await deps.auth.getUser(id) };
    },
  );

  // Everything about one account except secrets: password state, sessions, API keys (ADR-0054).
  api.get("/admin/users/:id/account", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req, reply) => {
    guards.requireAdmin(req);
    const id = (req.params as { id: number }).id;
    const account = await deps.auth.account(id, id === guards.signedIn(req).user.id ? sessionOf(req) : null);
    if (!account) return reply.code(404).send({ error: { code: "not_found", message: `user ${id} does not exist` } });
    return { account };
  });

  /**
   * An administrator's password action on a user: rate-limited per administrator, and the user must exist.
   * Sessions end by default for another user; for the administrator's own account the current session always stays.
   */
  const passwordAction = async (req: FastifyRequest, reply: FastifyReply): Promise<{ adminId: number; id: number; keep: number | null; revokeDefault: boolean } | null> => {
    const adminId = guards.requireAdmin(req);
    const id = (req.params as { id: number }).id;
    if (adminLimiter.blocked([`admin:${adminId}`])) {
      tooMany(reply);
      return null;
    }
    adminLimiter.fail([`admin:${adminId}`]);
    if (!(await deps.auth.getUser(id))) {
      reply.code(404).send({ error: { code: "not_found", message: `user ${id} does not exist` } });
      return null;
    }
    const self = id === adminId;
    return { adminId, id, keep: self ? sessionOf(req) : null, revokeDefault: !self };
  };

  api.put(
    "/admin/users/:id/password",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: {
          type: "object",
          required: ["password"],
          additionalProperties: false,
          properties: { password: NEW_PASSWORD, mustChange: { type: "boolean" }, revokeSessions: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      const p = await passwordAction(req, reply);
      if (!p) return reply;
      const b = req.body as { password: string; mustChange?: boolean; revokeSessions?: boolean };
      const r = await deps.auth.setPassword(p.id, b.password, {
        actorId: p.adminId,
        mustChange: b.mustChange ?? false,
        revokeSessions: b.revokeSessions ?? p.revokeDefault,
        keepSessionId: p.keep,
      });
      return { ok: true, sessionsRevoked: r.sessionsRevoked };
    },
  );

  api.post(
    "/admin/users/:id/password/reset",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: { type: ["object", "null"], additionalProperties: false, properties: { revokeSessions: { type: "boolean" } } },
      },
    },
    async (req, reply) => {
      const p = await passwordAction(req, reply);
      if (!p) return reply;
      const b = (req.body ?? {}) as { revokeSessions?: boolean };
      const r = await deps.auth.resetPassword(p.id, { actorId: p.adminId, revokeSessions: b.revokeSessions ?? p.revokeDefault, keepSessionId: p.keep });
      // Shown once to the administrator; nothing on the way may keep a copy.
      reply.header("cache-control", "no-store");
      return { temporaryPassword: r.temporaryPassword, sessionsRevoked: r.sessionsRevoked };
    },
  );

  api.post(
    "/admin/users/:id/password/require-change",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: { type: ["object", "null"], additionalProperties: false, properties: { required: { type: "boolean" } } },
      },
    },
    async (req, reply) => {
      const p = await passwordAction(req, reply);
      if (!p) return reply;
      const required = ((req.body ?? {}) as { required?: boolean }).required ?? true;
      return { user: await deps.auth.requirePasswordChange(p.id, required, p.adminId) };
    },
  );

  api.delete("/admin/users/:id/sessions", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req, reply) => {
    const p = await passwordAction(req, reply);
    if (!p) return reply;
    return { revoked: await deps.auth.revokeSessions(p.id, { actorId: p.adminId, keepSessionId: p.keep }) };
  });

  api.delete("/admin/users/:id/sessions/:session", { schema: { params: { type: "object", properties: { id: ID, session: ID } } } }, async (req, reply) => {
    const adminId = guards.requireAdmin(req);
    const { id, session } = req.params as { id: number; session: number };
    if (!(await deps.auth.revokeSession(id, session, adminId))) return reply.code(404).send({ error: { code: "not_found", message: "no such session" } });
    return { ok: true };
  });

  api.delete("/admin/users/:id/api-keys/:key", { schema: { params: { type: "object", properties: { id: ID, key: ID } } } }, async (req, reply) => {
    const adminId = guards.requireAdmin(req);
    const { id, key } = req.params as { id: number; key: number };
    if (!(await deps.auth.revokeApiKey(id, key, adminId))) return reply.code(404).send({ error: { code: "not_found", message: "no such active API key" } });
    return { ok: true };
  });

  // "Why can X see this?": the user's compiled access as a matrix, studio-wide or inside one project.
  api.get(
    "/admin/users/:id/access",
    { schema: { params: { type: "object", properties: { id: ID } }, querystring: { type: "object", properties: { project: ID } } } },
    async (req, reply) => {
      guards.requireAdmin(req);
      const id = (req.params as { id: number }).id;
      const user = await deps.auth.getUser(id);
      if (!user) return reply.code(404).send({ error: { code: "not_found", message: `user ${id} does not exist` } });
      const project = (req.query as { project?: number }).project ?? null;
      const report = await deps.perms.report(user, await guards.schema(), project);
      // Where the access comes from ("view as user", plan A7): the person's roles (directly or through a group, studio-wide
      // or in one project; inside a project only the ones that count there, as the matrix) and the projects they are a
      // member of.
      const [roles, member] = await Promise.all([
        deps.pool.query(
          `SELECT r.key, r.name, ra.project_id, g.key AS group_key, g.name AS group_name FROM role_assignments ra
           JOIN roles r ON r.id = ra.role_id LEFT JOIN groups g ON g.id = ra.group_id
           WHERE (ra.user_id = $1 OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = $1))
             AND ($2::bigint IS NULL OR ra.project_id IS NULL OR ra.project_id = $2::bigint)
           ORDER BY ra.project_id NULLS FIRST, r.key, g.key NULLS FIRST`,
          [id, project],
        ),
        deps.pool.query("SELECT project_id FROM project_members WHERE user_id = $1 ORDER BY project_id", [id]),
      ]);
      return {
        ...report,
        roles: roles.rows.map((r) => ({
          key: r.key,
          name: r.name,
          project: r.project_id === null ? null : Number(r.project_id),
          group: r.group_key === null ? null : { key: r.group_key, name: r.group_name },
        })),
        memberOf: member.rows.map((r) => Number(r.project_id)),
      };
    },
  );

  api.get("/admin/groups", async (req) => {
    guards.requireAdmin(req);
    const r = await deps.pool.query(
      `SELECT g.key, g.name, coalesce(array_agg(m.user_id ORDER BY m.user_id) FILTER (WHERE m.user_id IS NOT NULL), '{}') AS members
       FROM groups g LEFT JOIN group_members m ON m.group_id = g.id GROUP BY g.id ORDER BY g.key`,
    );
    return { groups: r.rows.map((g) => ({ key: g.key, name: g.name, members: (g.members as string[]).map(Number) })) };
  });

  api.post(
    "/admin/groups",
    { schema: { body: { type: "object", required: ["key", "name"], additionalProperties: false, properties: { key: KEY, name: { type: "string", minLength: 1, maxLength: 200 } } } } },
    async (req, reply) => {
      guards.requireAdmin(req);
      const { key, name } = req.body as { key: string; name: string };
      return reply.code(201).send({ id: await deps.perms.createGroup(key, name) });
    },
  );

  api.post(
    "/admin/groups/:key/members",
    { schema: { params: { type: "object", properties: { key: KEY } }, body: { type: "object", required: ["userId"], additionalProperties: false, properties: { userId: ID, remove: { type: "boolean" } } } } },
    async (req) => {
      guards.requireAdmin(req);
      const { key } = req.params as { key: string };
      const { userId, remove } = req.body as { userId: number; remove?: boolean };
      if (remove) await deps.perms.removeMember(key, userId);
      else await deps.perms.addMember(key, userId);
      return { ok: true };
    },
  );

  api.put(
    "/admin/roles/:key",
    {
      schema: {
        params: { type: "object", properties: { key: KEY } },
        body: {
          type: "object",
          required: ["name", "rules"],
          additionalProperties: false,
          properties: { name: { type: "string", minLength: 1, maxLength: 200 }, rules: { type: "array" }, abilities: { type: "array", maxItems: 20, items: { enum: [...ROLE_ABILITIES] } } },
        },
      },
    },
    async (req) => {
      const adminId = guards.requireAdmin(req);
      const { key } = req.params as { key: string };
      const { name, rules, abilities } = req.body as { name: string; rules: unknown; abilities?: unknown };
      await deps.perms.saveRole(key, name, rules, abilities, adminId);
      return { ok: true };
    },
  );

  api.get("/admin/roles", async (req) => {
    guards.requireAdmin(req);
    const roles = await deps.pool.query("SELECT key, name, rules, abilities, builtin FROM roles ORDER BY builtin DESC, key");
    const assignments = await deps.pool.query(
      `SELECT r.key AS role, ra.user_id, g.key AS group_key, ra.project_id FROM role_assignments ra
       JOIN roles r ON r.id = ra.role_id LEFT JOIN groups g ON g.id = ra.group_id ORDER BY r.key, ra.id`,
    );
    return {
      roles: roles.rows,
      assignments: assignments.rows.map((a) => ({ role: a.role, userId: a.user_id, group: a.group_key, projectId: a.project_id })),
    };
  });

  api.post(
    "/admin/roles/:key/assignments",
    {
      schema: {
        params: { type: "object", properties: { key: KEY } },
        body: {
          type: "object",
          additionalProperties: false,
          properties: { userId: ID, group: KEY, projectId: { anyOf: [ID, { type: "null" }] }, remove: { type: "boolean" } },
          oneOf: [{ required: ["userId"] }, { required: ["group"] }],
        },
      },
    },
    async (req) => {
      guards.requireAdmin(req);
      const { key } = req.params as { key: string };
      const b = req.body as { userId?: number; group?: string; projectId?: number | null; remove?: boolean };
      const to = b.userId !== undefined ? { userId: b.userId } : { groupKey: b.group! };
      if (b.remove) await deps.perms.unassignRole(key, to, b.projectId ?? null);
      else await deps.perms.assignRole(key, to, b.projectId ?? null);
      return { ok: true };
    },
  );
}

/**
 * What a browser's stored data is valid for (ADR-0057, ADR-0060): the epoch is the server version and the permissions
 * version (roles, groups, memberships, accounts), and a client clears its whole store when it differs. Schema changes
 * are told per type instead: `typeVersions` moves for the types a change touched, so a client drops only what views of
 * those types stored, and `metaVersion` moves with every metadata change, for the stored schema documents.
 */
async function cacheState(deps: ApiDeps): Promise<{ cacheEpoch: string; metaVersion: number; typeVersions: Record<string, number> }> {
  const r = await deps.pool.query("SELECT (SELECT version FROM meta_version) AS meta, (SELECT version FROM permissions_version) AS perms");
  const row = r.rows[0] as { meta: number | string | null; perms: number | string | null };
  return { cacheEpoch: `${deps.version ?? "dev"}:${row.perms ?? 0}`, metaVersion: Number(row.meta ?? 0), typeVersions: await schemaTypeVersions(deps.pool) };
}
