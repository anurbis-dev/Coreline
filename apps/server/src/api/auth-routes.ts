// Sign-in, API keys, and administration of users, groups, and roles (ADR-0009).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Authenticated } from "../auth/auth.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { MIN_PASSWORD_LENGTH } from "../auth/password.ts";
import { ADMIN_ROLE, SESSION_DAYS, USER_COLUMNS } from "../auth/auth.ts";
import type { ApiDeps } from "./routes.ts";

export const SESSION_COOKIE = "coreline_session";
/** The cookie's name before the rename (ADR-0035): still accepted, and cleared on the next sign-in or sign-out. */
export const LEGACY_SESSION_COOKIE = "cuetrack_session";
const LOGIN = { type: "string", minLength: 1, maxLength: 64 } as const;
const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const ID = { type: "integer", minimum: 1 } as const;
const REF = { type: "object", required: ["type", "id"], additionalProperties: false, properties: { type: KEY, id: ID } } as const;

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

/**
 * Failed sign-ins per login and per address; blocks for the rest of the window after too many.
 * The address limit is much higher: a whole studio often shares one public address.
 */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly max: number;
  private readonly maxPerAddress: number;
  private readonly windowMs: number;

  constructor(max = 10, windowMs = 15 * 60 * 1000, maxPerAddress = 200) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxPerAddress = maxPerAddress;
  }

  blocked(keys: string[], now = Date.now()): boolean {
    return keys.some((k) => this.recent(k, now).length >= (k.startsWith("ip:") ? this.maxPerAddress : this.max));
  }

  fail(keys: string[], now = Date.now()): void {
    for (const k of keys) this.failures.set(k, [...this.recent(k, now), now]);
    if (this.failures.size > 100_000) this.failures.clear();
  }

  clear(key: string): void {
    this.failures.delete(key);
  }

  private recent(key: string, now: number): number[] {
    return (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
  }
}

interface Guards {
  signedIn(req: FastifyRequest): Authenticated;
  requireAdmin(req: FastifyRequest): number;
  /** The current schema, for the access report. */
  schema(): Promise<LoadedSchema>;
}

