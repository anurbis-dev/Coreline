// The client review site's API and its administration (ADR-0098). Client routes run with the client's own Access,
// built from what is shared with its groups; admin routes are for administrators only.

import { localizeSchema } from "../meta/localize.ts";
import { languageOf } from "./language.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { LoadedSchema } from "../meta/meta.ts";
import type { Authenticated, AuthService } from "../auth/auth.ts";
import { PermissionError, type PermissionService } from "../auth/permissions.ts";
import type { PictureSource } from "../data/columns.ts";
import { loadSettings } from "../settings.ts";
import { resolveSharing } from "../clients/config.ts";
import { clientAccess, containersOnSite } from "../clients/access.ts";
import { ClientService, type Invite } from "../clients/service.ts";
import { ClientViews, journalHead } from "../clients/views.ts";
import { listNotices, markNoticesRead } from "../clients/notifications.ts";
import { CLIENT_PICTURE_TYPES, FeedbackError, FeedbackService, MAX_CLIENT_PICTURE, MAX_NOTE_TEXT, type Decision, type FeedbackFiles, type ModelView, type NoteFrame, MAX_VIEW_HIDDEN } from "../clients/feedback.ts";
import { FileError } from "../files/files.ts";
import { LoginLimiter, maxAge, sessionCookieHeaders, signedInBody } from "./auth-routes.ts";

interface ClientRouteDeps {
  pool: pg.Pool;
  auth: AuthService;
  perms: PermissionService;
  secureCookies: boolean;
  signedIn(req: FastifyRequest): Authenticated;
  requireAdmin(req: FastifyRequest): number;
  schema(): Promise<LoadedSchema>;
  /** Signs thumbnail and attachment URLs and stores client drawings; without it items carry no thumbnail and clients cannot draw. */
  files?: PictureSource & FeedbackFiles;
}

const ID = { type: "integer", minimum: 1 } as const;
const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const LOGIN = { type: "string", minLength: 1, maxLength: 64 } as const;
const NAME = { type: "string", minLength: 1, maxLength: 200 } as const;
/** Where the client site opens an invite; the token is in the fragment, so it never reaches a server log. */
export const INVITE_PATH = "/client/invite";

const inviteBody = (invite: Invite) => ({ ...invite, path: `${INVITE_PATH}#${invite.token}` });

