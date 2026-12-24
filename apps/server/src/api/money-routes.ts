// Money over HTTP (ADR-0088): rates, the cost follower's status, and recomputing costs. Finance holders only.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { loadSettings } from "../settings.ts";
import { costingOf, costStatus, queueLogs } from "../money/costs.ts";
import { budgetReport } from "../money/budget.ts";
import { deleteRate, listRates, RateError, requireFinance, setRate, type RateInput } from "../money/rates.ts";
import { PROJECT_TYPE } from "../meta/meta.ts";

interface Context {
  pool: pg.Pool;
  withSchemaRetry<T>(req: FastifyRequest, fn: (schema: LoadedSchema, access: Access) => Promise<T>): Promise<T>;
}

const ID = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
const REF = { type: "object", required: ["type", "id"], additionalProperties: false, properties: { type: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" }, id: ID } } as const;
// A type list, not anyOf: with type coercion on, Ajv would turn a value into the first branch's type (null into 0,
// 0 into null) instead of taking the branch it already matches. `minimum` applies to numbers, `maxLength` to text.
const AMOUNT = { type: ["number", "string"], minimum: 0, maxLength: 24 } as const;
const AMOUNT_OR_NULL = { type: ["null", "number", "string"], minimum: 0, maxLength: 24 } as const;
const DATE = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } as const;

export function registerMoneyRoutes(api: FastifyInstance, ctx: Context): void {
  api.get(
    "/money/rates",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { subjectType: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" }, subjectId: ID, current: { type: "boolean" }, on: DATE },
        },
      },
    },
    async (req) =>
      ctx.withSchemaRetry(req, async (schema, access) => {
        const q = req.query as { subjectType?: string; subjectId?: number; current?: boolean; on?: string };
        if ((q.subjectType === undefined) !== (q.subjectId === undefined)) throw new RateError(400, "subjectType and subjectId go together");
        return {
          rates: await listRates(ctx.pool, schema, access, {
            ...(q.subjectType !== undefined ? { subject: { type: q.subjectType, id: q.subjectId! } } : {}),
            ...(q.current !== undefined ? { current: q.current } : {}),
            ...(q.on !== undefined ? { on: q.on } : {}),
          }),
        };
      }),
  );

  api.put(
    "/money/rates",
    {
      schema: {
        body: {
          type: "object",
          required: ["subject", "effectiveFrom", "cost"],
          additionalProperties: false,
          properties: { subject: REF, effectiveFrom: DATE, unit: { enum: ["hour", "day"] }, cost: AMOUNT, bill: AMOUNT_OR_NULL, note: { type: "string", maxLength: 500 } },
        },
      },
    },
    async (req) => ctx.withSchemaRetry(req, async (schema, access) => ({ rate: await setRate(ctx.pool, schema, access, req.body as RateInput) })),
  );

  api.delete("/money/rates/:id", { schema: { params: { type: "object", required: ["id"], properties: { id: ID } } } }, async (req) =>
    ctx.withSchemaRetry(req, async (schema, access) => ({ rate: await deleteRate(ctx.pool, schema, access, (req.params as { id: number }).id) })),
  );

  api.get("/money/status", async (req) =>
    ctx.withSchemaRetry(req, async (schema, access) => {
      requireFinance(access);
      const k = costingOf(schema, await loadSettings(ctx.pool));
      return { ...(await costStatus(ctx.pool)), on: !("off" in k), ...("off" in k ? { off: k.off } : {}) };
    }),
  );

  // A project's budget, spent, remaining, burn, weekly cost and budgeted records (ADR-0088, section 6).
  api.get(
    "/money/budget",
    { schema: { querystring: { type: "object", required: ["project"], additionalProperties: false, properties: { project: ID, type: { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } } } } },
    async (req) =>
      ctx.withSchemaRetry(req, async (schema, access) => {
        const q = req.query as { project: number; type?: string };
        return budgetReport(ctx.pool, schema, access, await loadSettings(ctx.pool), q.project, q.type);
      }),
  );

  // Recomputes the costs of every live log, or one project's: after a schema change, or to check.
  api.post(
    "/money/recompute",
    { schema: { body: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, properties: { project: ID } }] } } },
    async (req) =>
      ctx.withSchemaRetry(req, async (schema, access) => {
        requireFinance(access);
        const k = costingOf(schema, await loadSettings(ctx.pool));
        if ("off" in k) throw new RateError(409, `costing is off: ${k.off}`);
        const project = (req.body as { project?: number } | null)?.project;
        const projectScoped = schema.types.get(k.logs.type)!.projectScoped;
        if (project !== undefined && !projectScoped) throw new RateError(400, `"${k.logs.type}" is not project-scoped`);
        const queued = await queueLogs(ctx.pool, schema, k, project === undefined ? undefined : { field: "project", op: "is", value: { type: PROJECT_TYPE, id: project } });
        // Wake the follower: it listens for journal notifications.
        await ctx.pool.query("SELECT pg_notify('events', '0')");
        return { queued };
      }),
  );
}
