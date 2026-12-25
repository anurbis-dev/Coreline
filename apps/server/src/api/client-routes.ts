// The client review site's API and its administration (ADR-0098). Client routes run with the client's own Access,
// built from what is shared with its groups; admin routes are for administrators only.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { PROJECT_TYPE, type LoadedSchema } from "../meta/meta.ts";
import type { Authenticated, AuthService } from "../auth/auth.ts";
import { PermissionError, type PermissionService } from "../auth/permissions.ts";
import { MAX_LIMIT, queryRecords } from "../data/query.ts";
import { computeColumns, MAX_COLUMN_IDS, THUMBNAIL_KEY, type PictureSource } from "../data/columns.ts";
import { loadSettings } from "../settings.ts";
import { resolveSharing } from "../clients/config.ts";
import { clientAccess } from "../clients/access.ts";
import { ClientService, type Invite } from "../clients/service.ts";
import { FeedbackError, FeedbackService, MAX_NOTE_TEXT, type Decision } from "../clients/feedback.ts";
import { LoginLimiter, sessionCookieHeaders, signedInBody } from "./auth-routes.ts";
import { SESSION_DAYS } from "../auth/auth.ts";

interface ClientRouteDeps {
  pool: pg.Pool;
  auth: AuthService;
  perms: PermissionService;
  secureCookies: boolean;
  signedIn(req: FastifyRequest): Authenticated;
  requireAdmin(req: FastifyRequest): number;
  schema(): Promise<LoadedSchema>;
  /** Signs thumbnail URLs; without it items carry no thumbnail. */
  files?: PictureSource;
}

/** How many leading items of a shared container are tried for its cover picture on the client's home. */
const COVER_TRIES = 4;

const ID = { type: "integer", minimum: 1 } as const;
const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const LOGIN = { type: "string", minLength: 1, maxLength: 64 } as const;
const NAME = { type: "string", minLength: 1, maxLength: 200 } as const;
/** Where the client site opens an invite; the token is in the fragment, so it never reaches a server log. */
export const INVITE_PATH = "/client/invite";

const inviteBody = (invite: Invite) => ({ ...invite, path: `${INVITE_PATH}#${invite.token}` });

