import Fastify, { type FastifyInstance } from "fastify";
import { PROJECT_NAME } from "@cuetrack/shared";

export interface AppDeps {
  /** Resolves when the database answers a trivial query. */
  checkDatabase: () => Promise<void>;
  version: string;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  // Used by the install script, Docker health checks, and monitoring.
  app.get("/health", async (_req, reply) => {
    try {
      await deps.checkDatabase();
      return { status: "ok", name: PROJECT_NAME, version: deps.version, database: "ok" };
    } catch {
      return reply.code(503).send({ status: "error", name: PROJECT_NAME, version: deps.version, database: "unreachable" });
    }
  });

  return app;
}
