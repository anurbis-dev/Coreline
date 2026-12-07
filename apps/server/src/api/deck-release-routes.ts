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
/** Presigned links to an object storage live this long; a download that starts in time finishes. */
const LINK_SECONDS = 3600;

export function registerDeckReleaseRoutes(api: FastifyInstance, ctx: Context): void {
  // Public: a Deck learns before signing in whether it is too old for this server, and where its feed is.
  api.get("/deck/compat", async (_req, reply) => {
    reply.header("cache-control", "no-cache");
    return ctx.releases.compat();
  });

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
          },
        },
      },
    },
    async (req, reply) => {
      const actor = ctx.requireAdmin(req);
      const b = req.body as { version?: string; notes?: string; files: number[]; channel?: string };
      return reply.code(201).send(await ctx.releases.create(actor, b));
    },
  );

  // Publishing a release to a channel, or rolling the channel back to an older one.
  api.put(
    "/admin/deck/channels/:channel",
    {
      schema: {
        params: { type: "object", properties: { channel: CHANNEL } },
        body: { type: "object", required: ["version"], additionalProperties: false, properties: { version: VERSION } },
      },
    },
    async (req) => {
      const actor = ctx.requireAdmin(req);
      return ctx.releases.publish(actor, (req.params as { channel: string }).channel, (req.body as { version: string }).version);
    },
  );
}
