// Client site branding (ADR-0101). Administrators change it; anyone, signed in or not, reads the public part, because
// the client site's sign-in and invite pages show it.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { BrandingService, MAX_LOGO_BYTES, publicBranding, type BrandingSetting, type BrandingStorage } from "../clients/branding.ts";
import { MAX_BRAND_NAME } from "@coreline/shared";

interface BrandingRouteDeps {
  pool: pg.Pool;
  requireAdmin(req: FastifyRequest): number;
  /** Where logos are stored; without it a logo cannot be set. */
  files?: BrandingStorage;
}

/** What an administrator reads: the public body plus the logo's stored type and size (never its storage key). */
const adminBody = (s: BrandingSetting) => ({
  branding: publicBranding(s),
  logo: s.logo ? { mime: s.logo.mime, size: s.logo.size, sha256: s.logo.sha256 } : null,
});

export function registerBrandingRoutes(api: FastifyInstance, deps: BrandingRouteDeps): void {
  const branding = new BrandingService(deps.pool, deps.files ?? null);

  // --- Public: the client site, also before sign-in ----------------------------------------------

  api.get("/client/branding", async (_req, reply) => {
    reply.header("cache-control", "no-cache");
    return publicBranding(await branding.get());
  });

  api.get("/client/branding/logo/:file", { schema: { params: { type: "object", properties: { file: { type: "string", maxLength: 64 } } } } }, async (req, reply) => {
    const found = await branding.logo((req.params as { file: string }).file);
    if (!found) return reply.code(404).send({ error: { code: "not_found", message: "no such logo" } });
    // The stored type, never the uploader's; an SVG cannot run anything or load anything even when opened directly.
    return reply
      .header("content-type", found.logo.mime)
      .header("content-length", String(found.logo.size))
      .header("cache-control", "public, max-age=31536000, immutable")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header("cross-origin-resource-policy", "same-origin")
      .header("content-disposition", "inline")
      .send(found.data);
  });

  // --- Administrators -------------------------------------------------------------------------

  api.get("/admin/branding", async (req) => {
    deps.requireAdmin(req);
    return adminBody(await branding.get());
  });

  const text = (max: number) => ({ anyOf: [{ type: "string", maxLength: max }, { type: "null" }] });
  api.put(
    "/admin/branding",
    { schema: { body: { type: "object", additionalProperties: false, properties: { name: text(MAX_BRAND_NAME * 4), color: text(20) } } } },
    async (req) => {
      const actor = deps.requireAdmin(req);
      return adminBody(await branding.set(actor, req.body as { name?: string | null; color?: string | null }));
    },
  );

  api.delete(
    "/admin/branding",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: { name: { type: "boolean" }, color: { type: "boolean" }, logo: { type: "boolean" } } } } },
    async (req) => {
      const actor = deps.requireAdmin(req);
      const q = req.query as { name?: boolean; color?: boolean; logo?: boolean };
      const some = q.name || q.color || q.logo;
      return adminBody(await branding.clear(actor, some ? { name: !!q.name, color: !!q.color, logo: !!q.logo } : undefined));
    },
  );

  api.delete("/admin/branding/logo", async (req) => {
    const actor = deps.requireAdmin(req);
    return adminBody(await branding.clear(actor, { logo: true }));
  });

  // The logo arrives as its own bytes, whatever the content type says (the type is read from the bytes), and is never
  // buffered past the limit: a larger body answers 413 before the handler runs.
  api.register(async (upload) => {
    // Who may upload is settled before the body is read, so nobody else can make the server take a megabyte.
    upload.addHook("onRequest", async (req) => {
      deps.requireAdmin(req);
    });
    upload.removeAllContentTypeParsers();
    upload.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_LOGO_BYTES }, (_req, body, done) => done(null, body));
    upload.put("/admin/branding/logo", async (req) => {
      const actor = deps.requireAdmin(req);
      const body = req.body;
      return adminBody(await branding.setLogo(actor, Buffer.isBuffer(body) ? body : Buffer.alloc(0)));
    });
  });
}