export function registerClientRoutes(api: FastifyInstance, deps: ClientRouteDeps): void {
  const clients = new ClientService(deps.pool, deps.auth);
  const feedback = new FeedbackService(deps.pool);
  // Invite links are 256-bit, so this only brakes a runaway client: 10 failures per address in 15 minutes.
  const inviteLimiter = new LoginLimiter(10);

  /** The signed-in client account; studio accounts have the studio app. */
  const clientOf = (req: FastifyRequest) => {
    const a = deps.signedIn(req);
    if (a.user.kind !== "client") throw new PermissionError("client accounts only");
    return a.user;
  };
  const view = async (req: FastifyRequest) => {
    const user = clientOf(req);
    const schema = await deps.schema();
    const { sharing, scope } = await deps.perms.clientScope(user, schema);
    return { schema, sharing, scope, access: clientAccess(user, schema, sharing, scope) };
  };
  const read = async (v: Awaited<ReturnType<typeof view>>, type: string, ids: number[]) => {
    const out = new Map<number, Record<string, unknown>>();
    if (!ids.length || !v.access.schema.types.has(type)) return out;
    // In pages of MAX_LIMIT: a list holds up to 1,000 items, and a client may have more containers of one type.
    for (let i = 0; i < ids.length; i += MAX_LIMIT) {
      const page = ids.slice(i, i + MAX_LIMIT);
      const res = await queryRecords(deps.pool, v.schema, { type, filter: { field: "id", op: "in", value: page }, limit: page.length }, v.access);
      for (const r of res.records) out.set(r.id, r.fields);
    }
    return out;
  };

  /**
   * Thumbnails (ADR-0028) of records of one type through the client's own Access: a source the client may not see is
   * skipped, and the URLs are signed for this response only.
   */
  const thumbnails = async (v: Awaited<ReturnType<typeof view>>, type: string, ids: number[]) => {
    const out = new Map<number, unknown>();
    if (!ids.length || !deps.files || !v.access.schema.types.has(type)) return out;
    for (let i = 0; i < ids.length; i += MAX_COLUMN_IDS) {
      const values = await computeColumns(deps.pool, v.schema, v.access, type, ids.slice(i, i + MAX_COLUMN_IDS), [{ thumbnail: true }], undefined, deps.files);
      for (const [id, cols] of values) if (cols[THUMBNAIL_KEY]) out.set(id, cols[THUMBNAIL_KEY]);
    }
    return out;
  };
  /**
   * How the client site names and labels what it shows: per type, its labels, its display field when the client may
   * see it, and the visible non-built-in fields in schema order (key, label, type). Nothing the client cannot read.
   */
  const describeTypes = (v: Awaited<ReturnType<typeof view>>, types: string[]) =>
    Object.fromEntries(
      types.flatMap((key) => {
        const t = v.access.schema.types.get(key);
        if (!t) return [];
        const fields = [...t.fields].filter(([, f]) => !f.builtin).map(([k, f]) => ({ key: k, label: f.label, type: f.def.type }));
        return [[key, { label: t.label, labelPlural: t.labelPlural, displayField: t.displayField && t.fields.has(t.displayField) ? t.displayField : null, fields }]];
      }),
    );

  // --- The client site -----------------------------------------------------------------------

  api.post(
    "/client/invite/accept",
    {
      schema: {
        body: {
          type: "object",
          required: ["token", "password"],
          additionalProperties: false,
          properties: { token: { type: "string", minLength: 1, maxLength: 200 }, password: { type: "string", minLength: 1, maxLength: 1000 }, returnToken: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { token: string; password: string; returnToken?: boolean };
      const keys = [`invite:${req.ip}`];
      if (inviteLimiter.blocked(keys)) return reply.code(429).send({ error: { code: "too_many_attempts", message: "too many attempts, try again later" } });
      const session = await clients.acceptInvite(body.token, body.password, { userAgent: req.headers["user-agent"] });
      if (!session) {
        inviteLimiter.fail(keys);
        return reply.code(404).send({ error: { code: "invite_invalid", message: "this invite link was used, has expired or was replaced; ask the studio for a new one" } });
      }
      reply.header("set-cookie", sessionCookieHeaders(session.token, SESSION_DAYS * 24 * 3600, deps.secureCookies));
      return signedInBody(session, body.returnToken);
    },
  );

  // The client's projects and what is shared in each.
  api.get("/client/home", async (req) => {
    const v = await view(req);
    const projects = await read(v, PROJECT_TYPE, v.scope.projects);
    const byType = new Map<string, number[]>();
    for (const c of v.scope.containers) byType.set(c.type, [...(byType.get(c.type) ?? []), c.id]);
    const records = new Map<string, Map<number, Record<string, unknown>>>();
    for (const [type, ids] of byType) records.set(type, await read(v, type, ids));
    // A cover per container: the first of its leading items that has a thumbnail.
    const covers = new Map<string, unknown>();
    const leadByType = new Map<string, number[]>();
    for (const c of v.scope.containers) {
      const itemType = v.sharing.containers.get(c.type)?.itemType;
      if (itemType) leadByType.set(itemType, [...(leadByType.get(itemType) ?? []), ...c.items.slice(0, COVER_TRIES)]);
    }
    for (const [itemType, ids] of leadByType) {
      const pics = await thumbnails(v, itemType, [...new Set(ids)]);
      for (const c of v.scope.containers) {
        if (v.sharing.containers.get(c.type)?.itemType !== itemType) continue;
        const first = c.items.slice(0, COVER_TRIES).find((i) => pics.has(i));
        if (first !== undefined) covers.set(`${c.type}:${c.id}`, pics.get(first));
      }
    }
    return {
      user: { id: v.access.user.id, name: v.access.user.name, login: v.access.user.login },
      types: describeTypes(v, [PROJECT_TYPE, ...byType.keys()]),
      projects: v.scope.projects
        .filter((p) => projects.has(p))
        .map((p) => ({
          id: p,
          fields: projects.get(p),
          shared: v.scope.containers
            .filter((c) => c.projectId === p && records.get(c.type)?.has(c.id))
            .map((c) => ({ type: c.type, id: c.id, fields: records.get(c.type)!.get(c.id), items: c.items.length, sharedAt: c.sharedAt, cover: covers.get(`${c.type}:${c.id}`) ?? null })),
        })),
    };
  });

  // One shared container and its items in list order. 404 alike for a record that is not shared and one that does not exist.
  api.get("/client/containers/:type/:id", { schema: { params: { type: "object", properties: { type: KEY, id: ID } } } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    const v = await view(req);
    const c = v.scope.containers.find((x) => x.type === type && x.id === id);
    const container = c ? (await read(v, type, [id])).get(id) : undefined;
    if (!c || !container) return reply.code(404).send({ error: { code: "not_found", message: "not shared with you" } });
    const itemType = v.sharing.containers.get(type)!.itemType;
    const items = await read(v, itemType, c.items);
    const pics = await thumbnails(v, itemType, c.items.filter((i) => items.has(i)));
    const project = (await read(v, PROJECT_TYPE, [c.projectId])).get(c.projectId) ?? null;
    return {
      types: describeTypes(v, [PROJECT_TYPE, type, itemType]),
      container: { type, id, fields: container, sharedAt: c.sharedAt },
      project: project && { id: c.projectId, fields: project },
      items: c.items.filter((i) => items.has(i)).map((i) => ({ type: itemType, id: i, fields: items.get(i), thumbnail: pics.get(i) ?? null })),
    };
  });

  // --- Client feedback (ADR-0099) ------------------------------------------------------------

  const itemParams = { type: "object", properties: { type: KEY, id: ID } } as const;
  const TEXT = { type: "string", minLength: 1, maxLength: MAX_NOTE_TEXT } as const;
  /** Answers a feedback refusal with its status and code. */
  const answer = async <T>(reply: FastifyReply, fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof FeedbackError) return reply.code(e.status).send({ error: { code: e.code, message: e.message } });
      throw e;
    }
  };

  // The decision and the client thread on one shared item.
  api.get("/client/items/:type/:id/feedback", { schema: { params: itemParams } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    const v = await view(req);
    return answer(reply, () => feedback.clientFeedback(v.schema, v.sharing, v.scope, v.access.user, type, id));
  });

  // Approve or request changes, with an optional comment; the latest decision counts, and it can be changed.
  api.put(
    "/client/items/:type/:id/decision",
    {
      schema: {
        params: itemParams,
        body: { type: "object", required: ["decision"], additionalProperties: false, properties: { decision: { enum: ["approve", "changes"] }, comment: { type: ["string", "null"], maxLength: MAX_NOTE_TEXT } } },
      },
    },
    async (req, reply) => {
      const { type, id } = req.params as { type: string; id: number };
      const b = req.body as { decision: Decision; comment?: string | null };
      const v = await view(req);
      return answer(reply, async () => {
        await feedback.decide(v.schema, v.sharing, v.scope, v.access, type, id, b.decision, b.comment ?? null);
        return feedback.clientFeedback(v.schema, v.sharing, v.scope, v.access.user, type, id);
      });
    },
  );

  // A client note on a shared item, or a reply in a thread the client sees.
  api.post(
    "/client/items/:type/:id/notes",
    { schema: { params: itemParams, body: { type: "object", required: ["text"], additionalProperties: false, properties: { text: TEXT, replyTo: { anyOf: [ID, { type: "null" }] } } } } },
    async (req, reply) => {
      const { type, id } = req.params as { type: string; id: number };
      const b = req.body as { text: string; replyTo?: number | null };
      const v = await view(req);
      return answer(reply, async () => {
        await feedback.addClientNote(v.schema, v.sharing, v.scope, v.access, type, id, b.text, b.replyTo ?? null);
        return reply.code(201).send(await feedback.clientFeedback(v.schema, v.sharing, v.scope, v.access.user, type, id));
      });
    },
  );

  /** A studio reader: their own Access and the sharing setting. */
  const studio = async (req: FastifyRequest) => {
    const user = deps.signedIn(req).user;
    if (user.kind === "client") throw new PermissionError("studio accounts only");
    const schema = await deps.schema();
    return { schema, access: await deps.perms.accessFor(user, schema), sharing: resolveSharing(schema, (await loadSettings(deps.pool))["client.sharing"]) };
  };

  // What clients said about one item: the decision and every client thread note the reader may see.
  api.get("/client-feedback/:type/:id", { schema: { params: itemParams } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    const s = await studio(req);
    return answer(reply, () => feedback.studioFeedback(s.schema, s.sharing, s.access, type, id));
  });

  // A studio reply to the client: always client-visible, in the replied note's thread or for a group (null: every group).
  api.post(
    "/client-feedback/:type/:id/replies",
    {
      schema: {
        params: itemParams,
        body: { type: "object", required: ["text"], additionalProperties: false, properties: { text: TEXT, replyTo: { anyOf: [ID, { type: "null" }] }, group: { anyOf: [ID, { type: "null" }] } } },
      },
    },
    async (req, reply) => {
      const { type, id } = req.params as { type: string; id: number };
      const b = req.body as { text: string; replyTo?: number | null; group?: number | null };
      const s = await studio(req);
      return answer(reply, async () => {
        await feedback.studioReply(s.schema, s.sharing, s.access, type, id, b.text, b.replyTo ?? null, b.group ?? null);
        return reply.code(201).send(await feedback.studioFeedback(s.schema, s.sharing, s.access, type, id));
      });
    },
  );

  // Per item of a shared container: decisions and client notes (the CLI's `coreline client-feedback`).
  api.get("/client-feedback/containers/:type/:id", { schema: { params: itemParams } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    const s = await studio(req);
    return answer(reply, () => feedback.containerFeedback(s.schema, s.sharing, s.access, type, id));
  });

  // --- Administration ------------------------------------------------------------------------

  // The sharing setting as it resolves against the schema now, with what it leaves out.
  api.get("/admin/client-sharing", async (req) => {
    deps.requireAdmin(req);
    const r = resolveSharing(await deps.schema(), (await loadSettings(deps.pool))["client.sharing"]);
    return {
      containers: [...r.containers.values()].map((c) => ({ type: c.type, items: c.items, itemType: c.itemType, fields: [...c.fields] })),
      items: Object.fromEntries([...r.items].map(([t, f]) => [t, { fields: [...f], decision: r.decisions.get(t) ?? null }])),
      notes: r.notes,
      project: { fields: [...r.project] },
      problems: r.problems,
    };
  });

  api.get("/admin/clients", async (req) => {
    deps.requireAdmin(req);
    return { clients: await clients.listClients() };
  });

  api.post(
    "/admin/clients",
    { schema: { body: { type: "object", required: ["login", "name"], additionalProperties: false, properties: { login: LOGIN, name: NAME, email: { type: ["string", "null"], maxLength: 320 } } } } },
    async (req, reply) => {
      const actor = deps.requireAdmin(req);
      const { user, invite } = await clients.createClient(req.body as { login: string; name: string; email?: string | null }, actor);
      return reply.code(201).send({ user, invite: inviteBody(invite) });
    },
  );

  api.post("/admin/clients/:id/invite", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req) => {
    const actor = deps.requireAdmin(req);
    return { invite: inviteBody(await clients.invite((req.params as { id: number }).id, actor)) };
  });

  api.post("/admin/clients/:id/revoke", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req) => {
    const actor = deps.requireAdmin(req);
    return clients.revoke((req.params as { id: number }).id, actor);
  });

  api.get("/admin/client-groups", { schema: { querystring: { type: "object", properties: { project: ID } } } }, async (req) => {
    deps.requireAdmin(req);
    return { groups: await clients.listGroups((req.query as { project?: number }).project) };
  });

  api.post(
    "/admin/client-groups",
    { schema: { body: { type: "object", required: ["project", "name"], additionalProperties: false, properties: { project: ID, name: NAME } } } },
    async (req, reply) => {
      const actor = deps.requireAdmin(req);
      const b = req.body as { project: number; name: string };
      return reply.code(201).send({ group: await clients.createGroup(b.project, b.name, actor) });
    },
  );

  const groupParams = { type: "object", properties: { id: ID } } as const;
  api.get("/admin/client-groups/:id", { schema: { params: groupParams } }, async (req) => {
    deps.requireAdmin(req);
    return { group: await clients.getGroup((req.params as { id: number }).id) };
  });

  api.patch(
    "/admin/client-groups/:id",
    { schema: { params: groupParams, body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: NAME } } } },
    async (req) => {
      const actor = deps.requireAdmin(req);
      return { group: await clients.renameGroup((req.params as { id: number }).id, (req.body as { name: string }).name, actor) };
    },
  );

  api.delete("/admin/client-groups/:id", { schema: { params: groupParams } }, async (req) => {
    const actor = deps.requireAdmin(req);
    await clients.deleteGroup((req.params as { id: number }).id, actor);
    return { ok: true };
  });

  const memberParams = { type: "object", properties: { id: ID, user: ID } } as const;
  api.put("/admin/client-groups/:id/members/:user", { schema: { params: memberParams } }, async (req) => {
    const actor = deps.requireAdmin(req);
    const p = req.params as { id: number; user: number };
    return { group: await clients.addMember(p.id, p.user, actor) };
  });
  api.delete("/admin/client-groups/:id/members/:user", { schema: { params: memberParams } }, async (req) => {
    const actor = deps.requireAdmin(req);
    const p = req.params as { id: number; user: number };
    return { group: await clients.removeMember(p.id, p.user, actor) };
  });

  const shareParams = { type: "object", properties: { id: ID, type: KEY, record: ID } } as const;
  api.put("/admin/client-groups/:id/shares/:type/:record", { schema: { params: shareParams } }, async (req) => {
    const actor = deps.requireAdmin(req);
    const p = req.params as { id: number; type: string; record: number };
    const schema = await deps.schema();
    const sharing = resolveSharing(schema, (await loadSettings(deps.pool))["client.sharing"]);
    return { group: await clients.share(p.id, p.type, p.record, schema, sharing, actor) };
  });
  api.delete("/admin/client-groups/:id/shares/:type/:record", { schema: { params: shareParams } }, async (req) => {
    const actor = deps.requireAdmin(req);
    const p = req.params as { id: number; type: string; record: number };
    return { group: await clients.unshare(p.id, p.type, p.record, actor) };
  });
}
