// Saved views over HTTP (ADR-0021).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { createView, deleteView, getView, listViews, updateView, ViewError, type ViewDefinition } from "../data/views.ts";
import { checkLayouts, LAYOUT_KINDS, listLayouts, mayManageLayouts, PROJECT_LAYOUTS, requireManageLayouts, resolveLayouts, setLayout, type LayoutKind } from "../data/record-layouts.ts";
import { checkDefault, listDefaults, mayCheckUser, mayManageDefaults, requireManage, resolveDefault, setDefault } from "../data/view-defaults.ts";

interface Context {
  pool: pg.Pool;
  accessOf(req: FastifyRequest): Promise<Access>;
  schema(): Promise<LoadedSchema>;
  /** Another user's access, for "view as user" (ADR-0065); null when there is no such active user. */
  accessOfUser(id: number): Promise<Access | null>;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const ID = { type: "integer", minimum: 1 } as const;
const NAME = { type: "string", minLength: 1, maxLength: 200 } as const;
const DEFINITION = { type: "object" } as const;

export function registerViewRoutes(api: FastifyInstance, ctx: Context): void {
  api.get(
    "/views",
    { schema: { querystring: { type: "object", required: ["type"], properties: { type: KEY, project: ID } } } },
    async (req) => {
      const q = req.query as { type: string; project?: number };
      const access = await ctx.accessOf(req);
      const views = await listViews(ctx.pool, access, q.type, q.project ?? null);
      // The default view this reader gets on the page, and whether they may set the page's defaults (ADR-0065).
      const [resolved, canSetDefaults] = await Promise.all([resolveDefault(ctx.pool, access, q.type, q.project ?? null), mayManageDefaults(ctx.pool, access, q.project ?? null)]);
      return { views, default: resolved.chosen, canSetDefaults };
    },
  );

  // Default views per project and role (ADR-0065): for administrators and holders of the project_views ability.
  api.get(
    "/view-defaults",
    { schema: { querystring: { type: "object", required: ["type"], properties: { type: KEY, project: ID } } } },
    async (req) => {
      const q = req.query as { type: string; project?: number };
      return listDefaults(ctx.pool, await ctx.accessOf(req), q.type, q.project ?? null);
    },
  );

  api.put(
    "/view-defaults",
    {
      schema: {
        body: {
          type: "object",
          required: ["entityType", "view"],
          additionalProperties: false,
          properties: { entityType: KEY, project: { anyOf: [ID, { type: "null" }] }, role: { anyOf: [KEY, { type: "null" }] }, view: { anyOf: [ID, { type: "null" }] } },
        },
      },
    },
    async (req) => {
      const b = req.body as { entityType: string; project?: number | null; role?: string | null; view: number | null };
      return setDefault(ctx.pool, await ctx.accessOf(req), { entityType: b.entityType, project: b.project ?? null, role: b.role ?? null }, b.view);
    },
  );

  api.get(
    "/view-defaults/check",
    { schema: { querystring: { type: "object", required: ["type", "user"], properties: { type: KEY, project: ID, user: ID } } } },
    async (req) => {
      const q = req.query as { type: string; project?: number; user: number };
      const access = await ctx.accessOf(req);
      const project = q.project ?? null;
      // Refused before the person is looked up, and a person out of the checker's reach reads as missing: the check
      // must not tell who exists.
      await requireManage(ctx.pool, access, project);
      const target = (await mayCheckUser(ctx.pool, access, project, q.user)) ? await ctx.accessOfUser(q.user) : null;
      if (!target) throw new ViewError(404, `user ${q.user} does not exist`);
      return checkDefault(ctx.pool, access, target, q.type, project);
    },
  );

  // Record page and create form layouts per project and role (ADR-0069).
  api.get(
    "/record-layout",
    { schema: { querystring: { type: "object", required: ["type"], properties: { type: KEY, project: ID } } } },
    async (req) => {
      const q = req.query as { type: string; project?: number };
      const access = await ctx.accessOf(req);
      const [layouts, canSet] = await Promise.all([resolveLayouts(ctx.pool, access, q.type, q.project ?? null), mayManageLayouts(ctx.pool, access, q.project ?? null)]);
      return { ...layouts, canSet };
    },
  );

  api.get(
    "/record-layouts",
    { schema: { querystring: { type: "object", required: ["type"], properties: { type: KEY, project: ID } } } },
    async (req) => {
      const q = req.query as { type: string; project?: number };
      return listLayouts(ctx.pool, await ctx.accessOf(req), q.type, q.project ?? null);
    },
  );

  api.put(
    "/record-layouts",
    {
      schema: {
        body: {
          type: "object",
          required: ["entityType", "kind", "layout"],
          additionalProperties: false,
          properties: {
            entityType: KEY,
            kind: { type: "string", enum: [...LAYOUT_KINDS] },
            project: { anyOf: [ID, { type: "null" }] },
            role: { anyOf: [KEY, { type: "null" }] },
            layout: { anyOf: [{ type: "object" }, { type: "null" }] },
          },
        },
      },
    },
    async (req) => {
      const b = req.body as { entityType: string; kind: LayoutKind; project?: number | null; role?: string | null; layout: unknown };
      return setLayout(ctx.pool, await ctx.accessOf(req), { entityType: b.entityType, kind: b.kind, project: b.project ?? null, role: b.role ?? null }, b.layout);
    },
  );

  api.get(
    "/record-layouts/check",
    { schema: { querystring: { type: "object", required: ["type", "user"], properties: { type: KEY, project: ID, user: ID } } } },
    async (req) => {
      const q = req.query as { type: string; project?: number; user: number };
      const access = await ctx.accessOf(req);
      const project = q.project ?? null;
      // As for default views: refused before the lookup, and a person out of reach reads as missing.
      await requireManageLayouts(ctx.pool, access, project);
      const target = (await mayCheckUser(ctx.pool, access, project, q.user, PROJECT_LAYOUTS)) ? await ctx.accessOfUser(q.user) : null;
      if (!target) throw new ViewError(404, `user ${q.user} does not exist`);
      return checkLayouts(ctx.pool, access, target, q.type, project);
    },
  );

  api.get("/views/:id", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req) =>
    getView(ctx.pool, await ctx.accessOf(req), (req.params as { id: number }).id),
  );

  api.post(
    "/views",
    {
      schema: {
        body: {
          type: "object",
          required: ["entityType", "name", "definition"],
          additionalProperties: false,
          properties: { entityType: KEY, project: { anyOf: [ID, { type: "null" }] }, name: NAME, shared: { type: "boolean" }, definition: DEFINITION },
        },
      },
    },
    async (req, reply) => {
      const b = req.body as { entityType: string; project?: number | null; name: string; shared?: boolean; definition: ViewDefinition };
      return reply.code(201).send(await createView(ctx.pool, await ctx.schema(), await ctx.accessOf(req), b));
    },
  );

  api.patch(
    "/views/:id",
    {
      schema: {
        params: { type: "object", properties: { id: ID } },
        body: {
          type: "object",
          minProperties: 1,
          additionalProperties: false,
          properties: { name: NAME, shared: { type: "boolean" }, project: { anyOf: [ID, { type: "null" }] }, definition: DEFINITION, version: { type: "integer" } },
        },
      },
    },
    async (req) => updateView(ctx.pool, await ctx.schema(), await ctx.accessOf(req), (req.params as { id: number }).id, req.body as Parameters<typeof updateView>[4]),
  );

  api.delete("/views/:id", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req, reply) => {
    await deleteView(ctx.pool, await ctx.accessOf(req), (req.params as { id: number }).id);
    return reply.code(204).send();
  });
}
