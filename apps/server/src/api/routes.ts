// HTTP API for schema, batch writes, and queries. Until users and permissions exist (M2),
// every /api request needs the server's API token: no data is served anonymously.

import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type pg from "pg";
import { FIELD_TYPES } from "@cuetrack/shared";
import { MetaError, type LoadedSchema, type MetaService } from "../meta/meta.ts";
import { applyBatch, ConflictError, MAX_BATCH, StaleSchemaError, WriteError, type WriteOp } from "../data/write.ts";
import { countRecords, groupCounts, MAX_LIMIT, queryRecords, QueryError } from "../data/query.ts";
import { SchemaCache } from "./schema-cache.ts";
import { exportSchema, importSchema, planImport } from "../meta/transfer.ts";
import { FieldJobs } from "../meta/field-jobs.ts";

export interface ApiDeps {
  pool: pg.Pool;
  meta: MetaService;
  /** Bearer token required for every /api request. */
  apiToken: string;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const LABEL = { type: "string", minLength: 1, maxLength: 200 } as const;
const filterSchema = { type: "object" } as const;
const sortSchema = {
  type: "array",
  maxItems: 5,
  items: { type: "object", required: ["field"], additionalProperties: false, properties: { field: { type: "string" }, dir: { enum: ["asc", "desc"] } } },
} as const;

export function registerApi(app: FastifyInstance, deps: ApiDeps): void {
  const schemas = new SchemaCache(deps.pool, deps.meta);
  const jobs = new FieldJobs(deps.pool);
  const token = Buffer.from(deps.apiToken);
  if (deps.apiToken.length < 32) throw new Error("API token must be at least 32 characters");

  app.register(
    async (api) => {
      api.addHook("onRequest", async (req, reply) => {
        const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer /, ""));
        if (given.length !== token.length || !timingSafeEqual(given, token)) {
          return reply.code(401).send({ error: { code: "unauthorized", message: "missing or wrong API token" } });
        }
      });
      api.setErrorHandler((err, _req, reply) => sendError(reply, err));

      api.get("/schema", async () => describeSchema(await schemas.get()));

      api.post(
        "/schema/status-lists",
        {
          schema: {
            body: {
              type: "object",
              required: ["key", "label", "statuses"],
              additionalProperties: false,
              properties: {
                key: KEY,
                label: LABEL,
                statuses: {
                  type: "array",
                  minItems: 1,
                  maxItems: 200,
                  items: {
                    type: "object",
                    required: ["key", "label"],
                    additionalProperties: false,
                    properties: { key: KEY, label: LABEL, color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } },
                  },
                },
              },
            },
          },
        },
        async (req, reply) => {
          await deps.meta.createStatusList(null, req.body as Parameters<MetaService["createStatusList"]>[1]);
          return reply.code(201).send(describeSchema(await schemas.reload()));
        },
      );

      api.post(
        "/schema/entity-types",
        {
          schema: {
            body: {
              type: "object",
              required: ["key", "label"],
              additionalProperties: false,
              properties: { key: KEY, label: LABEL, labelPlural: LABEL, projectScoped: { type: "boolean" } },
            },
          },
        },
        async (req, reply) => {
          await deps.meta.createEntityType(null, req.body as Parameters<MetaService["createEntityType"]>[1]);
          return reply.code(201).send(describeSchema(await schemas.reload()));
        },
      );

      api.post(
        "/schema/entity-types/:type/fields",
        {
          schema: {
            params: { type: "object", properties: { type: KEY } },
            body: {
              type: "object",
              required: ["key", "label", "type"],
              additionalProperties: false,
              properties: {
                key: KEY,
                label: LABEL,
                type: { enum: [...FIELD_TYPES] },
                required: { type: "boolean" },
                filterable: { type: "boolean" },
                settings: { type: "object" },
              },
            },
          },
        },
        async (req, reply) => {
          const { type } = req.params as { type: string };
          await deps.meta.createField(null, type, req.body as Parameters<MetaService["createField"]>[2]);
          return reply.code(201).send(describeSchema(await schemas.reload()));
        },
      );

      // Changing "filterable" on an existing field moves its data in the background (ADR-0008).
      api.post(
        "/schema/entity-types/:type/fields/:field/filterable",
        {
          schema: {
            params: { type: "object", properties: { type: KEY, field: KEY } },
            body: { type: "object", required: ["filterable"], additionalProperties: false, properties: { filterable: { type: "boolean" } } },
          },
        },
        async (req, reply) => {
          const { type, field } = req.params as { type: string; field: string };
          const id = await jobs.request(type, field, (req.body as { filterable: boolean }).filterable);
          jobs.run(id).catch((e: unknown) => req.log.error(e));
          return reply.code(202).send(await describeJob(jobs, id));
        },
      );

