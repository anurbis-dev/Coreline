// Dashboards over HTTP (ADR-0074).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Access } from "../auth/permissions.ts";
import { listSlots, pinDashboard, readerNav, setDefaultDashboard, unpinDashboard } from "../data/dashboard-slots.ts";
import { createDashboard, deleteDashboard, getDashboard, listDashboards, SCOPES, shareableRoles, updateDashboard, VISIBILITIES, type DashboardContext, type DashboardInput, type DashboardPatch, type Scope } from "../data/dashboards.ts";

interface Context extends DashboardContext {
  accessOf(req: FastifyRequest): Promise<Access>;
}

const ID = { type: "integer", minimum: 1 } as const;
const NAME = { type: "string", minLength: 1, maxLength: 200 } as const;
const ROLES = { type: "array", maxItems: 20, items: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } } as const;
const VISIBILITY = { type: "string", enum: [...VISIBILITIES] } as const;
const ROLE_KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const PLACE = { type: "object", additionalProperties: false, properties: { project: ID } } as const;

export function registerDashboardRoutes(api: FastifyInstance, ctx: Context): void {
  api.get(
    "/dashboards",
    { schema: { querystring: { type: "object", required: ["scope"], additionalProperties: false, properties: { scope: { type: "string", enum: [...SCOPES] }, project: ID, context: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } } } } },
    async (req) => {
      const q = req.query as { scope: Scope; project?: number; context?: string };
      const access = await ctx.accessOf(req);
      // `context`: the pages about a record of that type (ADR-0103), for its record page; without it, the others.
      const dashboards = await listDashboards(ctx, access, q.scope, q.project ?? null, q.context ?? null);
      // The roles this reader may share a dashboard with here (ADR-0074).
      return { dashboards, roles: await shareableRoles(ctx.pool, access, q.project ?? null) };
    },
  );

  // Pins and the landing dashboard of a place for this reader (ADR-0103 slice 3); no project: the top bar.
  api.get("/dashboards/nav", { schema: { querystring: PLACE } }, async (req) => readerNav(ctx, await ctx.accessOf(req), (req.query as { project?: number }).project ?? null));

  // Every pin and default of a place, for the people who manage it.
  api.get("/dashboards/slots", { schema: { querystring: PLACE } }, async (req) => listSlots(ctx, await ctx.accessOf(req), (req.query as { project?: number }).project ?? null));

  api.put(
    "/dashboards/:id/pin",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: { type: "object", additionalProperties: false, required: ["project"], properties: { project: { anyOf: [ID, { type: "null" }] }, position: { type: "integer", minimum: 0, maximum: 100 } } },
      },
    },
    async (req) => {
      const b = req.body as { project: number | null; position?: number };
      return pinDashboard(ctx, await ctx.accessOf(req), (req.params as { id: number }).id, b.project, b.position);
    },
  );

  api.delete("/dashboards/:id/pin", { schema: { params: { type: "object", properties: { id: ID } }, querystring: PLACE } }, async (req, reply) => {
    await unpinDashboard(ctx, await ctx.accessOf(req), (req.params as { id: number }).id, (req.query as { project?: number }).project ?? null);
    return reply.code(204).send();
  });

  api.put(
    "/dashboard-defaults",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["project", "role", "dashboard"],
          properties: { project: { anyOf: [ID, { type: "null" }] }, role: { anyOf: [ROLE_KEY, { type: "null" }] }, dashboard: { anyOf: [ID, { type: "null" }] } },
        },
      },
    },
    async (req) => setDefaultDashboard(ctx, await ctx.accessOf(req), req.body as { project: number | null; role: string | null; dashboard: number | null }),
  );

  api.get(
    "/dashboards/:id",
    { schema: { params: { type: "object", properties: { id: ID } }, querystring: { type: "object", additionalProperties: false, properties: { project: ID } } } },
    async (req) => getDashboard(ctx, await ctx.accessOf(req), (req.params as { id: number }).id, (req.query as { project?: number }).project ?? null),
  );

  api.post(
    "/dashboards",
    {
      schema: {
        body: {
          type: "object",
          required: ["scope", "name", "definition"],
          additionalProperties: false,
          properties: { scope: { type: "string", enum: [...SCOPES] }, project: { anyOf: [ID, { type: "null" }] }, name: NAME, visibility: VISIBILITY, roles: ROLES, definition: { type: "object" } },
        },
      },
    },
    async (req, reply) => reply.code(201).send(await createDashboard(ctx, await ctx.accessOf(req), req.body as DashboardInput)),
  );

  api.patch(
    "/dashboards/:id",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: {
          type: "object",
          minProperties: 1,
          additionalProperties: false,
          properties: { name: NAME, visibility: VISIBILITY, roles: ROLES, project: { anyOf: [ID, { type: "null" }] }, definition: { type: "object" }, version: { type: "integer" } },
        },
      },
    },
    async (req) => updateDashboard(ctx, await ctx.accessOf(req), (req.params as { id: number }).id, req.body as DashboardPatch),
  );

  api.delete("/dashboards/:id", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req, reply) => {
    await deleteDashboard(ctx, await ctx.accessOf(req), (req.params as { id: number }).id);
    return reply.code(204).send();
  });
}
