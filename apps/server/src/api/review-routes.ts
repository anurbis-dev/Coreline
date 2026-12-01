// Review routes (ADR-0037, docs/API.md "Review"): Sight's FORMAT.md rows on a file field of a record.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Authenticated } from "../auth/auth.ts";
import type { Access } from "../auth/permissions.ts";
import type { FileService } from "../files/files.ts";
import type { LoadedSchema } from "../meta/meta.ts";
import { exportReview, importReview } from "../review/srev.ts";
import { StaleSchemaError } from "../data/write.ts";
import { mirrorStatus, noteSource, remirrorReview } from "../review/mirror.ts";
import { ID_PATTERN, mergeReview, linkShot, readReview, ReviewError, rowKey, MAX_ROWS, type Target } from "../review/review.ts";

interface Context {
  pool: pg.Pool;
  files: FileService | undefined;
  signedIn(req: FastifyRequest): Authenticated;
  accessOf(req: FastifyRequest): Promise<Access>;
  schema(): Promise<LoadedSchema>;
  /** Loads the schema again after another server changed it. */
  reloadSchema(): Promise<LoadedSchema>;
  /** The server's version, written as the `app` of exported packages. */
  version: string;
}

const MiB = 1024 * 1024;
const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const HEX = { type: "string", pattern: ID_PATTERN } as const;
const TARGET = { type: KEY, id: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, field: KEY } as const;
const PARAMS = { type: "object", properties: TARGET } as const;
const ROWS_BODY = {
  type: "object",
  additionalProperties: false,
  // A .srev package ({ annotations, ... }) goes to .../import; without this its keys would be dropped silently.
  anyOf: [{ required: ["rows"] }, { required: ["deleted"] }],
  properties: {
    rows: { type: "array", maxItems: MAX_ROWS, items: { type: "object" } },
    deleted: { type: "array", maxItems: MAX_ROWS, items: { type: "object" } },
  },
} as const;

/** The name the review shows for the signed-in user. */
export const authorName = (a: Authenticated) => a.user.name || a.user.login;

