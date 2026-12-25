// Serves the web client (apps/web/src) as it is, with no build step (ADR-0025).

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";

/** The client sources in the repository; the Docker image keeps the same layout. */
export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../web/src", import.meta.url));

/** The shared package's sources; browser code imports its pure modules from /shared/ (ADR-0026). */
export const SHARED_ROOT = fileURLToPath(new URL("../../../packages/shared/src", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".ico": "image/x-icon",
};

/**
 * Same origin only for code; images and media may also come from presigned storage URLs. The 3D viewer's loaders
 * fetch model files, which an object storage serves from its own host: `connect` lists those origins (ADR-0040).
 * Styles allow inline: Sight's vendored annotator injects its stylesheet and sets style attributes in its markup
 * (ADR-0038). Scripts are same-origin files, plus the page's inline import map, allowed by its hash (ADR-0040).
 * The 3D viewer (ADR-0040) compiles WebAssembly (the DRACO decoder, Spark), so `'wasm-unsafe-eval'`, which allows
 * WebAssembly only, not eval; Spark and the DRACO decoder run their workers from blob: URLs.
 * @param hashes the `'sha256-…'` sources of the page's inline import maps
 * @param connect origins the page may fetch from besides its own
 */
export function contentSecurityPolicy(hashes: string[] = [], connect: string[] = [], frames: string[] = []): string {
  return [
    "default-src 'self'",
    ["script-src 'self' 'wasm-unsafe-eval'", ...hashes].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    // blob: and data: are the page's own bytes, never a server: GLTFLoader fetches a GLB's embedded textures from
    // blob: URLs, and a self-contained .gltf's buffers and images from data: URLs (ADR-0040).
    ["connect-src 'self' blob: data:", ...connect].join(" "),
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // Web page widgets (ADR-0103 slice 4) frame only the hosts of the studio's allow-list; nothing frames this page.
    ...(frames.length ? [["frame-src 'self'", ...frames].join(" ")] : []),
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * The CSP hash sources of a page's inline import maps (`<script type="importmap">…</script>`), in order. Line ends
 * are normalized first, as the browser's HTML parser does before it hashes.
 */
export function importMapHashes(html: string): string[] {
  return [...html.matchAll(/<script type="importmap">([\s\S]*?)<\/script>/g)].map(
    (m) => `'sha256-${createHash("sha256").update((m[1] ?? "").replace(/\r\n?/g, "\n"), "utf8").digest("base64")}'`,
  );
}

/** Whether a page path belongs to the client review site (ADR-0098): `/client` and everything under it. */
export const isClientSitePath = (path: string): boolean => path === "/client" || path.startsWith("/client/");

/** A file's weak validator, from its size and modification time. */
const etagOf = (info: { size: number; mtimeMs: number }) => `W/"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;

/**
 * Every GET outside /api and /health: a file under `root` when one exists, otherwise index.html,
 * so client paths like /login load the app. Pages under /client load the client review site's own entry,
 * client.html (ADR-0098), which loads no studio modules. Test files and dotfiles are never served.
 */
export function registerWeb(app: FastifyInstance, root: string, connect: string[] = [], frameSources?: () => Promise<string[]>): void {
  for (const o of connect) if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o)) throw new Error(`not an origin for the CSP: ${o}`);
  const base = resolve(root);

  // A page's CSP, read again only when the page changed (its etag).
  const policies = new Map<string, { etag: string; csp: string }>();
  const policyFor = async (file: string, etag: string, frames: string[]) => {
    const entry = policies.get(file);
    if (entry?.etag === etag) return entry.csp;
    const csp = contentSecurityPolicy(importMapHashes(await readFile(file, "utf8")), connect, frames);
    // Kept only when the page did not change while it was read; otherwise the next request reads it again.
    const now = await stat(file).catch(() => null);
    const base = now ? etagOf(now) : null;
    if (base && (etag === base || etag.startsWith(`${base.slice(0, -1)}-`))) policies.set(file, { etag, csp });
    return csp;
  };

  // The studio app's page (not the client site's) frames the allow-listed hosts; the list is part of its validator, so a
  // change is never hidden behind a 304. A failed read frames nothing more than the page's own origin.
  const appPage = resolve(base, "index.html");
  const framesFor = async (file: string): Promise<string[]> => (frameSources && file === appPage ? await frameSources().catch(() => []) : []);
  const send = async (reply: FastifyReply, file: string, ifNoneMatch: string | undefined) => {
    const info = await stat(file);
    const frames = await framesFor(file);
    const etag = frames.length ? etagOf(info).replace(/"$/, `-${createHash("sha256").update(frames.join(" ")).digest("base64url").slice(0, 10)}"`) : etagOf(info);
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    reply
      .header("content-type", type)
      .header("etag", etag)
      .header("cache-control", "no-cache")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "same-origin");
    if (type.startsWith("text/html")) reply.header("content-security-policy", await policyFor(file, etag, frames));
    const matches = ifNoneMatch?.split(",").some((tag) => tag.trim() === etag || tag.trim() === "*");
    if (matches) return reply.code(304).send();
    return reply.header("content-length", info.size).send(createReadStream(file));
  };

  // The filter language and other pure shared modules, with their types stripped, so the browser runs the same
  // code as the server (AGENTS.md rule 4). Node-only modules and tests are not served.
  const shared = resolve(SHARED_ROOT);
  const stripped = new Map<string, { etag: string; code: string }>();
  app.get("/shared/*", async (req, reply) => {
    const path = (req.url.split("?")[0] ?? "").slice("/shared/".length);
    const file = resolve(shared, path);
    const allowed =
      /^[a-z0-9_/-]+\.ts$/i.test(path) && file.startsWith(shared + sep) && !path.startsWith("node/") && !path.endsWith(".test.ts");
    const info = allowed ? await stat(file).catch(() => null) : null;
    if (!info?.isFile()) return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
    const etag = `W/"ts-${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
    let entry = stripped.get(file);
    if (entry?.etag !== etag) {
      entry = { etag, code: stripTypeScriptTypes(await readFile(file, "utf8"), { mode: "strip" }) };
      stripped.set(file, entry);
    }
    reply
      .header("content-type", "text/javascript; charset=utf-8")
      .header("etag", etag)
      .header("cache-control", "no-cache")
      .header("x-content-type-options", "nosniff");
    if (req.headers["if-none-match"]?.split(",").some((tag) => tag.trim() === etag)) return reply.code(304).send();
    return reply.send(entry.code);
  });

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
    return send(reply, resolve(base, isClientSitePath(path) ? "client.html" : "index.html"), ifNoneMatch);
  });
}