      api.get("/schema/jobs/:id", { schema: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 } } } } }, async (req) =>
        describeJob(jobs, (req.params as { id: number }).id),
      );

      api.get("/schema/export", async (_req, reply) => {
        reply.header("content-disposition", 'attachment; filename="cuetrack-schema.json"');
        return exportSchema(deps.pool);
      });

      api.post(
        "/schema/import",
        { schema: { body: { type: "object", required: ["document"], additionalProperties: false, properties: { document: { type: "object" }, dryRun: { type: "boolean" } } } } },
        async (req) => {
          const { document, dryRun } = req.body as { document: unknown; dryRun?: boolean };
          if (dryRun) return { plan: (await planImport(deps.pool, document)).plan, applied: false };
          const plan = await importSchema(deps.pool, deps.meta, null, document);
          await schemas.reload();
          return { plan, applied: true };
        },
      );

      api.post(
        "/batch",
        {
          schema: {
            body: {
              type: "object",
              required: ["ops"],
              additionalProperties: false,
              properties: { ops: { type: "array", minItems: 1, maxItems: MAX_BATCH, items: { type: "object", required: ["op", "type"] } } },
            },
          },
        },
        async (req) => {
          const ops = (req.body as { ops: WriteOp[] }).ops;
          try {
            return await applyBatch(deps.pool, await schemas.get(), null, ops);
          } catch (e) {
            // Another server changed the schema between our check and the write: reload once and retry.
            if (!(e instanceof StaleSchemaError)) throw e;
            return applyBatch(deps.pool, await schemas.reload(), null, ops);
          }
        },
      );

      const queryBody = {
        type: "object",
        required: ["type"],
        additionalProperties: false,
        properties: {
          type: KEY,
          filter: filterSchema,
          sort: sortSchema,
          limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
          cursor: { type: ["string", "null"] },
          includeDeleted: { type: "boolean" },
        },
      } as const;
      api.post("/query", { schema: { body: queryBody } }, async (req) => queryRecords(deps.pool, await schemas.get(), req.body as never));

      api.post(
        "/count",
        { schema: { body: { type: "object", required: ["type"], additionalProperties: false, properties: { type: KEY, filter: filterSchema } } } },
        async (req) => ({ count: await countRecords(deps.pool, await schemas.get(), req.body as never) }),
      );

      api.post(
        "/group-counts",
        {
          schema: {
            body: {
              type: "object",
              required: ["type", "field"],
              additionalProperties: false,
              properties: { type: KEY, field: { type: "string" }, filter: filterSchema },
            },
          },
        },
        async (req) => ({ groups: await groupCounts(deps.pool, await schemas.get(), req.body as never) }),
      );

      api.get("/records/:type/:id", { schema: { params: { type: "object", properties: { type: KEY, id: { type: "integer", minimum: 1 } } } } }, async (req, reply) => {
        const { type, id } = req.params as { type: string; id: number };
        const res = await queryRecords(deps.pool, await schemas.get(), { type, filter: { field: "id", op: "is", value: id }, limit: 1, includeDeleted: true });
        const record = res.records[0];
        if (!record) return reply.code(404).send({ error: { code: "not_found", message: `${type} ${id} does not exist` } });
        return record;
      });
    },
    { prefix: "/api" },
  );
}

async function describeJob(jobs: FieldJobs, id: number) {
  const j = await jobs.get(id);
  const total = Math.max(j.max_id, 1);
  return {
    id: j.id,
    entityType: j.entity_type,
    field: j.field_key,
    action: j.action,
    state: j.state,
    // Copying is the long phase; the rest is short.
    progress: j.state === "done" ? 1 : j.state === "copying" ? Math.min(0.9, (0.9 * j.last_id) / total) : 0.95,
    error: j.error,
  };
}

function describeSchema(s: LoadedSchema) {
  return {
    version: s.version,
    entityTypes: [...s.types.values()].map((t) => ({
      key: t.key,
      label: t.label,
      labelPlural: t.labelPlural,
      projectScoped: t.projectScoped,
      fields: [...t.fields.values()].map((f) => ({
        key: f.def.key,
        label: f.label,
        type: f.def.type,
        required: f.required,
        filterable: f.filterable,
        builtin: f.builtin,
        ...(f.def.targets ? { targets: f.def.targets } : {}),
        ...(f.def.values ? { values: f.def.values } : {}),
      })),
    })),
  };
}

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ConflictError) return reply.code(409).send({ error: { code: "conflict", message: err.message, index: err.index, current: err.current } });
  if (err instanceof WriteError) return reply.code(400).send({ error: { code: "invalid", message: err.message, index: err.index, field: err.field ?? null } });
  if (err instanceof QueryError || err instanceof MetaError) return reply.code(400).send({ error: { code: "invalid", message: err.message } });
  const e = err as { validation?: unknown; statusCode?: number; message?: string };
  if (e.validation) return reply.code(400).send({ error: { code: "invalid", message: e.message } });
  if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: { code: "bad_request", message: e.message } });
  reply.log.error(err);
  return reply.code(500).send({ error: { code: "internal", message: "internal error" } });
}