export function registerAuthRoutes(api: FastifyInstance, deps: ApiDeps, guards: Guards): void {
  const limiter = new LoginLimiter();
  const attributes = (maxAgeSeconds: number) => `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${deps.secureCookies ? "; Secure" : ""}`;
  // Every Set-Cookie also expires the cookie of the old name, so a browser keeps one session cookie.
  const cookie = (value: string, maxAgeSeconds: number) => [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}; ${attributes(maxAgeSeconds)}`,
    `${LEGACY_SESSION_COOKIE}=; ${attributes(0)}`,
  ];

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
      const session = await deps.auth.login(body.login, body.password);
      if (!session) {
        limiter.fail(keys);
        return reply.code(401).send({ error: { code: "unauthorized", message: "wrong login or password" } });
      }
      limiter.clear(keys[0]!);
      reply.header("set-cookie", cookie(session.token, SESSION_DAYS * 24 * 3600));
      // The token goes into the body only on request (scripts, the desktop agent); browsers rely on the HttpOnly cookie.
      return { user: session.user, expiresAt: session.expiresAt, ...(body.returnToken ? { token: session.token } : {}) };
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
      const session = login ? await deps.auth.localSession(login) : null;
      if (!session) return reply.code(404).send({ error: { code: "not_found", message: "local sign-in is not available" } });
      reply.header("set-cookie", cookie(session.token, SESSION_DAYS * 24 * 3600));
      const returnToken = (req.body as { returnToken?: boolean } | null)?.returnToken;
      return { user: session.user, expiresAt: session.expiresAt, ...(returnToken ? { token: session.token } : {}) };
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
    return { user: a.user, via: a.via };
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
    const r = await deps.pool.query(`SELECT ${USER_COLUMNS} FROM users u ORDER BY u.login`);
    return {
      users: r.rows.map((u) => ({
        id: u.id,
        login: u.login,
        name: u.name,
        email: u.email,
        isAdmin: u.is_admin,
        active: u.active,
        person: u.person_type ? { type: u.person_type, id: u.person_id } : null,
      })),
    };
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
            email: { type: ["string", "null"], maxLength: 320 },
            password: { type: "string", minLength: MIN_PASSWORD_LENGTH, maxLength: 1000 },
            isAdmin: { type: "boolean" },
            person: { anyOf: [REF, { type: "null" }] },
          },
        },
      },
    },
    async (req, reply) => {
      guards.requireAdmin(req);
      return reply.code(201).send({ user: await deps.auth.createUser(req.body as Parameters<ApiDeps["auth"]["createUser"]>[0]) });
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
            name: { type: "string", minLength: 1, maxLength: 200 },
            active: { type: "boolean" },
            isAdmin: { type: "boolean" },
            password: { type: "string", minLength: MIN_PASSWORD_LENGTH, maxLength: 1000 },
            person: { anyOf: [REF, { type: "null" }] },
          },
        },
      },
    },
    async (req, reply) => {
      const adminId = guards.requireAdmin(req);
      const id = (req.params as { id: number }).id;
      const b = req.body as { name?: string; active?: boolean; isAdmin?: boolean; password?: string; person?: { type: string; id: number } | null };
      if (id === adminId && (b.active === false || b.isAdmin === false)) {
        return reply.code(400).send({ error: { code: "invalid", message: "you cannot deactivate or demote yourself" } });
      }
      const user = await deps.auth.getUser(id);
      if (!user) return reply.code(404).send({ error: { code: "not_found", message: `user ${id} does not exist` } });
      // isAdmin is a shortcut for the user's own studio-wide assignment of the built-in Administrator role (ADR-0044);
      // an administrator through a group stays one. Deactivating or demoting the last administrator is refused.
      await deps.perms.keepingAnAdmin(async (c) => {
        await c.query(
          `UPDATE users SET name = coalesce($2, name), active = coalesce($3, active),
             person_type = CASE WHEN $4 THEN $5 ELSE person_type END, person_id = CASE WHEN $4 THEN $6 ELSE person_id END, updated_at = now()
           WHERE id = $1`,
          [id, b.name ?? null, b.active ?? null, "person" in b, b.person?.type ?? null, b.person?.id ?? null],
        );
        if (b.isAdmin === true) {
          await c.query("INSERT INTO role_assignments (role_id, user_id) SELECT id, $1 FROM roles WHERE key = $2 ON CONFLICT DO NOTHING", [id, ADMIN_ROLE]);
        } else if (b.isAdmin === false) {
          await c.query("DELETE FROM role_assignments WHERE user_id = $1 AND project_id IS NULL AND role_id = (SELECT id FROM roles WHERE key = $2)", [id, ADMIN_ROLE]);
        }
      });
      if (b.password) await deps.auth.setPassword(id, b.password);
      if (b.active === false) await deps.pool.query("DELETE FROM sessions WHERE user_id = $1", [id]);
      return { user: await deps.auth.getUser(id) };
    },
  );

  // "Why can X see this?": the user's compiled access as a matrix, studio-wide or inside one project.
  api.get(
    "/admin/users/:id/access",
    { schema: { params: { type: "object", properties: { id: ID } }, querystring: { type: "object", properties: { project: ID } } } },
    async (req, reply) => {
      guards.requireAdmin(req);
      const id = (req.params as { id: number }).id;
      const user = await deps.auth.getUser(id);
      if (!user) return reply.code(404).send({ error: { code: "not_found", message: `user ${id} does not exist` } });
      return deps.perms.report(user, await guards.schema(), (req.query as { project?: number }).project ?? null);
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
    { schema: { params: { type: "object", properties: { key: KEY } }, body: { type: "object", required: ["name", "rules"], additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 200 }, rules: { type: "array" } } } } },
    async (req) => {
      guards.requireAdmin(req);
      const { key } = req.params as { key: string };
      const { name, rules } = req.body as { name: string; rules: unknown };
      await deps.perms.saveRole(key, name, rules);
      return { ok: true };
    },
  );

  api.get("/admin/roles", async (req) => {
    guards.requireAdmin(req);
    const roles = await deps.pool.query("SELECT key, name, rules, builtin FROM roles ORDER BY builtin DESC, key");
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
