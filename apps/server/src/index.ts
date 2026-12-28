import { envVar } from "@coreline/shared/node";
import { embedSource } from "@coreline/shared";
import { loadSettings } from "./settings.ts";
import { pruneRuns } from "./automation/service.ts";
import { buildApp } from "./app.ts";
import { parseAllowList } from "./webhooks/net.ts";
import { createPool } from "./db/pool.ts";
import { migrate } from "./db/migrate.ts";
import { MetaService } from "./meta/meta.ts";
import { FieldJobs } from "./meta/field-jobs.ts";
import { AuthService } from "./auth/auth.ts";
import { PermissionService } from "./auth/permissions.ts";
import { RealtimeHub } from "./realtime/hub.ts";
import { ClientNotifier, pruneNotices } from "./clients/notifications.ts";
import { RollupFollower } from "./tasks/rollups.ts";
import { CostFollower } from "./money/costs.ts";
import { DeckRouter } from "./realtime/decks.ts";
import { SchemaCache } from "./api/schema-cache.ts";
import { Notifier } from "./notifications/notifier.ts";
import { storagesFromEnv } from "./files/storage-config.ts";
import { FileService } from "./files/files.ts";
import { PgBossMediaQueue } from "./files/queue.ts";
import { DEFAULT_WEB_ROOT } from "./web.ts";
import { ensureStarterSetup } from "./setup/starter.ts";
import { serverVersion } from "./version.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");
const port = Number(process.env.PORT ?? 3000);

const pool = createPool(databaseUrl);

// System migrations and built-in metadata before accepting traffic (ADR-0007).
const migrator = await pool.connect();
try {
  const applied = await migrate(migrator);
  if (applied.length > 0) console.log(`applied migrations: ${applied.join(", ")}`);
} finally {
  migrator.release();
}
const meta = new MetaService(pool);
await meta.ensureBuiltins();
const perms = new PermissionService(pool);
// A fresh server gets the starter schema, roles and departments (ADR-0044).
await ensureStarterSetup(pool, meta, perms);
// Resume field storage jobs interrupted by a restart; runs in the background.
new FieldJobs(pool).runPending().catch((e: unknown) => console.error("field job failed to resume", e));

// Behind HTTPS (a reverse proxy with TLS), set COOKIE_SECURE=true so the session cookie is never sent over plain HTTP.
const secureCookies = process.env.COOKIE_SECURE === "true";
const auth = new AuthService(pool);
// Files (ADR-0013, ADR-0024): uploads are staged on the server disk, processed in apps/worker through the job queue,
// then moved to the storage named by STORAGE (disk, s3, gdrive).
const storages = storagesFromEnv(process.env);
const sessionSecret = process.env.SESSION_SECRET ?? "";
const mediaQueue = new PgBossMediaQueue(databaseUrl);
await mediaQueue.start();
const files = new FileService(pool, storages, sessionSecret, mediaQueue);
setInterval(() => void files.purgeExpiredUploads().catch(() => {}), 3600_000).unref();
// Automation run log rows older than 30 days go (ADR-0087).
setInterval(() => void pruneRuns(pool).catch(() => {}), 3600_000).unref();
const schemas = new SchemaCache(pool, meta);
// Coreline Decks connect over the realtime socket; the web sends them commands over HTTP (ADR-0050).
const decks = new DeckRouter();
const hub = new RealtimeHub({ pool, databaseUrl, schemas, auth, perms, files, decks });
// Notifications (ADR-0023): follows the journal; safe to run in every server process.
const notifier = new Notifier({ pool, databaseUrl, schemas, perms });
// Status rollups with `auto` (ADR-0058): follows the journal; safe to run in every server process.
const rollups = new RollupFollower({ pool, databaseUrl, schemas });
// Stored time log costs (ADR-0088): follows the journal; safe to run in every server process.
const costs = new CostFollower({ pool, databaseUrl, schemas });
// Client notifications (ADR-0100): follows the journal from its own cursor; safe to run in every server process.
const clientNotices = new ClientNotifier({ pool, databaseUrl, schemas });
setInterval(() => void pruneNotices(pool).catch(() => {}), 3600_000).unref();

// Local sign-in without a password (ADR-0029), for a developer's own machine only: never behind HTTPS or a proxy.
let localSignIn = process.env.LOCAL_SIGN_IN?.trim() || undefined;
if (localSignIn && (secureCookies || process.env.TRUST_PROXY === "true")) {
  console.warn("LOCAL_SIGN_IN is ignored: COOKIE_SECURE or TRUST_PROXY marks this server as deployed");
  localSignIn = undefined;
}
if (localSignIn) console.log(`local sign-in as "${localSignIn}" is on for requests from this machine`);

const app = buildApp({
  checkDatabase: async () => {
    await pool.query("SELECT 1");
  },
  version: serverVersion(envVar(process.env, "VERSION")),
  api: { pool, meta, auth, perms, secureCookies, files, decks, cleanupQueue: mediaQueue, sessionSecret, ...(process.env.PUBLIC_URL ? { publicUrl: process.env.PUBLIC_URL } : {}), webhookAllow: parseAllowList(process.env.WEBHOOK_ALLOW_PRIVATE), webhookWake: (id) => mediaQueue.wakeWebhook(id), ...(localSignIn ? { localSignIn } : {}) },
  trustProxy: process.env.TRUST_PROXY === "true",
  webRoot: process.env.WEB_ROOT ?? DEFAULT_WEB_ROOT,
  webConnectSources: storages.directOrigins(),
  webFrameSources: async () => (await loadSettings(pool))["ui.embedHosts"].map(embedSource),
});

const shutdown = async () => {
  await notifier.stop();
  await rollups.stop();
  await costs.stop();
  await clientNotices.stop();
  await hub.stop();
  await app.close();
  await mediaQueue.stop();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ host: "0.0.0.0", port });
await hub.start(app.server);
await notifier.start();
await rollups.start();
await costs.start();
await clientNotices.start();
console.log(`server listening on port ${port}`);
