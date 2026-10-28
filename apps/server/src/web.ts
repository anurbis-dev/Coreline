// Serves the web client (apps/web/src) as it is, with no build step (ADR-0025).

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";

/** The client sources in the repository; the Docker image keeps the same layout. */
export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../web/src", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

// Same origin only for code and connections; images and media may also come from presigned storage URLs.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Every GET outside /api and /health: a file under `root` when one exists, otherwise index.html,
 * so client paths like /login load the app. Test files and dotfiles are never served.
 */
export function registerWeb(app: FastifyInstance, root: string): void {
  const base = resolve(root);

  const send = async (reply: FastifyReply, file: string, ifNoneMatch: string | undefined) => {
    const info = await stat(file);
    const etag = `W/"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    reply
      .header("content-type", type)
      .header("etag", etag)
      .header("cache-control", "no-cache")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "same-origin");
    if (type.startsWith("text/html")) reply.header("content-security-policy", CSP);
    const matches = ifNoneMatch?.split(",").some((tag) => tag.trim() === etag || tag.trim() === "*");
    if (matches) return reply.code(304).send();
    return reply.header("content-length", info.size).send(createReadStream(file));
  };

  app.get("/*", async (req, reply) => {
    let path: string;
    try {
      path = decodeURIComponent(req.url.split("?")[0] ?? "/");
    } catch {
      return reply.code(400).type("text/plain; charset=utf-8").send("Bad path");
    }
    if (path === "/api" || path.startsWith("/api/")) {
      return reply.code(404).send({ error: { code: "not_found", message: `no route ${req.method} ${path}` } });
    }
    const ifNoneMatch = req.headers["if-none-match"];
    const file = resolve(base, `.${path}`);
    const inside = file === base || file.startsWith(base + sep);
    const hidden = path.split(/[\\/]/).some((part) => part.startsWith(".")) || path.endsWith(".test.js");
    if (hidden) return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
    if (inside && Object.hasOwn(TYPES, extname(file))) {
      const found = await stat(file).then((s) => s.isFile(), () => false);
      if (found) return send(reply, file, ifNoneMatch);
    }
    // A missing asset is a 404; anything that looks like a page is the client's to route.
    if (extname(path) !== "") return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
    return send(reply, resolve(base, "index.html"), ifNoneMatch);
  });
}
