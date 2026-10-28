// Uploads and media delivery over HTTP (ADR-0013).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import type { Authenticated } from "../auth/auth.ts";
import type { Access } from "../auth/permissions.ts";
import { FileError, MAX_CHUNK, type FileService } from "../files/files.ts";
import { queryRecords } from "../data/query.ts";
import type { LoadedSchema } from "../meta/meta.ts";

interface Context {
  files: FileService | undefined;
  signedIn(req: FastifyRequest): Authenticated;
  accessOf(req: FastifyRequest): Promise<Access>;
  schema(): Promise<LoadedSchema>;
  pool: import("pg").Pool;
  requireAdmin(req: FastifyRequest): number;
}

const UUID = { type: "string", pattern: "^[0-9a-f-]{36}$" } as const;
const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

export function registerFileRoutes(api: FastifyInstance, ctx: Context): void {
  const files = (): FileService => {
    if (!ctx.files) throw new FileError(503, "file storage is not configured on this server");
    return ctx.files;
  };
  // Chunks arrive as raw bytes and are streamed to storage, never buffered whole.
  api.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));

  api.post(
    "/uploads",
    {
      schema: {
        body: {
          type: "object",
          required: ["name", "size"],
          additionalProperties: false,
          properties: { name: { type: "string", minLength: 1, maxLength: 255 }, size: { type: "integer", minimum: 0 }, mime: { type: "string", maxLength: 255 } },
        },
      },
    },
    async (req, reply) => {
      const b = req.body as { name: string; size: number; mime?: string };
      const upload = await files().createUpload(ctx.signedIn(req).user, { name: b.name, size: b.size, mime: b.mime ?? "application/octet-stream" });
      return reply.code(201).send({ ...upload, size: b.size, chunkSize: MAX_CHUNK });
    },
  );

  api.get("/uploads/limits", async (req) => files().uploadLimits(ctx.signedIn(req).user));

  api.get("/uploads/:id", { schema: { params: { type: "object", properties: { id: UUID } } } }, async (req) =>
    files().uploadStatus(ctx.signedIn(req).user.id, (req.params as { id: string }).id),
  );

  api.put("/uploads/:id", { schema: { params: { type: "object", properties: { id: UUID } } } }, async (req) => {
    const m = CONTENT_RANGE.exec(String(req.headers["content-range"] ?? ""));
    if (!m) throw new FileError(400, "Content-Range: bytes START-END/TOTAL is required");
    if (!(req.body && typeof (req.body as Readable).pipe === "function")) throw new FileError(415, "send the chunk as application/octet-stream");
    return files().appendChunk(
      ctx.signedIn(req).user.id,
      (req.params as { id: string }).id,
      { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) },
      req.body as Readable,
    );
  });

  api.post(
    "/uploads/:id/complete",
    {
      schema: {
        params: { type: "object", properties: { id: UUID } },
        body: { type: ["object", "null"], additionalProperties: false, properties: { sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" } } },
      },
    },
    async (req) => {
      const f = await files().completeUpload(ctx.signedIn(req).user.id, (req.params as { id: string }).id, (req.body as { sha256?: string } | null)?.sha256);
      return files().describe(f.id);
    },
  );

  // A file the user uploaded (or any file, for administrators): status and signed URLs.
  api.get("/files/:id", { schema: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 } } } } }, async (req, reply) => {
    const a = ctx.signedIn(req);
    const id = (req.params as { id: number }).id;
    const f = await files().get(id);
    if (!f || (!a.user.isAdmin && Number(f.uploaded_by) !== a.user.id)) return reply.code(404).send({ error: { code: "not_found", message: `file ${id} does not exist` } });
    return files().describe(id);
  });

  // Signed URLs for a file field, only for records and fields the user may see.
  api.get(
    "/records/:type/:id/files/:field",
    { schema: { params: { type: "object", properties: { type: KEY, id: { type: "integer", minimum: 1 }, field: KEY } } } },
    async (req, reply) => {
      const { type, id, field } = req.params as { type: string; id: number; field: string };
      const access = await ctx.accessOf(req);
      const view = access.schema.types.get(type)?.fields.get(field);
      if (!view || (view.def.type !== "file" && view.def.type !== "image")) return reply.code(404).send({ error: { code: "not_found", message: `no file field "${field}" on ${type}` } });
      const res = await queryRecords(ctx.pool, await ctx.schema(), { type, filter: { field: "id", op: "is", value: id }, limit: 1 }, access);
      const value = res.records[0]?.fields[field] as { id?: number } | null | undefined;
      if (!value?.id) return reply.code(404).send({ error: { code: "not_found", message: "no file there" } });
      return files().describe(value.id);
    },
  );

  // Storages (ADR-0024), administrators only.
  api.get("/admin/storage", async (req) => {
    ctx.requireAdmin(req);
    return files().storageSummary();
  });

  api.post(
    "/admin/storage/check",
    { schema: { body: { type: "object", required: ["storage"], additionalProperties: false, properties: { storage: KEY } } } },
    async (req) => {
      ctx.requireAdmin(req);
      return files().checkStorage((req.body as { storage: string }).storage);
    },
  );

  api.post(
    "/admin/storage/move",
    {
      schema: {
        body: {
          type: "object",
          required: ["to"],
          additionalProperties: false,
          properties: { to: KEY, from: KEY, limit: { type: "integer", minimum: 1, maximum: 100000 } },
        },
      },
    },
    async (req) => {
      ctx.requireAdmin(req);
      const b = req.body as { to: string; from?: string; limit?: number };
      return files().moveFiles(b.to, { ...(b.from ? { from: b.from } : {}), ...(b.limit ? { limit: b.limit } : {}) });
    },
  );

  // Media by signed URL: no session needed, so <video>, <img>, and the agent can fetch it directly.
  api.get(
    "/media/:id/:kind",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, kind: { type: "string", pattern: "^[a-z_]{1,32}$" } } },
        querystring: { type: "object", required: ["exp", "sig"], properties: { exp: { type: "integer" }, sig: { type: "string", maxLength: 100 } } },
      },
    },
    async (req, reply) => {
      const { id, kind } = req.params as { id: number; kind: string };
      const { exp, sig } = req.query as { exp: number; sig: string };
      if (!files().verify(id, kind, exp, sig)) return reply.code(403).send({ error: { code: "forbidden", message: "link expired or invalid" } });
      const where = await files().locate(id, kind);
      if (!where) return reply.code(404).send({ error: { code: "not_found", message: "no such file or rendition" } });
      // Object storages serve the bytes themselves through a link that expires with this one (ADR-0024).
      const storage = files().storage(where.storage);
      if (storage.signedUrl) {
        reply.header("cache-control", "no-store");
        return reply.redirect(storage.signedUrl(where.key, exp - Math.floor(Date.now() / 1000), { mime: where.mime, filename: where.name }), 302);
      }
      return sendRange(req, reply, files(), where);
    },
  );
}

