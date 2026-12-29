// Schema editing for the admin panel (ADR-0019): change, order, retire, and restore types and fields; edit status
// lists; switch entity types and fields per project. Every change is a schema event; clients reload the schema.

import type { FastifyInstance, FastifyRequest } from "fastify";
import { FIELD_TYPES } from "@coreline/shared";
import { MetaError, type LoadedSchema, type MetaService } from "../meta/meta.ts";
import { isRollupShape, rollupProblem } from "../tasks/rollups.ts";

interface Context {
  meta: MetaService;
  /** The current schema, to check settings that name other fields (rollups, ADR-0058). */
  schema(): Promise<LoadedSchema>;
  requireAdmin(req: FastifyRequest): number;
  reload(): Promise<LoadedSchema>;
  describe(s: LoadedSchema, project?: number): unknown;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const LABEL = { type: "string", minLength: 1, maxLength: 200 } as const;
const TEXT = { type: "string", maxLength: 2000 } as const;
/** Translations of a display name (ADR-0119), checked by MetaService: a language's name, or null / "" to remove it. */
export const NAMES = { type: "object", maxProperties: 20, additionalProperties: { type: ["string", "null"], maxLength: 200 } } as const;
const CHOICES = {
  type: "array",
  minItems: 1,
  maxItems: 500,
  items: {
    type: "object",
    required: ["key", "label"],
    additionalProperties: false,
    properties: { key: KEY, label: LABEL, color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, hidden: { type: "boolean" }, names: NAMES },
  },
} as const;
const TYPE_PARAMS = { type: "object", properties: { type: KEY } } as const;
const FIELD_PARAMS = { type: "object", properties: { type: KEY, field: KEY } } as const;

export function registerSchemaAdminRoutes(api: FastifyInstance, ctx: Context): void {
  const done = async () => ctx.describe(await ctx.reload());

  api.patch(
    "/schema/entity-types/:type",
    {
      schema: {
        params: TYPE_PARAMS,
        body: {
          type: "object",
          minProperties: 1,
          additionalProperties: false,
          properties: {
            label: LABEL,
            labelPlural: LABEL,
            names: NAMES,
            pluralNames: NAMES,
            description: TEXT,
            core: { type: "boolean" },
            projectDefault: { type: "boolean" },
            searchable: { type: "boolean" },
            displayField: { anyOf: [KEY, { type: "null" }] },
            thumbnail: { anyOf: [{ type: "array", maxItems: 5, items: { type: "object" } }, { type: "null" }] },
          },
        },
      },
    },
    async (req) => {
      await ctx.meta.updateEntityType(ctx.requireAdmin(req), (req.params as { type: string }).type, req.body as Parameters<MetaService["updateEntityType"]>[2]);
      return done();
    },
  );

  api.post("/schema/entity-types/:type/retire", { schema: { params: TYPE_PARAMS } }, async (req) => {
    await ctx.meta.retireEntityType(ctx.requireAdmin(req), (req.params as { type: string }).type);
    return done();
  });
  api.post("/schema/entity-types/:type/restore", { schema: { params: TYPE_PARAMS } }, async (req) => {
    await ctx.meta.restoreEntityType(ctx.requireAdmin(req), (req.params as { type: string }).type);
    return done();
  });

  api.patch(
    "/schema/entity-types/:type/fields/:field",
    {
      schema: {
        params: FIELD_PARAMS,
        body: {
          type: "object",
          minProperties: 1,
          additionalProperties: false,
          properties: {
            label: LABEL,
            names: NAMES,
            description: TEXT,
            required: { type: "boolean" },
            unique: { type: "boolean" },
            projectDefault: { type: "boolean" },
            // A formula field's type (ADR-0093): one its result allows.
            type: { enum: [...FIELD_TYPES] },
            settings: {
              type: "object",
              minProperties: 1,
              additionalProperties: false,
              properties: {
                // A query field's new definition (ADR-0070), checked by MetaService.
                query: { type: "object" },
                // A formula field's new source (ADR-0093), checked by MetaService.
                formula: { type: "string", maxLength: 10000 },
                values: CHOICES,
                targets: { type: "array", minItems: 1, maxItems: 50, items: KEY },
                decimals: { type: ["integer", "null"] },
                currency: { type: "string" },
                fps: { type: "number" },
                // Any JSON value, checked against the field type (ADR-0030); null removes the default.
                default: {},
                // A status rollup (ADR-0058); null removes it.
                rollup: {},
                // Finance and read-only flags (ADR-0088); false or null removes them.
                finance: { type: ["boolean", "null"] },
                readOnly: { type: ["boolean", "null"] },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const { type, field } = req.params as { type: string; field: string };
      // Administrators only, before anything about the schema is said in an error.
      const actor = ctx.requireAdmin(req);
      const patch = (req.body as { settings?: { rollup?: unknown; values?: Array<{ key: string }> } }).settings;
      const rollup = patch?.rollup;
      if (rollup !== undefined && rollup !== null) {
        // The rule names another type's fields and values: checked against the schema it will run on, with this
        // patch's own choices when it changes them too.
        const schema = await ctx.schema();
        const current = schema.types.get(type)?.fields.get(field)?.def;
        if (!current) throw new MetaError(`unknown field "${field}" on "${type}"`);
        const def = Array.isArray(patch?.values) ? { ...current, values: patch.values.map((v) => v.key) } : current;
        if (!isRollupShape(rollup)) throw new MetaError("rollup must be { type, via, field, rules: [{ all | any: [values], then }], else?, auto? }");
        const problem = rollupProblem(schema, type, def, rollup);
        if (problem) throw new MetaError(`rollup: ${problem}`);
      }
      await ctx.meta.updateField(actor, type, field, req.body as Parameters<MetaService["updateField"]>[3]);
      return done();
    },
  );

  api.post("/schema/entity-types/:type/fields/:field/retire", { schema: { params: FIELD_PARAMS } }, async (req) => {
    const { type, field } = req.params as { type: string; field: string };
    await ctx.meta.retireField(ctx.requireAdmin(req), type, field);
    return done();
  });
  api.post("/schema/entity-types/:type/fields/:field/restore", { schema: { params: FIELD_PARAMS } }, async (req) => {
    const { type, field } = req.params as { type: string; field: string };
    await ctx.meta.restoreField(ctx.requireAdmin(req), type, field);
    return done();
  });

  api.put(
    "/schema/entity-types/:type/field-order",
    { schema: { params: TYPE_PARAMS, body: { type: "object", required: ["fields"], additionalProperties: false, properties: { fields: { type: "array", maxItems: 500, items: KEY } } } } },
    async (req) => {
      await ctx.meta.orderFields(ctx.requireAdmin(req), (req.params as { type: string }).type, (req.body as { fields: string[] }).fields);
      return done();
    },
  );

  api.patch(
    "/schema/status-lists/:key",
    {
      schema: {
        params: { type: "object", properties: { key: KEY } },
        body: { type: "object", minProperties: 1, additionalProperties: false, properties: { label: LABEL, names: NAMES, statuses: CHOICES } },
      },
    },
    async (req) => {
      await ctx.meta.updateStatusList(ctx.requireAdmin(req), (req.params as { key: string }).key, req.body as Parameters<MetaService["updateStatusList"]>[2]);
      return done();
    },
  );

  api.get("/schema/retired", async (req) => {
    ctx.requireAdmin(req);
    return ctx.meta.retired();
  });

  // Entity types per project: true / false switch a type, null goes back to its default.
  api.put(
    "/projects/:id/entity-types",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "integer", minimum: 1 } } },
        body: {
          type: "object",
          required: ["types"],
          additionalProperties: false,
          properties: { types: { type: "object", minProperties: 1, maxProperties: 200, additionalProperties: { type: ["boolean", "null"] } } },
        },
      },
    },
    async (req) => {
      const id = (req.params as { id: number }).id;
      await ctx.meta.setProjectEntityTypes(ctx.requireAdmin(req), id, (req.body as { types: Record<string, boolean | null> }).types);
      return ctx.describe(await ctx.reload(), id);
    },
  );

  // Fields per project (ADR-0031), keyed "type.field": true / false switch a field, null goes back to its default.
  api.put(
    "/projects/:id/fields",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "integer", minimum: 1 } } },
        body: {
          type: "object",
          required: ["fields"],
          additionalProperties: false,
          properties: {
            fields: {
              type: "object",
              minProperties: 1,
              maxProperties: 1000,
              propertyNames: { pattern: "^[a-z][a-z0-9_]{0,39}\\.[a-z][a-z0-9_]{0,39}$" },
              additionalProperties: { type: ["boolean", "null"] },
            },
          },
        },
      },
    },
    async (req) => {
      const id = (req.params as { id: number }).id;
      await ctx.meta.setProjectFields(ctx.requireAdmin(req), id, (req.body as { fields: Record<string, boolean | null> }).fields);
      return ctx.describe(await ctx.reload(), id);
    },
  );
}
