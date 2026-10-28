// Project members over HTTP (ADR-0022).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access, PermissionService } from "../auth/permissions.ts";
import { copyProjectSettings, listMembers, myProjects, removeMember, setMember } from "../projects/members.ts";

interface Context {
  pool: pg.Pool;
  perms: PermissionService;
  accessOf(req: FastifyRequest): Promise<Access>;
  requireAdmin(req: FastifyRequest): number;
}

const ID = { type: "integer", minimum: 1 } as const;
const MEMBER_PARAMS = { type: "object", properties: { id: ID, userId: ID } } as const;

export function registerMemberRoutes(api: FastifyInstance, ctx: Context): void {
  api.get("/me/projects", async (req) => ({ projects: await myProjects(ctx.pool, await ctx.accessOf(req)) }));

  api.get("/projects/:id/members", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req) => ({
    members: await listMembers(ctx.pool, await ctx.accessOf(req), (req.params as { id: number }).id),
  }));

  api.put(
    "/projects/:id/members/:userId",
    {
      schema: {
        params: MEMBER_PARAMS,
        body: { type: ["object", "null"], additionalProperties: false, properties: { roles: { type: "array", maxItems: 50, items: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } } } },
      },
    },
    async (req) => {
      const { id, userId } = req.params as { id: number; userId: number };
      const roles = (req.body as { roles?: string[] } | null)?.roles;
      await setMember(ctx.pool, ctx.perms, ctx.requireAdmin(req), id, userId, roles);
      return { members: await listMembers(ctx.pool, await ctx.accessOf(req), id) };
    },
  );

  api.delete("/projects/:id/members/:userId", { schema: { params: MEMBER_PARAMS } }, async (req, reply) => {
    const { id, userId } = req.params as { id: number; userId: number };
    await removeMember(ctx.pool, ctx.perms, ctx.requireAdmin(req), id, userId);
    return reply.code(204).send();
  });

  api.post(
    "/projects/:id/copy-settings",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: { type: "object", required: ["from"], additionalProperties: false, properties: { from: ID, members: { type: "boolean" } } },
      },
    },
    async (req) => {
      const b = req.body as { from: number; members?: boolean };
      return copyProjectSettings(ctx.pool, ctx.perms, ctx.requireAdmin(req), (req.params as { id: number }).id, b.from, { members: b.members ?? false });
    },
  );
}
