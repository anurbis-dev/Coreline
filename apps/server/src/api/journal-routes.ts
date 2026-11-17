// The journal audit view over HTTP (docs/API.md): administrators only in this first version.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { JOURNAL_MAX_LIMIT, journalPage, type JournalFilter } from "../data/journal-log.ts";

interface Context {
  pool: pg.Pool;
  requireAdmin(req: FastifyRequest): number;
}

const ID = { type: "integer", minimum: 1 } as const;
const TIME = { type: "string", format: "date-time" } as const;

export function registerJournalRoutes(api: FastifyInstance, ctx: Context): void {
  api.get(
    "/journal",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          // An entity id means nothing without its type.
          dependencies: { id: ["type"] },
          properties: {
            before: ID,
            limit: { type: "integer", minimum: 1, maximum: JOURNAL_MAX_LIMIT },
            actor: ID,
            // Entity type keys, and the system event types that start with "_" (`_schema`, `_settings`, ...).
            type: { type: "string", pattern: "^_?[a-z][a-z0-9_]{0,39}$" },
            id: { type: "integer", minimum: 0 },
            project: ID,
            op: { enum: ["create", "update", "delete", "restore", "schema"] },
            from: TIME,
            to: TIME,
          },
        },
      },
    },
    async (req) => {
      ctx.requireAdmin(req);
      return journalPage(ctx.pool, req.query as JournalFilter);
    },
  );
}