export function registerReviewRoutes(api: FastifyInstance, ctx: Context): void {
  const target = (req: FastifyRequest): Target => {
    const p = req.params as { type: string; id: number; field: string };
    return { type: p.type, id: p.id, field: p.field };
  };
  const base = "/review/:type/:id/:field";
  // Writes that mirror notes write records, which check the schema version (ADR-0042): reload once and retry.
  const fresh = async <T>(req: FastifyRequest, fn: (schema: LoadedSchema, access: Access) => Promise<T>): Promise<T> => {
    try {
      return await fn(await ctx.schema(), await ctx.accessOf(req));
    } catch (e) {
      if (!(e instanceof StaleSchemaError)) throw e;
      await ctx.reloadSchema();
      return fn(await ctx.schema(), await ctx.accessOf(req));
    }
  };

  api.get(base, { schema: { params: PARAMS } }, async (req) => readReview(ctx.pool, await ctx.schema(), await ctx.accessOf(req), ctx.files, target(req)));

  // Another copy of the review (Sight, a .srev, the phone app): merged, authors kept as given, odd ids re-derived.
  api.post(`${base}/merge`, { bodyLimit: 16 * MiB, schema: { params: PARAMS, body: ROWS_BODY } }, async (req) => {
    const b = req.body as { rows?: unknown[]; deleted?: unknown[] };
    const r = await fresh(req, (schema, access) => mergeReview(ctx.pool, schema, access, target(req), { rows: b.rows ?? [], deleted: b.deleted ?? [], rederive: true }));
    return { changed: r.changed, stats: r.stats, seq: r.seq };
  });

  // The web client's write queue: the same merge, with the signed-in user as the author of what is new.
  api.post(`${base}/rows`, { bodyLimit: 16 * MiB, schema: { params: PARAMS, body: ROWS_BODY } }, async (req) => {
    const b = req.body as { rows?: unknown[]; deleted?: unknown[] };
    const r = await fresh(req, (schema, access) =>
      mergeReview(ctx.pool, schema, access, target(req), { rows: b.rows ?? [], deleted: b.deleted ?? [], author: authorName(ctx.signedIn(req)) }),
    );
    return { changed: r.changed, stats: r.stats, seq: r.seq };
  });

  // One row, merged with the stored copy (never replaced): two replies written at once both stay.
  api.put(
    `${base}/rows/:rowId`,
    { bodyLimit: 2 * MiB, schema: { params: { type: "object", properties: { ...TARGET, rowId: HEX } }, body: { type: "object" } } },
    async (req) => {
      const rowId = rowKey((req.params as { rowId: string }).rowId);
      const body = req.body as Record<string, unknown>;
      if (body.id !== undefined && (typeof body.id !== "string" || rowKey(body.id) !== rowId)) throw new ReviewError(400, "the row's id differs from the one in the URL");
      const r = await fresh(req, (schema, access) =>
        mergeReview(ctx.pool, schema, access, target(req), { rows: [{ ...body, id: rowId }], deleted: [], author: authorName(ctx.signedIn(req)) }),
      );
      return { row: r.merged[0] ?? null, changed: r.changed.length > 0, seq: r.seq };
    },
  );

  // A tombstone through the same merge: it deletes only when it is later than the row's content.
  api.delete(
    `${base}/rows/:rowId`,
    {
      schema: {
        params: { type: "object", properties: { ...TARGET, rowId: HEX } },
        querystring: { type: "object", additionalProperties: false, properties: { deletedAt: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } } },
      },
    },
    async (req) => {
      const rowId = rowKey((req.params as { rowId: string }).rowId);
      const at = (req.query as { deletedAt?: number }).deletedAt ?? Date.now();
      const r = await fresh(req, (schema, access) => mergeReview(ctx.pool, schema, access, target(req), { rows: [], deleted: [{ id: rowId, deleted_at: at }] }));
      return { row: r.merged[0] ?? null, changed: r.changed.length > 0, seq: r.seq };
    },
  );

  // A .srev package (Sight's FORMAT.md): the review's rows, tombstones, media identity and pictures.
  api.get(`${base}/export`, { schema: { params: PARAMS } }, async (req, reply) => {
    const t = target(req);
    const pkg = await exportReview(ctx.pool, await ctx.schema(), await ctx.accessOf(req), ctx.files, t, {
      app: `Coreline ${ctx.version}`,
      author: authorName(ctx.signedIn(req)),
    });
    reply.header("content-disposition", `attachment; filename="${t.type}-${t.id}-${t.field}.srev"`);
    return pkg;
  });

  // Imports a package into this review: pictures stored as shots, rows merged with the authors given.
  api.post(`${base}/import`, { bodyLimit: 64 * MiB, schema: { params: PARAMS, body: { type: "object" } } }, async (req) => {
    const r = await fresh(req, (schema, access) => importReview(ctx.pool, schema, access, ctx.files, target(req), req.body));
    return { changed: r.changed, stats: r.stats, seq: r.seq, shotsAdded: r.shotsAdded, shotsSkipped: r.shotsSkipped };
  });

  // A picture for notes and reference images: an uploaded file (POST /api/uploads) linked under its shot id.
  api.put(
    `${base}/shots/:shotId`,
    {
      schema: {
        params: { type: "object", properties: { ...TARGET, shotId: HEX } },
        body: { type: "object", required: ["file"], additionalProperties: false, properties: { file: { type: "integer", minimum: 1 } } },
      },
    },
    async (req, reply) => {
      const shotId = (req.params as { shotId: string }).shotId;
      const r = await linkShot(ctx.pool, await ctx.schema(), await ctx.accessOf(req), target(req), shotId, (req.body as { file: number }).file);
      return reply.code(r.created ? 201 : 200).send(r);
    },
  );

  // Review notes mirrored into note records (ADR-0042): whether the mirror runs, a whole review mirrored again, and
  // the review a mirrored note comes from.
  api.get("/review/note-mirror", async (req) => {
    ctx.signedIn(req);
    return mirrorStatus(ctx.pool, await ctx.schema());
  });
  api.post(`${base}/mirror`, { schema: { params: PARAMS } }, async (req) => fresh(req, (schema, access) => remirrorReview(ctx.pool, schema, access, target(req))));
  api.get("/review-notes/:type/:id", { schema: { params: { type: "object", properties: { type: KEY, id: TARGET.id } } } }, async (req) => {
    const p = req.params as { type: string; id: number };
    return noteSource(ctx.pool, await ctx.schema(), await ctx.accessOf(req), p.type, p.id);
  });
}
