// Notifications over HTTP (ADR-0023).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access, PermissionService } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import {
  deleteRule,
  follow,
  INBOX_REASONS,
  listFollows,
  listNotifications,
  listRules,
  markRead,
  mutedRules,
  RULE_KINDS,
  saveRule,
  setMutedRules,
  unfollow,
  NotificationError,
  unreadCount,
} from "../notifications/notifications.ts";
import { previewRule } from "../notifications/notifier.ts";

interface Context {
  pool: pg.Pool;
  accessOf(req: FastifyRequest): Promise<Access>;
  requireAdmin(req: FastifyRequest): number;
  schema(): Promise<LoadedSchema>;
  perms: PermissionService;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const RECORD_PARAMS = { type: "object", properties: { type: KEY, id: { type: "integer", minimum: 1 } } } as const;

export function registerNotificationRoutes(api: FastifyInstance, ctx: Context): void {
  api.get(
    "/notifications",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { unread: { type: "boolean" }, before: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: 200 }, reason: { enum: ["", ...INBOX_REASONS] } },
        },
      },
    },
    async (req) => listNotifications(ctx.pool, await ctx.accessOf(req), req.query as Parameters<typeof listNotifications>[2]),
  );

  api.get("/notifications/unread", async (req) => ({ unread: await unreadCount(ctx.pool, (await ctx.accessOf(req)).user.id) }));

  api.post(
    "/notifications/read",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: { ids: { type: "array", maxItems: 1000, items: { type: "integer", minimum: 1 } }, all: { type: "boolean" } },
        },
      },
    },
    async (req) => ({ unread: await markRead(ctx.pool, (await ctx.accessOf(req)).user.id, req.body as { ids?: number[]; all?: boolean }) }),
  );

  // Rules are readable by everyone (to choose what to mute); only admins change them.
  api.get("/notification-rules", async (req) => {
    const access = await ctx.accessOf(req);
    return { rules: await listRules(ctx.pool), muted: await mutedRules(ctx.pool, access.user.id) };
  });

  api.put(
    "/notification-rules/:key",
    {
      schema: {
        params: { type: "object", properties: { key: KEY } },
        body: {
          type: "object",
          required: ["label", "kind", "entityType"],
          additionalProperties: false,
          properties: {
            label: { type: "string", minLength: 1, maxLength: 200 },
            kind: { type: "string", enum: [...RULE_KINDS] },
            entityType: KEY,
            field: { anyOf: [KEY, { type: "null" }] },
            // Recipient paths (ADR-0109): "assignees", "about:task.assignees", "entity:shot.^entity:task.assignees".
            notify: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 200, pattern: "^\\^?[a-z][a-z0-9_]*(:[a-z][a-z0-9_]*)?(\\.\\^?[a-z][a-z0-9_]*(:[a-z][a-z0-9_]*)?)*$" } },
            notifyGroups: { type: "array", maxItems: 20, items: KEY },
            values: { type: ["array", "null"], maxItems: 100 },
            enabled: { type: "boolean" },
          },
        },
      },
    },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      return saveRule(ctx.pool, await ctx.schema(), actor, (req.params as { key: string }).key, req.body as Parameters<typeof saveRule>[4]);
    },
  );

  // Who a rule would tell about a record now (ADR-0109), for checking paths and groups.
  api.get(
    "/notification-rules/:key/recipients",
    { schema: { params: { type: "object", properties: { key: KEY } }, querystring: { type: "object", required: ["id"], properties: { id: { type: "integer", minimum: 1 } } } } },
    async (req) => {
      ctx.requireAdmin(req);
      const { key } = req.params as { key: string };
      const rule = (await listRules(ctx.pool)).find((r) => r.key === key);
      if (!rule) throw new NotificationError(404, `notification rule "${key}" does not exist`);
      const result = await previewRule(ctx.pool, await ctx.schema(), ctx.perms, rule, (req.query as { id: number }).id);
      if (!result) throw new NotificationError(404, `${rule.entityType} ${(req.query as { id: number }).id} does not exist`);
      return result;
    },
  );

  api.delete("/notification-rules/:key", { schema: { params: { type: "object", properties: { key: KEY } } } }, async (req, reply) => {
    await deleteRule(ctx.pool, ctx.requireAdmin(req), (req.params as { key: string }).key);
    return reply.code(204).send();
  });

  api.put(
    "/me/notification-mutes",
    { schema: { body: { type: "object", required: ["muted"], additionalProperties: false, properties: { muted: { type: "array", maxItems: 200, items: KEY } } } } },
    async (req) => ({ muted: await setMutedRules(ctx.pool, (await ctx.accessOf(req)).user.id, (req.body as { muted: string[] }).muted) }),
  );

  api.get("/follows", async (req) => ({ follows: await listFollows(ctx.pool, await ctx.accessOf(req)) }));

  api.put("/follows/:type/:id", { schema: { params: RECORD_PARAMS } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    await follow(ctx.pool, await ctx.accessOf(req), type, id);
    return reply.code(204).send();
  });

  api.delete("/follows/:type/:id", { schema: { params: RECORD_PARAMS } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    await unfollow(ctx.pool, (await ctx.accessOf(req)).user.id, type, id);
    return reply.code(204).send();
  });
}
