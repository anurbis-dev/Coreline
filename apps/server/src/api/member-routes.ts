// Project members over HTTP (ADR-0022).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access, PermissionService } from "../auth/permissions.ts";
import { copyProjectSettings, listMembers, myProjects, projectFromTemplate, removeMember, setMember, setProjectOverview, type CopyOptions } from "../projects/members.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { StaleSchemaError } from "../data/write.ts";
import type { Widget } from "./overview.ts";

interface Context {
  pool: pg.Pool;
  perms: PermissionService;
  accessOf(req: FastifyRequest): Promise<Access>;
  requireAdmin(req: FastifyRequest): number;
  schema(): Promise<LoadedSchema>;
  reload(): Promise<LoadedSchema>;
}

/** Runs a write once more on a fresh schema when the schema moved under it, as /api/batch does. */
async function withFreshSchema<T>(ctx: Context, fn: (schema: LoadedSchema) => Promise<T>): Promise<T> {
  try {
    return await fn(await ctx.schema());
  } catch (e) {
    if (!(e instanceof StaleSchemaError)) throw e;
    return fn(await ctx.reload());
  }
}

/** What a copy takes besides the pipeline and switches (ADR-0022, ADR-0063); each is off unless asked. */
const COPY_OPTIONS = { members: { type: "boolean" }, views: { type: "boolean" }, overview: { type: "boolean" }, taskTemplates: { type: "boolean" } } as const;
const copyOptions = (b: CopyOptions): CopyOptions => ({ members: b.members ?? false, views: b.views ?? false, overview: b.overview ?? false, taskTemplates: b.taskTemplates ?? false });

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
        body: { type: "object", required: ["from"], additionalProperties: false, properties: { from: ID, ...COPY_OPTIONS } },
      },
    },
    async (req) => {
      ctx.requireAdmin(req);
      const b = req.body as { from: number } & CopyOptions;
      // Access is read again with the schema: after a reload it is built on the new one.
      return withFreshSchema(ctx, async (schema) => copyProjectSettings(ctx.pool, ctx.perms, schema, await ctx.accessOf(req), (req.params as { id: number }).id, b.from, copyOptions(b)));
    },
  );

  // A new project from another one (ADR-0063): created and filled in one transaction, undone as one.
  api.post(
    "/projects/from-template",
    {
      schema: {
        body: { type: "object", required: ["from", "fields"], additionalProperties: false, properties: { from: ID, fields: { type: "object" }, ...COPY_OPTIONS } },
      },
    },
    async (req) => {
      ctx.requireAdmin(req);
      const b = req.body as { from: number; fields: Record<string, unknown> } & CopyOptions;
      return withFreshSchema(ctx, async (schema) => projectFromTemplate(ctx.pool, ctx.perms, schema, await ctx.accessOf(req), b.from, b.fields, copyOptions(b)));
    },
  );

  // A project's own overview list (ADR-0063): the charts and widgets an administrator added or removed there.
  api.put(
    "/projects/:id/overview",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: { type: "object", required: ["widgets"], additionalProperties: false, properties: { widgets: { type: ["array", "null"], items: { type: "object" } } } },
      },
    },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      const { widgets } = req.body as { widgets: Widget[] | null };
      return setProjectOverview(ctx.pool, actor, (req.params as { id: number }).id, widgets);
    },
  );
}
