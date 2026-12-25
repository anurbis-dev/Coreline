// Global search and the activity feed over HTTP (ADR-0021).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { globalSearch } from "../data/search.ts";
import { activity } from "../data/activity.ts";
import { relatedRecords } from "../data/related.ts";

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
        querystring: {
          type: "object",
          properties: {
            project: ID,
            type: KEY,
            id: ID,
            related: { type: "boolean" },
            before: ID,
            limit: { type: "integer", minimum: 1, maximum: 200 },
            // The reader's journal (ADR-0068): by whom, which kind, when, which field.
            actor: ID,
            op: { enum: ["create", "update", "delete", "restore", "purge"] },
            from: { type: "string", format: "date-time" },
            to: { type: "string", format: "date-time" },
            field: KEY,
            // The feed rules (ADR-0079) and the reader's quick filter.
            feed: { type: "boolean" },
            show: { type: "string", pattern: "^((notes|statuses|changes)(,(notes|statuses|changes))*)?$" },
            // Only events of these types (a dashboard's activity widget, ADR-0103 slice 4), comma-separated.
            types: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}(,[a-z][a-z0-9_]{0,39}){0,19}$" },
          },
        },
      },
    },
    async (req) => {
      const { types, ...q } = req.query as Omit<Parameters<typeof activity>[2], "types"> & { types?: string };
      return activity(ctx.pool, await ctx.accessOf(req), { ...q, ...(types ? { types: types.split(",") } : {}) });
    },
  );

  // Records linking to a record, and to those (ADR-0062): the record page's rolled-up tabs, activity and notes.
  api.post(
    "/related",
    {
      schema: {
        body: {
          type: "object",
          required: ["type", "id"],
          additionalProperties: false,
          properties: { type: KEY, id: ID, depth: { type: "integer", minimum: 1, maximum: 2 }, types: { type: "array", maxItems: 50, items: KEY } },
        },
      },
    },
    async (req, reply) => {
      const b = req.body as { type: string; id: number; depth?: number; types?: string[] };
      const r = await relatedRecords(ctx.pool, await ctx.accessOf(req), b);
      if (!r) return reply.code(404).send({ error: { code: "not_found", message: `${b.type} ${b.id} not found` } });
      return r;
    },
  );
}
