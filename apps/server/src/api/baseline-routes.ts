// Gantt baselines over HTTP (ADR-0082).

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { baselineEntries, createBaseline, deleteBaseline, getBaseline, listBaselines, MAX_BASELINE_READ, type BaselineContext, type EntriesInput } from "../tasks/baselines.ts";

interface Context extends BaselineContext {
  withSchemaRetry<T>(req: FastifyRequest, fn: (schema: LoadedSchema, access: Access) => Promise<T>): Promise<T>;
}

const ID = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
const PARAMS = { type: "object", required: ["id"], properties: { id: ID } } as const;

export function registerBaselineRoutes(api: FastifyInstance, ctx: Context): void {
  api.get("/baselines", { schema: { querystring: { type: "object", additionalProperties: false, properties: { project: ID } } } }, async (req) =>
    ctx.withSchemaRetry(req, async (schema, access) => ({ baselines: await listBaselines(ctx, schema, access, (req.query as { project?: number }).project ?? null) })),
  );

  api.post(
    "/baselines",
    { schema: { body: { type: "object", required: ["name"], additionalProperties: false, properties: { project: { anyOf: [ID, { type: "null" }] }, name: { type: "string", minLength: 1, maxLength: 200 } } } } },
    async (req, reply) => reply.code(201).send(await ctx.withSchemaRetry(req, (schema, access) => createBaseline(ctx, schema, access, req.body as { project?: number | null; name: string }))),
  );

  api.get("/baselines/:id", { schema: { params: PARAMS } }, async (req) => ctx.withSchemaRetry(req, (schema, access) => getBaseline(ctx, schema, access, (req.params as { id: number }).id)));

  api.post(
    "/baselines/:id/tasks",
    {
      schema: {
        params: PARAMS,
        body: {
          type: "object",
          additionalProperties: false,
          properties: { ids: { type: "array", maxItems: MAX_BASELINE_READ, items: ID }, after: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: MAX_BASELINE_READ } },
        },
      },
    },
    async (req) => ctx.withSchemaRetry(req, (schema, access) => baselineEntries(ctx, schema, access, (req.params as { id: number }).id, (req.body ?? {}) as EntriesInput)),
  );

  api.delete("/baselines/:id", { schema: { params: PARAMS } }, async (req) => ctx.withSchemaRetry(req, (_schema, access) => deleteBaseline(ctx, access, (req.params as { id: number }).id)));
}
