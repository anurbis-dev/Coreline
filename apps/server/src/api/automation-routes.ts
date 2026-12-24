// Automation rules over HTTP (ADR-0087), administrators only: rules run as the system, so managing them is a
// standing permission to write.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { LoadedSchema } from "../meta/meta.ts";
import { convertRollup } from "../automation/from-rollup.ts";
import { IMPORT_LIMIT, createRule, deleteRule, getRule, importRules, listRules, listRuns, orderRules, recentErrors, testRule, updateRule, type RuleInput, type RulePatch } from "../automation/service.ts";

interface Context {
  pool: pg.Pool;
  /** The signed-in administrator's id; throws 403 for anyone else. */
  requireAdmin(req: FastifyRequest): number;
  schema(): Promise<LoadedSchema>;
  /** Reloads the schema after a rule change (its compiled rules), and retries once on a stale schema. */
  withMeta<T>(fn: (schema: LoadedSchema) => Promise<T>, reload?: boolean): Promise<T>;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const ID = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
const PARAMS = { type: "object", required: ["key"], properties: { key: KEY } } as const;
const NAME = { type: "string", minLength: 1, maxLength: 200 } as const;
const DESCRIPTION = { type: "string", maxLength: 2000 } as const;

export function registerAutomationRoutes(api: FastifyInstance, ctx: Context): void {
  api.get("/automation/rules", async (req) => {
    ctx.requireAdmin(req);
    const schema = await ctx.schema();
    const [rules, errors] = await Promise.all([listRules(ctx.pool, schema), recentErrors(ctx.pool)]);
    return { rules: rules.map((r) => ({ ...r, errors24h: errors[r.key] ?? 0 })) };
  });

  api.get("/automation/rules/:key", { schema: { params: PARAMS } }, async (req) => {
    ctx.requireAdmin(req);
    return { rule: await getRule(ctx.pool, await ctx.schema(), (req.params as { key: string }).key) };
  });

  api.post(
    "/automation/rules",
    {
      schema: {
        body: {
          type: "object",
          required: ["key", "name", "type", "definition"],
          additionalProperties: false,
          properties: { key: KEY, name: NAME, description: DESCRIPTION, type: KEY, enabled: { type: "boolean" }, position: { type: "integer", minimum: 0, maximum: 1_000_000 }, definition: { type: "object" } },
        },
      },
    },
    async (req, reply) => {
      const actor = ctx.requireAdmin(req);
      const rule = await ctx.withMeta((schema) => createRule(ctx.pool, schema, actor, req.body as RuleInput), true);
      return reply.code(201).send({ rule });
    },
  );

  api.patch(
    "/automation/rules/:key",
    {
      schema: {
        params: PARAMS,
        body: {
          type: "object",
          required: ["version"],
          additionalProperties: false,
          properties: { version: { type: "integer", minimum: 1 }, name: NAME, description: DESCRIPTION, type: KEY, enabled: { type: "boolean" }, definition: { type: "object" } },
        },
      },
    },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      return { rule: await ctx.withMeta((schema) => updateRule(ctx.pool, schema, actor, (req.params as { key: string }).key, req.body as RulePatch), true) };
    },
  );

  api.delete("/automation/rules/:key", { schema: { params: PARAMS } }, async (req) => {
    const actor = ctx.requireAdmin(req);
    await ctx.withMeta((schema) => deleteRule(ctx.pool, schema, actor, (req.params as { key: string }).key), true);
    return { deleted: true };
  });

  api.put(
    "/automation/order",
    { schema: { body: { type: "object", required: ["keys"], additionalProperties: false, properties: { keys: { type: "array", minItems: 1, maxItems: 1000, items: KEY } } } } },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      return { rules: await ctx.withMeta((schema) => orderRules(ctx.pool, schema, actor, (req.body as { keys: string[] }).keys), true) };
    },
  );

  api.post(
    "/automation/test",
    {
      schema: {
        body: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: ID,
            key: KEY,
            rule: { type: "object", required: ["type", "definition"], additionalProperties: false, properties: { type: KEY, definition: { type: "object" }, key: KEY, name: NAME } },
          },
        },
      },
    },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      return ctx.withMeta((schema) => testRule(ctx.pool, schema, actor, req.body as Parameters<typeof testRule>[3]));
    },
  );

  // A set of rules at once (ADR-0096), such as templates/automation-rules.json: taken keys and rules that do not fit
  // the schema are skipped with the reason, so a second import adds only what is new.
  api.post(
    "/automation/import",
    {
      schema: {
        body: {
          type: "object",
          required: ["rules"],
          additionalProperties: false,
          properties: {
            rules: {
              type: "array",
              maxItems: IMPORT_LIMIT,
              items: {
                type: "object",
                required: ["key", "name", "type", "definition"],
                additionalProperties: false,
                properties: { key: KEY, name: NAME, description: DESCRIPTION, type: KEY, enabled: { type: "boolean" }, definition: { type: "object" } },
              },
            },
            dryRun: { type: "boolean" },
            enabled: { type: "boolean" },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = ctx.requireAdmin(req);
      const { rules, dryRun, enabled } = req.body as { rules: RuleInput[]; dryRun?: boolean; enabled?: boolean };
      const out = await ctx.withMeta((schema) => importRules(ctx.pool, schema, actor, rules, { dryRun: dryRun === true, ...(enabled === false ? { enabled: false } : {}) }), !dryRun);
      return reply.code(dryRun || out.created.length === 0 ? 200 : 201).send(out);
    },
  );

  // A status rollup (ADR-0058) turned into rules, its `auto` switched off, in one transaction; `dryRun` only lists them.
  api.post(
    "/automation/from-rollup",
    { schema: { body: { type: "object", required: ["type", "field"], additionalProperties: false, properties: { type: KEY, field: KEY, dryRun: { type: "boolean" } } } } },
    async (req, reply) => {
      const actor = ctx.requireAdmin(req);
      const { type, field, dryRun } = req.body as { type: string; field: string; dryRun?: boolean };
      const out = await ctx.withMeta((schema) => convertRollup(ctx.pool, schema, actor, type, field, dryRun === true), !dryRun);
      return reply.code(dryRun ? 200 : 201).send(out);
    },
  );

  api.get(
    "/automation/runs",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { rule: KEY, outcome: { type: "string", enum: ["changed", "error"] }, before: ID, limit: { type: "integer", minimum: 1, maximum: 500 } },
        },
      },
    },
    async (req) => {
      ctx.requireAdmin(req);
      return listRuns(ctx.pool, req.query as Parameters<typeof listRuns>[1]);
    },
  );
}
