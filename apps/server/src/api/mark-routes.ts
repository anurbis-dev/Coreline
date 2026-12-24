// Favourites and recent records over HTTP (ADR-0090): the signed-in person's own lists only.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import { addFavourite, listFavourites, listRecents, recordRecent, removeFavourite, RECENT_LIMIT } from "../people/marks.ts";

interface Context {
  pool: pg.Pool;
  accessOf(req: FastifyRequest): Promise<Access>;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const RECORD_PARAMS = { type: "object", properties: { type: KEY, id: { type: "integer", minimum: 1 } } } as const;

export function registerMarkRoutes(api: FastifyInstance, ctx: Context): void {
  api.get("/me/favourites", async (req) => ({ favourites: await listFavourites(ctx.pool, await ctx.accessOf(req)) }));

  api.put("/me/favourites/:type/:id", { schema: { params: RECORD_PARAMS } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    await addFavourite(ctx.pool, await ctx.accessOf(req), type, id);
    return reply.code(204).send();
  });

  api.delete("/me/favourites/:type/:id", { schema: { params: RECORD_PARAMS } }, async (req, reply) => {
    const { type, id } = req.params as { type: string; id: number };
    await removeFavourite(ctx.pool, (await ctx.accessOf(req)).user.id, type, id);
    return reply.code(204).send();
  });

  api.get(
    "/me/recents",
    { schema: { querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: RECENT_LIMIT } } } } },
    async (req) => ({ recents: await listRecents(ctx.pool, await ctx.accessOf(req), (req.query as { limit?: number }).limit ?? RECENT_LIMIT) }),
  );

  api.put("/me/recents/:type/:id", { schema: { params: RECORD_PARAMS } }, async (req) => {
    const { type, id } = req.params as { type: string; id: number };
    return { at: await recordRecent(ctx.pool, await ctx.accessOf(req), type, id) };
  });
}
