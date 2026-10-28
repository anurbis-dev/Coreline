// Global search and the activity feed over HTTP (ADR-0021).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { globalSearch } from "../data/search.ts";
import { activity } from "../data/activity.ts";

interface Context {
  pool: pg.Pool;
  accessOf(req: FastifyRequest): Promise<Access>;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const ID = { type: "integer", minimum: 1 } as const;

export function registerSearchRoutes(api: FastifyInstance, ctx: Context): void {
  api.get(
    "/search",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["q"],
          properties: { q: { type: "string", maxLength: 200 }, project: ID, types: { type: "string", maxLength: 2000 }, limit: { type: "integer", minimum: 1, maximum: 50 } },
        },
      },
    },
    async (req) => {
      const q = req.query as { q: string; project?: number; types?: string; limit?: number };
      return globalSearch(ctx.pool, await ctx.accessOf(req), {
        q: q.q,
        ...(q.project ? { project: q.project } : {}),
        ...(q.types ? { types: q.types.split(",").filter(Boolean) } : {}),
        ...(q.limit ? { limit: q.limit } : {}),
      });
    },
  );

  api.get(
    "/activity",
    {
      schema: {
        querystring: { type: "object", properties: { project: ID, type: KEY, id: ID, before: ID, limit: { type: "integer", minimum: 1, maximum: 200 } } },
      },
    },
    async (req) => activity(ctx.pool, await ctx.accessOf(req), req.query as Parameters<typeof activity>[2]),
  );
}
