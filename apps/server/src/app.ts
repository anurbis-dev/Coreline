import Fastify, { type FastifyInstance } from "fastify";
import { PROJECT_NAME } from "@coreline/shared";
import { registerApi, type ApiDeps } from "./api/routes.ts";
import { registerWeb } from "./web.ts";

export interface AppDeps {
  /** Resolves when the database answers a trivial query. */
  checkDatabase: () => Promise<void>;
  version: string;
  /** The data API; omitted in tests that only need /health. */
  api?: ApiDeps;
  /** Behind a reverse proxy (Caddy): take the client address from X-Forwarded-For, for login rate limits. */
  trustProxy?: boolean;
  /** Folder with the web client (ADR-0025); omitted in tests that do not serve it. */
  webRoot?: string;
  /** Origins the web page may fetch from besides its own: object storages' direct links (ADR-0040). */
  webConnectSources?: string[];
  /** Hosts the web page may frame (ADR-0103 slice 4: the allow-list of web page widgets), as CSP sources; read per page load. */
  webFrameSources?: () => Promise<string[]>;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: deps.trustProxy ?? false });

  // Used by the install script, Docker health checks, and monitoring.
  app.get("/health", async (_req, reply) => {
    try {
      await deps.checkDatabase();
      return { status: "ok", name: PROJECT_NAME, version: deps.version, database: "ok" };
    } catch {
      return reply.code(503).send({ status: "error", name: PROJECT_NAME, version: deps.version, database: "unreachable" });
    }
  });

  if (deps.api) registerApi(app, { ...deps.api, version: deps.version });
  if (deps.webRoot) registerWeb(app, deps.webRoot, deps.webConnectSources ?? [], deps.webFrameSources);
  return app;
}
