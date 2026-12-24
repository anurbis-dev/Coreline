// Outgoing webhooks over HTTP (ADR-0091), administrators only: a hook exports data with its service user's read
// rights, so choosing one is reading as someone else.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { LoadedSchema } from "../meta/meta.ts";
import type { HookInput, HookPatch, WebhookService } from "../webhooks/service.ts";
import { DELIVERY_STATES, type DeliveryState, type WebhookDeliveries } from "../webhooks/deliveries.ts";

interface Context {
  webhooks: WebhookService;
  deliveries: WebhookDeliveries;
  /** The signed-in administrator's id; throws 403 for anyone else. */
  requireAdmin(req: FastifyRequest): number;
  /** The signed-in user, as a test send names them. */
  actor(req: FastifyRequest): { id: number; login: string; name: string };
  schema(): Promise<LoadedSchema>;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const PARAMS = { type: "object", required: ["key"], properties: { key: KEY } } as const;
const NAME = { type: "string", minLength: 1, maxLength: 200 } as const;
const DESCRIPTION = { type: "string", maxLength: 2000 } as const;
const URL = { type: "string", minLength: 1, maxLength: 2000 } as const;
const USER = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
const DELIVERY = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" } } } as const;

export function registerWebhookRoutes(api: FastifyInstance, ctx: Context): void {
  api.get("/webhooks", async (req) => {
    ctx.requireAdmin(req);
    return { webhooks: await ctx.webhooks.list(await ctx.schema()) };
  });

  api.get("/webhooks/:key", { schema: { params: PARAMS } }, async (req) => {
    ctx.requireAdmin(req);
    return { webhook: await ctx.webhooks.get(await ctx.schema(), (req.params as { key: string }).key) };
  });

  api.post(
    "/webhooks",
    {
      schema: {
        body: {
          type: "object",
          required: ["key", "name", "url", "run_as", "definition"],
          additionalProperties: false,
          properties: { key: KEY, name: NAME, description: DESCRIPTION, url: URL, run_as: USER, definition: { type: "object" }, enabled: { type: "boolean" } },
        },
      },
    },
    async (req, reply) => {
      const actor = ctx.requireAdmin(req);
      const out = await ctx.webhooks.create(await ctx.schema(), actor, req.body as HookInput);
      return reply.code(201).send({ webhook: out.hook, secret: out.secret });
    },
  );

  api.patch(
    "/webhooks/:key",
    {
      schema: {
        params: PARAMS,
        body: {
          type: "object",
          required: ["version"],
          additionalProperties: false,
          properties: { version: { type: "integer", minimum: 1 }, name: NAME, description: DESCRIPTION, url: URL, run_as: USER, definition: { type: "object" } },
        },
      },
    },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      return { webhook: await ctx.webhooks.update(await ctx.schema(), actor, (req.params as { key: string }).key, req.body as HookPatch) };
    },
  );

  for (const [action, enabled] of [
    ["enable", true],
    ["disable", false],
  ] as const) {
    api.post(`/webhooks/:key/${action}`, { schema: { params: PARAMS } }, async (req) => {
      const actor = ctx.requireAdmin(req);
      return { webhook: await ctx.webhooks.setEnabled(await ctx.schema(), actor, (req.params as { key: string }).key, enabled) };
    });
  }

  api.post("/webhooks/:key/rotate-secret", { schema: { params: PARAMS } }, async (req) => {
    const actor = ctx.requireAdmin(req);
    const out = await ctx.webhooks.rotate(await ctx.schema(), actor, (req.params as { key: string }).key);
    return { webhook: out.hook, secret: out.secret };
  });

  // The delivery log (ADR-0091). Registered before "/webhooks/:key/..." reads: the static segment wins.
  api.get(
    "/webhooks/:key/deliveries",
    {
      schema: {
        params: PARAMS,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { state: { type: "string", enum: [...DELIVERY_STATES] }, before: { type: "string", maxLength: 200 }, limit: { type: "integer", minimum: 1, maximum: 200 } },
        },
      },
    },
    async (req) => {
      ctx.requireAdmin(req);
      const q = req.query as { state?: DeliveryState; before?: string; limit?: number };
      return ctx.deliveries.list((req.params as { key: string }).key, q);
    },
  );

  api.get("/webhooks/deliveries/:id", { schema: { params: DELIVERY } }, async (req) => {
    ctx.requireAdmin(req);
    return { delivery: await ctx.deliveries.get((req.params as { id: string }).id) };
  });

  api.post("/webhooks/deliveries/:id/redeliver", { schema: { params: DELIVERY } }, async (req) => {
    ctx.requireAdmin(req);
    return { delivery: await ctx.deliveries.redeliver((req.params as { id: string }).id) };
  });

  api.post("/webhooks/:key/test", { schema: { params: PARAMS } }, async (req) => {
    ctx.requireAdmin(req);
    return ctx.deliveries.test((req.params as { key: string }).key, ctx.actor(req));
  });

  api.delete("/webhooks/:key", { schema: { params: PARAMS } }, async (req) => {
    const actor = ctx.requireAdmin(req);
    await ctx.webhooks.remove(actor, (req.params as { key: string }).key);
    return { deleted: true };
  });
}