async function sendRange(
  req: FastifyRequest,
  reply: FastifyReply,
  files: FileService,
  where: { storage: string; key: string; mime: string; size: number; name: string },
): Promise<FastifyReply> {
  const storage = files.storage(where.storage);
  reply.header("accept-ranges", "bytes");
  reply.header("content-type", where.mime);
  reply.header("cache-control", "private, max-age=3600");
  reply.header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(where.name)}`);
  reply.header("x-content-type-options", "nosniff");
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (range && where.size > 0) {
    let start = range[1] ? Number(range[1]) : NaN;
    let end = range[2] ? Number(range[2]) : where.size - 1;
    // "bytes=-500" means the last 500 bytes.
    if (Number.isNaN(start)) {
      start = Math.max(0, where.size - end);
      end = where.size - 1;
    }
    end = Math.min(end, where.size - 1);
    if (start > end || start >= where.size) {
      reply.header("content-range", `bytes */${where.size}`);
      return reply.code(416).send();
    }
    reply.header("content-range", `bytes ${start}-${end}/${where.size}`);
    reply.header("content-length", String(end - start + 1));
    return reply.code(206).send(await storage.read(where.key, { start, end }));
  }
  reply.header("content-length", String(where.size));
  return reply.send(await storage.read(where.key));
}
