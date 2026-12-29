// Uploads and media delivery over HTTP (ADR-0013).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import type { Authenticated } from "../auth/auth.ts";
import type { Access } from "../auth/permissions.ts";
import { FileError, MAX_CHUNK, type FileService } from "../files/files.ts";
import { ZipError } from "../files/zip.ts";
import { cancelJob, listJobs, MAX_REGENERATE, MAX_REGENERATE_RECORDS, regenerate, setFileColorSpace, type RegenerateInput } from "../files/regenerate.ts";
import { COLOR_SPACES } from "../files/color.ts";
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
        body: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: {
            sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
            // The file's input colour space and the project it is for (ADR-0106); both optional.
            colorSpace: { type: ["string", "null"], enum: [...Object.keys(COLOR_SPACES), null] },
            project: { type: ["integer", "null"], minimum: 1 },
          },
        },
      },
    },
    async (req) => {
      const b = (req.body ?? {}) as { sha256?: string; colorSpace?: string | null; project?: number | null };
      const f = await files().completeUpload(ctx.signedIn(req).user.id, (req.params as { id: string }).id, b.sha256, { colorSpace: b.colorSpace ?? null, project: b.project ?? null });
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

  // Regenerating renditions with the current media settings (ADR-0072 amendment). Permissions are checked per file in
  // regenerate(): edit on a record holding it, or administrator; a project or a date is for administrators.
  api.post(
    "/files/regenerate",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            files: { type: "array", maxItems: MAX_REGENERATE, items: { type: "integer", minimum: 1 } },
            records: {
              type: "object",
              required: ["type", "ids"],
              additionalProperties: false,
              properties: { type: KEY, ids: { type: "array", minItems: 1, maxItems: MAX_REGENERATE_RECORDS, items: { type: "integer", minimum: 1 } }, field: KEY },
            },
            project: { type: "integer", minimum: 1 },
            before: { type: "string", maxLength: 40 },
            dryRun: { type: "boolean" },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await regenerate(ctx.pool, await ctx.schema(), await ctx.accessOf(req), files().mediaQueue, req.body as RegenerateInput);
      return reply.code(result.job ? 202 : 200).send(result);
    },
  );

  // A file's own input colour space (ADR-0106); null goes back to the settings. Then its renditions are made again.
  api.put(
    "/files/:id/color-space",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "integer", minimum: 1 } } },
        body: { type: "object", required: ["colorSpace"], additionalProperties: false, properties: { colorSpace: { type: ["string", "null"], enum: [...Object.keys(COLOR_SPACES), null] } } },
      },
    },
    async (req) => {
      const id = (req.params as { id: number }).id;
      return setFileColorSpace(ctx.pool, await ctx.schema(), await ctx.accessOf(req), files().mediaQueue, id, (req.body as { colorSpace: string | null }).colorSpace);
    },
  );

  // Regenerate jobs with their progress: everyone's for administrators, otherwise one's own.
  api.get("/files/jobs", { schema: { querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200 } } } } }, async (req) => {
    const a = ctx.signedIn(req);
    const limit = (req.query as { limit?: number }).limit;
    return { jobs: await listJobs(ctx.pool, { actorId: a.user.id, admin: a.user.isAdmin }, limit ? { limit } : {}) };
  });

  api.get("/files/jobs/:id", { schema: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 } } } } }, async (req, reply) => {
    const a = ctx.signedIn(req);
    const id = (req.params as { id: number }).id;
    const [job] = await listJobs(ctx.pool, { actorId: a.user.id, admin: a.user.isAdmin }, { id });
    return job ?? reply.code(404).send({ error: { code: "not_found", message: `no job ${id}` } });
  });

  // Cancelling a regenerate job (ADR-0072 amendment "cancel"): its author or an administrator.
  api.post("/files/jobs/:id/cancel", { schema: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 } } } } }, async (req) => {
    const a = ctx.signedIn(req);
    return cancelJob(ctx.pool, { actorId: a.user.id, admin: a.user.isAdmin }, (req.params as { id: number }).id);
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

  // A zip file's members by signed URL (ADR-0040): a model with its textures and buffers in one archive. The signature
  // is in the path, so URLs a loader makes relative to a member keep it. An empty member path lists the members.
  // Members are served as bytes or pictures, never as a page: no HTML type, a sandbox CSP, and no sniffing.
  api.get(
    "/media/:id/zip/:exp/:sig/*",
    { schema: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, exp: { type: "integer" }, sig: { type: "string", maxLength: 100 } } } } },
    async (req, reply) => {
      const { id, exp, sig, "*": rest } = req.params as { id: number; exp: number; sig: string; "*": string };
      if (!files().verify(id, "zip", exp, sig)) return reply.code(403).send({ error: { code: "forbidden", message: "link expired or invalid" } });
      reply.header("x-content-type-options", "nosniff").header("content-security-policy", "sandbox; default-src 'none'");
      try {
        if (!rest) {
          const index = await files().zipIndex(id);
          if (!index) return reply.code(404).send({ error: { code: "not_found", message: "no such archive" } });
          reply.header("cache-control", "private, max-age=3600");
          return { members: index.map((m) => ({ path: m.path, size: m.size })) };
        }
        // The router has decoded the path already: a member named "100%.png" is asked for as "100%25.png".
        const path = rest;
        const m = await files().zipMember(id, path);
        if (!m) return reply.code(404).send({ error: { code: "not_found", message: `no member "${path}" in the archive` } });
        reply
          .header("content-type", m.mime)
          .header("content-length", String(m.size))
          .header("cache-control", "private, max-age=3600")
          .header("content-disposition", `${m.mime.startsWith("image/") || m.mime.startsWith("model/") ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(m.path.slice(m.path.lastIndexOf("/") + 1))}`);
        return reply.send(m.stream);
      } catch (e) {
        if (e instanceof ZipError) return reply.code(e.status).send({ error: { code: e.status === 413 ? "too_large" : e.status === 502 ? "storage" : "unsupported", message: e.message } });
        throw e;
      }
    },
  );

  // Media by signed URL: no session needed, so <video>, <img>, and the agent can fetch it directly.
  api.get(
    "/media/:id/:kind",
    {
      schema: {
        params: { type: "object", properties: { id: { type: "integer", minimum: 1 }, kind: { type: "string", pattern: "^[a-z_]{1,32}$" } } },
        // v: the renditions' version (ADR-0072 amendment), for caches only.
        querystring: { type: "object", required: ["exp", "sig"], properties: { exp: { type: "integer" }, sig: { type: "string", maxLength: 100 }, v: { type: "string", maxLength: 20 } } },
      },
    },
    async (req, reply) => {
      const { id, kind } = req.params as { id: number; kind: string };
      const { exp, sig } = req.query as { exp: number; sig: string };
      if (!files().verify(id, kind, exp, sig)) return reply.code(403).send({ error: { code: "forbidden", message: "link expired or invalid" } });
      const where = await files().locate(id, kind);
      if (!where) return reply.code(404).send({ error: { code: "not_found", message: "no such file or rendition" } });
      // Object storages serve the bytes themselves through a link that expires with this one (ADR-0024). The scrub
      // sound is the exception (ADR-0116): the player reads it with fetch(), which a cross-origin redirect would put
      // under the bucket's CORS rules, so it is always sent from here (a 48 s window is about 1.5 MB).
      const storage = files().storage(where.storage);
      if (storage.signedUrl && kind !== "scrub_audio") {
        reply.header("cache-control", "no-store");
        return reply.redirect(storage.signedUrl(where.key, exp - Math.floor(Date.now() / 1000), { mime: where.mime, filename: where.name }), 302);
      }
      // Opened as a page (an attachment's "open"), a file is shown, never run: an SVG or HTML upload with a script runs
      // in a sandbox with no origin and nothing allowed (ADR-0067). Pictures and videos embedded in pages are unaffected.
      reply.header("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
      return sendRange(req, reply, files(), where);
    },
  );
}

/** Sends a stored object, or the single byte range the request asks for (206). */
export async function sendRange(
  req: FastifyRequest,
  reply: FastifyReply,
  files: FileService,
  where: { storage: string; key: string; mime: string; size: number; name: string },
  options: { cacheControl?: string; disposition?: "inline" | "attachment" } = {},
): Promise<FastifyReply> {
  const storage = files.storage(where.storage);
  reply.header("accept-ranges", "bytes");
  reply.header("content-type", where.mime);
  reply.header("cache-control", options.cacheControl ?? "private, max-age=3600");
  reply.header("content-disposition", `${options.disposition ?? "inline"}; filename*=UTF-8''${encodeURIComponent(where.name)}`);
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