export function registerClientRoutes(api: FastifyInstance, deps: ClientRouteDeps): void {
  const clients = new ClientService(deps.pool, deps.auth);
  const feedback = new FeedbackService(deps.pool, deps.files ?? null);
  const views = new ClientViews(deps.pool, deps.files);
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
    // Names in the reader's language (ADR-0119).
    const schema = localizeSchema(await deps.schema(), languageOf(req));
    const { sharing, scope } = await deps.perms.clientScope(user, schema);
    return { schema, sharing, scope, access: clientAccess(user, schema, sharing, scope) };
  };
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
      reply.header("set-cookie", sessionCookieHeaders(session.token, maxAge(session.expiresAt), deps.secureCookies));
      return signedInBody(session, body.returnToken);
    },
  );

  // The client's projects and what is shared in each. `seq`: the journal position the body reflects, the `since` with
  // which the page subscribes to the client channel (slice 5). Read first, so no change after it is missed.
  api.get("/client/home", async (req) => {
    const seq = await journalHead(deps.pool);
    const v = await view(req);
    return { seq, ...(await views.home(v)) };
  });

  // One shared container and its items in list order. 404 alike for a record that is not shared and one that does not exist.
  api.get("/client/containers/:type/:id", { schema: { params: { type: "object", properties: { type: KEY, id: ID } } } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    const seq = await journalHead(deps.pool);
    const body = await views.container(await view(req), type, id);
    if (!body) return reply.code(404).send({ error: { code: "not_found", message: "not shared with you" } });
    return { seq, ...body };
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
      // Upload limits (size, per day, unfinished uploads) refuse a picture as they refuse any upload.
      if (e instanceof FileError) return reply.code(e.status).send({ error: { code: e.status === 429 ? "upload_limit" : "file_refused", message: e.message } });
      throw e;
    }
  };
  /**
   * Where a note or drawing was made: the item's file field and either seconds from the start with the frame rate
   * (slice 4b) or a 3D view (ADR-0102). One object schema, not anyOf branches, so Fastify's removeAdditional cannot
   * strip one branch's keys while trying another; the feedback service requires exactly one of `t` and `view`.
   */
  const VEC3 = { type: "array", minItems: 3, maxItems: 3, items: { type: "number" } } as const;
  const VIEW = {
    type: "object",
    required: ["cam"],
    additionalProperties: false,
    properties: {
      cam: {
        type: "object",
        required: ["p", "t"],
        additionalProperties: false,
        properties: { p: VEC3, t: VEC3, fov: { type: "number", minimum: 1, maximum: 179 }, turns: { type: "integer", minimum: 0, maximum: 3 } },
      },
      hidden: { anyOf: [{ type: "array", maxItems: MAX_VIEW_HIDDEN, items: { type: "integer", minimum: 0, maximum: 9999999 } }, { type: "null" }] },
      explode: { anyOf: [{ type: "number", minimum: 0, maximum: 1 }, { type: "null" }] },
      anim: {
        anyOf: [
          { type: "object", required: ["clip", "t"], additionalProperties: false, properties: { clip: { type: "integer", minimum: 0, maximum: 10000 }, t: { type: "number", minimum: 0, maximum: 1e7 } } },
          { type: "null" },
        ],
      },
    },
  } as const;
  const FRAME = {
    anyOf: [
      {
        type: "object",
        required: ["field"],
        additionalProperties: false,
        properties: { field: KEY, t: { type: "number", minimum: 0, maximum: 1e7 }, fps: { anyOf: [{ type: "number", exclusiveMinimum: 0, maximum: 1000 }, { type: "null" }] }, view: VIEW },
      },
      { type: "null" },
    ],
  } as const;
  type FrameBody = { field: string; t?: number; fps?: number | null; view?: unknown };
  /** A frame body as the service takes it; one with both or neither of a time and a view is refused (400). */
  const frameOf = (f: FrameBody | null | undefined): NoteFrame | null => {
    if (!f) return null;
    if ((f.t === undefined) === (f.view === undefined)) throw new FeedbackError(400, "invalid", "a frame has either a time (t) or a 3D view (view)");
    return f.view !== undefined ? { field: f.field, view: f.view as ModelView } : { field: f.field, t: f.t as number, fps: f.fps ?? null };
  };

  // A client's flattened drawing arrives as the picture's own bytes (PNG or JPEG), never buffered past the limit.
  api.addContentTypeParser(CLIENT_PICTURE_TYPES, { parseAs: "buffer", bodyLimit: MAX_CLIENT_PICTURE }, (_req, body, done) => done(null, body));

  // The decision and the client thread on one shared item.
  api.get("/client/items/:type/:id/feedback", { schema: { params: itemParams } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    const seq = await journalHead(deps.pool);
    const v = await view(req);
    return answer(reply, async () => ({ seq, ...(await feedback.clientFeedback(v.schema, v.sharing, v.scope, v.access.user, type, id)) }));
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

  // A client's drawing (slice 4b): the flattened picture, stored for a note on this shared item. The note attaches it.
  api.post(
    "/client/items/:type/:id/pictures",
    { bodyLimit: MAX_CLIENT_PICTURE, schema: { params: itemParams, querystring: { type: "object", additionalProperties: false, properties: { name: { type: "string", maxLength: 200 } } } } },
    async (req, reply) => {
      const { type, id } = req.params as { type: string; id: number };
      const mime = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      const v = await view(req);
      return answer(reply, async () => {
        if (!Buffer.isBuffer(req.body)) throw new FeedbackError(415, "invalid_picture", "send a PNG or JPEG picture as the request body");
        const picture = await feedback.storeClientPicture(v.schema, v.sharing, v.scope, v.access.user, type, id, mime, req.body, (req.query as { name?: string }).name);
        return reply.code(201).send(picture);
      });
    },
  );

  // A client note on a shared item, or a reply in a thread the client sees; with a drawing, the picture and its frame.
  api.post(
    "/client/items/:type/:id/notes",
    {
      schema: {
        params: itemParams,
        body: { type: "object", required: ["text"], additionalProperties: false, properties: { text: TEXT, replyTo: { anyOf: [ID, { type: "null" }] }, attachment: { anyOf: [ID, { type: "null" }] }, frame: FRAME } },
      },
    },
    async (req, reply) => {
      const { type, id } = req.params as { type: string; id: number };
      const b = req.body as { text: string; replyTo?: number | null; attachment?: number | null; frame?: FrameBody | null };
      const v = await view(req);
      return answer(reply, async () => {
        await feedback.addClientNote(v.schema, v.sharing, v.scope, v.access, type, id, b.text, b.replyTo ?? null, { attachment: b.attachment ?? null, frame: frameOf(b.frame) });
        return reply.code(201).send(await feedback.clientFeedback(v.schema, v.sharing, v.scope, v.access.user, type, id));
      });
    },
  );

  // --- Client notifications (ADR-0100) -------------------------------------------------------

  // The latest notices, each checked against what the client may see now; the header badge counts `unread`.
  api.get("/client/notifications", async (req) => listNotices(deps.pool, feedback, views, await view(req)));

  // Marks notices read: the given ids (only the client's own), or all.
  api.post(
    "/client/notifications/read",
    { schema: { body: { type: "object", additionalProperties: false, properties: { ids: { type: "array", maxItems: 200, items: ID }, all: { type: "boolean" } } } } },
    async (req, reply) => {
      const user = clientOf(req);
      const b = req.body as { ids?: number[]; all?: boolean };
      if (!b.all && !b.ids?.length) return reply.code(400).send({ error: { code: "invalid", message: "give ids or all: true" } });
      await markNoticesRead(deps.pool, user.id, b.all ? "all" : b.ids!);
      return { ok: true };
    },
  );

  /** A studio reader: their own Access and the sharing setting. */
  const studio = async (req: FastifyRequest) => {
    const user = deps.signedIn(req).user;
    if (user.kind === "client") throw new PermissionError("studio accounts only");
    const schema = localizeSchema(await deps.schema(), languageOf(req));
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
        body: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: { text: TEXT, replyTo: { anyOf: [ID, { type: "null" }] }, group: { anyOf: [ID, { type: "null" }] }, attachment: { anyOf: [ID, { type: "null" }] } },
        },
      },
    },
    async (req, reply) => {
      const { type, id } = req.params as { type: string; id: number };
      const b = req.body as { text: string; replyTo?: number | null; group?: number | null; attachment?: number | null };
      const s = await studio(req);
      return answer(reply, async () => {
        await feedback.studioReply(s.schema, s.sharing, s.access, type, id, b.text, b.replyTo ?? null, b.group ?? null, b.attachment ?? null);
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
      containers: [...r.containers.values()].map((c) => ({ type: c.type, items: c.items, itemType: c.itemType, flag: c.flag, fields: [...c.fields] })),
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

  // What every client group of a project sees now: the containers on its client site, by the scope's own rules
  // (live, flag on, flag field used in the project), so the admin panel never lists one no client sees.
  api.get("/admin/client-site", { schema: { querystring: { type: "object", required: ["project"], properties: { project: ID } } } }, async (req) => {
    deps.requireAdmin(req);
    const schema = await deps.schema();
    const sharing = resolveSharing(schema, (await loadSettings(deps.pool))["client.sharing"]);
    const project = (req.query as { project: number }).project;
    const onSite = await containersOnSite(deps.pool, schema, sharing, [project], { sharedAt: true });
    return { containers: onSite.map((c) => ({ type: c.spec.type, id: c.record.id, sharedAt: c.sharedAt })) };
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
}
