// Pipeline configuration and path routes (ADR-0016).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { CONFIG_FORMAT, type PipelineConfig, type PipelineOverride } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { PROJECT_TYPE } from "../meta/meta.ts";
import { parsePath, resolvePaths, visibleRecord, type PipelineService } from "../pipeline/pipeline.ts";
import { planPublish, registerPublish } from "../pipeline/publish.ts";

interface Context {
  pool: pg.Pool;
  pipeline: PipelineService;
  accessOf(req: FastifyRequest): Promise<Access>;
  requireAdmin(req: FastifyRequest): number;
  schema(): Promise<LoadedSchema>;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const ID = { type: "integer", minimum: 1 } as const;
const VALUES = { type: "object", maxProperties: 50, additionalProperties: { type: ["string", "number", "null"] } } as const;
const DOC = { type: "object", additionalProperties: false, properties: { roots: { type: "object" }, keys: { type: "object" }, templates: { type: "object" }, publish: { type: ["object", "null"] }, software: { type: "object" }, base: { type: ["integer", "null"], minimum: 1 } } } as const;
const EXPECTED = { type: ["integer", "null"] } as const;

export function registerPipelineRoutes(api: FastifyInstance, ctx: Context): void {
  // Studio configuration: everyone signed in may read it (artists' machines build paths from it).
  // `?version=N` reads an earlier studio version, for example the one a pinned project builds on.
  api.get("/pipeline", { schema: { querystring: { type: "object", additionalProperties: false, properties: { version: ID } } } }, async (req) => {
    await ctx.accessOf(req);
    const s = await ctx.pipeline.studioAt((req.query as { version?: number }).version);
    return { format: CONFIG_FORMAT, version: s.version, config: s.doc };
  });

  api.put(
    "/pipeline",
    { schema: { body: { type: "object", required: ["config"], properties: { config: { ...DOC, required: ["roots", "keys", "templates"] }, expectedVersion: EXPECTED, format: { const: CONFIG_FORMAT }, version: {} } } } },
    async (req) => {
      const b = req.body as { config: PipelineConfig; expectedVersion?: number | null };
      const saved = await ctx.pipeline.saveStudio(ctx.requireAdmin(req), b.config, await ctx.schema(), b.expectedVersion);
      return { format: CONFIG_FORMAT, version: saved.version, config: saved.doc };
    },
  );

  api.get("/pipeline/history", async (req) => {
    ctx.requireAdmin(req);
    return { versions: await ctx.pipeline.history(null) };
  });

  api.get("/pipeline/projects/:id", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req) => {
    const id = (req.params as { id: number }).id;
    await visibleRecord(ctx.pool, await ctx.accessOf(req), PROJECT_TYPE, id);
    const o = await ctx.pipeline.override(id);
    return { project: id, version: o.version, override: o.doc };
  });

  api.put(
    "/pipeline/projects/:id",
    { schema: { params: { type: "object", properties: { id: ID } }, body: { type: "object", required: ["override"], properties: { override: DOC, expectedVersion: EXPECTED } } } },
    async (req) => {
      const id = (req.params as { id: number }).id;
      const admin = ctx.requireAdmin(req);
      await visibleRecord(ctx.pool, await ctx.accessOf(req), PROJECT_TYPE, id);
      const b = req.body as { override: PipelineOverride; expectedVersion?: number | null };
      const saved = await ctx.pipeline.saveOverride(admin, id, b.override, await ctx.schema(), b.expectedVersion);
      return { project: id, version: saved.version, override: saved.doc };
    },
  );

  api.get("/pipeline/projects/:id/effective", { schema: { params: { type: "object", properties: { id: ID } } } }, async (req) => {
    const id = (req.params as { id: number }).id;
    await visibleRecord(ctx.pool, await ctx.accessOf(req), PROJECT_TYPE, id);
    const e = await ctx.pipeline.effective(id);
    return { project: id, versions: { studio: e.studioVersion, project: e.overrideVersion }, pinned: e.pinned, config: e.pipeline.config };
  });

  api.post(
    "/paths/resolve",
    {
      schema: {
        body: {
          type: "object",
          required: ["type", "id"],
          additionalProperties: false,
          properties: { type: KEY, id: ID, project: ID, values: VALUES, templates: { type: "array", maxItems: 200, items: { type: "string" } }, includeConfig: { type: "boolean" } },
        },
      },
    },
    async (req) => resolvePaths(ctx.pool, ctx.pipeline, await ctx.accessOf(req), req.body as Parameters<typeof resolvePaths>[3]),
  );

  const target = {
    type: KEY,
    id: ID,
    project: ID,
    template: { type: "string", pattern: "^[a-z][a-z0-9_]{0,59}$" },
    values: VALUES,
  } as const;

  // Where the next version of a publish goes (nothing is written).
  api.post(
    "/publishes/plan",
    { schema: { body: { type: "object", required: ["type", "id", "template"], additionalProperties: false, properties: target } } },
    async (req) => planPublish(ctx.pool, await ctx.schema(), ctx.pipeline, await ctx.accessOf(req), req.body as Parameters<typeof planPublish>[4]),
  );

  // Records a publish once its files are in place.
  api.post(
    "/publishes",
    {
      schema: {
        body: {
          type: "object",
          required: ["type", "id", "template", "values"],
          additionalProperties: false,
          properties: {
            ...target,
            size: { type: "integer", minimum: 0 },
            sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
            frameRange: { type: "string", maxLength: 100 },
            description: { type: "string", maxLength: 10000 },
          },
        },
      },
    },
    async (req, reply) => {
      const access = await ctx.accessOf(req);
      const r = await registerPublish(ctx.pool, await ctx.schema(), ctx.pipeline, access, access.user.id, req.body as Parameters<typeof registerPublish>[5]);
      return reply.code(201).send(r);
    },
  );

  api.post(
    "/paths/parse",
    {
      schema: {
        body: { type: "object", required: ["path", "project"], additionalProperties: false, properties: { path: { type: "string", minLength: 1, maxLength: 4096 }, project: ID, find: KEY } },
      },
    },
    async (req) => parsePath(ctx.pool, ctx.pipeline, await ctx.accessOf(req), req.body as Parameters<typeof parsePath>[3]),
  );
}
