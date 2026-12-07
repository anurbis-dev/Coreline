// Coreline Deck releases and the update feed (ADR-0053). The feed and installers need a signed-in user (a Deck sends
// its API key, a browser its session cookie); only the compatibility answer is public. Administrators create, publish
// and roll back releases.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Authenticated } from "../auth/auth.ts";
import type { FileService } from "../files/files.ts";
import { DeckReleaseError, type DeckReleases } from "../deck/releases.ts";
import { sendRange } from "./file-routes.ts";

interface Context {
  releases: DeckReleases;
  files: FileService | undefined;
  signedIn(req: FastifyRequest): Authenticated;
  requireAdmin(req: FastifyRequest): number;
}

const CHANNEL = { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$" } as const;
const VERSION = { type: "string", minLength: 5, maxLength: 64 } as const;
const DEVICE = { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" } as const;
/** Presigned links to an object storage live this long; a download that starts in time finishes. */
const LINK_SECONDS = 3600;

export function registerDeckReleaseRoutes(api: FastifyInstance, ctx: Context): void {
  // Public: a Deck learns before signing in whether it is too old for this server, and where its feed is.
  api.get("/deck/compat", async (_req, reply) => {
    reply.header("cache-control", "no-cache");
    return ctx.releases.compat();
  });

  // A signed-in Deck asks which channel it follows (ADR-0056): its workstation's, its user's, else the studio's.
  api.get(
    "/deck/channel",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["device", "version"],
          additionalProperties: false,
          properties: {
            device: DEVICE,
            name: { type: "string", maxLength: 200 },
            version: VERSION,
            platform: { type: "string", pattern: "^[a-z0-9]{1,16}$" },
            arch: { type: "string", pattern: "^[a-z0-9_]{1,16}$" },
          },
        },
      },
    },
    async (req, reply) => {
      const who = ctx.signedIn(req);
      const q = req.query as { device: string; name?: string; version: string; platform?: string; arch?: string };
      reply.header("cache-control", "no-store");
      return ctx.releases.channelFor(who.user.id, {
        device: q.device,
        name: q.name?.trim() || q.device,
        version: q.version,
        ...(q.platform ? { platform: q.platform } : {}),
        ...(q.arch ? { arch: q.arch } : {}),
      });
    },
  );

  api.get("/deck/downloads", { schema: { querystring: { type: "object", additionalProperties: false, properties: { channel: CHANNEL } } } }, async (req) => {
    ctx.signedIn(req);
    return ctx.releases.downloads((req.query as { channel?: string }).channel);
  });

  // The generic feed electron-updater reads: latest*.yml, installers, update payloads and blockmaps by name.
  api.get(
    "/deck/updates/:channel/:name",
    { schema: { params: { type: "object", properties: { channel: CHANNEL, name: { type: "string", minLength: 1, maxLength: 200 } } } } },
    async (req, reply) => {
      ctx.signedIn(req);
      const { channel, name } = req.params as { channel: string; name: string };
      const where = await ctx.releases.locate(channel, name);
      if (!where) return reply.code(404).send({ error: { code: "not_found", message: `no "${name}" in channel ${channel}` } });
      if (!ctx.files) throw new DeckReleaseError(503, "unavailable", "file storage is not configured on this server");
      const storage = ctx.files.storage(where.storage);
      // Large files from an object storage go straight to the reader (ADR-0024); metadata is small and always fresh.
      if (where.immutable && storage.signedUrl) {
        reply.header("cache-control", "no-store");
        return reply.redirect(storage.signedUrl(where.key, LINK_SECONDS, { mime: where.mime, filename: where.name }), 302);
      }
      return sendRange(req, reply, ctx.files, where, {
        cacheControl: where.immutable ? "private, max-age=31536000, immutable" : "no-cache",
        disposition: where.immutable ? "attachment" : "inline",
      });
    },
  );

  api.get("/admin/deck/releases", async (req) => {
    ctx.requireAdmin(req);
    return ctx.releases.list();
  });

  api.post(
    "/admin/deck/releases",
    {
      schema: {
        body: {
          type: "object",
          required: ["files"],
          additionalProperties: false,
          properties: {
            version: VERSION,
            notes: { type: "string", maxLength: 10_000 },
            files: { type: "array", minItems: 1, maxItems: 100, items: { type: "integer", minimum: 1 } },
            channel: CHANNEL,
            mandatory: { type: "boolean" },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = ctx.requireAdmin(req);
      const b = req.body as { version?: string; notes?: string; files: number[]; channel?: string; mandatory?: boolean };
      return reply.code(201).send(await ctx.releases.create(actor, b));
    },
  );

  // Publishing a release to a channel, or rolling the channel back to an older one.
  api.put(
    "/admin/deck/channels/:channel",
    {
      schema: {
        params: { type: "object", properties: { channel: CHANNEL } },
        body: { type: "object", required: ["version"], additionalProperties: false, properties: { version: VERSION, mandatory: { type: "boolean" } } },
      },
    },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      const b = req.body as { version: string; mandatory?: boolean };
      return ctx.releases.publish(actor, (req.params as { channel: string }).channel, b.version, b.mandatory === true);
    },
  );

  // Who follows which channel (ADR-0056): people and workstations put on a channel, and the workstations seen.
  api.get("/admin/deck/assignments", async (req) => {
    ctx.requireAdmin(req);
    return ctx.releases.assignments();
  });

  api.put(
    "/admin/deck/assignments",
    {
      schema: {
        body: {
          type: "object",
          required: ["channel"],
          additionalProperties: false,
          properties: { user: { type: "integer", minimum: 1 }, device: DEVICE, channel: { anyOf: [CHANNEL, { type: "null" }] } },
        },
      },
    },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      const b = req.body as { user?: number; device?: string; channel: string | null };
      if ((b.user === undefined) === (b.device === undefined)) throw new DeckReleaseError(400, "invalid", "give either user or device");
      const target = b.user !== undefined ? { user: b.user } : { device: b.device! };
      return { ...target, ...(await ctx.releases.assign(actor, target, b.channel)) };
    },
  );
}
