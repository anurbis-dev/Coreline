// Media worker (ADR-0013): takes jobs from the pg-boss queue and runs ffmpeg.
// Env: DATABASE_URL, FILES_ROOT, WORKER_CONCURRENCY (default 1; video encoding uses several cores per job),
// STORAGE and the S3_ / GDRIVE_ variables (ADR-0024): processed files move to that storage.
// Outgoing webhooks (ADR-0091): SESSION_SECRET (signing), WEBHOOK_ALLOW_PRIVATE (private targets the operator allows),
// WEBHOOK_SENDERS (hooks sent to in parallel, default 4).

import { createPool } from "../../server/src/db/pool.ts";
import { migrate } from "../../server/src/db/migrate.ts";
import { storagesFromEnv } from "../../server/src/files/storage-config.ts";
import {
  CLEANUP_QUEUE,
  MEDIA_QUEUE,
  MOVE_QUEUE,
  PgBossMediaQueue,
  RETENTION_QUEUE,
  WEBHOOK_PRUNE_QUEUE,
  WEBHOOK_SEND_QUEUE,
  WEBHOOK_SWEEP_QUEUE,
  type MediaJobData,
} from "../../server/src/files/queue.ts";
import { SchemaCache } from "../../server/src/api/schema-cache.ts";
import { PermissionService } from "../../server/src/auth/permissions.ts";
import { WebhookDispatcher } from "../../server/src/webhooks/dispatch.ts";
import { WebhookSender } from "../../server/src/webhooks/deliver.ts";
import { parseAllowList } from "../../server/src/webhooks/net.ts";
import { cleanupFiles } from "../../server/src/files/cleanup.ts";
import { purgeExpired } from "../../server/src/data/trash-purge.ts";
import { MetaService } from "../../server/src/meta/meta.ts";
import { loadSettings } from "../../server/src/settings.ts";
import { finishJobItem, itemCancelled, jobCancelled, sweepDroppedItems } from "../../server/src/files/regenerate.ts";
import { deleteDueOriginals, emptyTrash, moveFile } from "../../server/src/files/files.ts";
import { FinalError, markFailed, processFile, runTool } from "./media.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");
const concurrency = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? 1));
const webhookSenders = Math.max(1, Number(process.env.WEBHOOK_SENDERS ?? 4));

await runTool("ffmpeg", ["-version"]).catch(() => {
  throw new Error("ffmpeg is not installed or not on PATH");
});
const pool = createPool(databaseUrl, concurrency + webhookSenders + 4);
const c = await pool.connect();
try {
  await migrate(c);
} finally {
  c.release();
}
const storages = storagesFromEnv(process.env);
const queue = new PgBossMediaQueue(databaseUrl);
await queue.start();

for (let i = 0; i < concurrency; i++) {
  await queue.boss.work<MediaJobData>(MEDIA_QUEUE, { batchSize: 1, pollingIntervalSeconds: 2, includeMetadata: true }, async ([job]) => {
    if (!job) return;
    // A regenerate job cancelled after this file was queued: its file is back in its old state (ADR-0072 amendment).
    if (job.data.jobId && (await itemCancelled(pool, job.data.jobId, job.data.fileId))) {
      console.log(`file ${job.data.fileId}: regenerate job ${job.data.jobId} was cancelled, skipped`);
      return;
    }
    const started = Date.now();
    try {
      await processFile(pool, storages, job.data.fileId);
      console.log(`file ${job.data.fileId}: done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      if (job.data.jobId) await finishJobItem(pool, job.data.jobId, job.data.fileId, null);
      await leaveStaging(job.data.fileId);
    } catch (e) {
      const message = (e as Error).message;
      console.error(`file ${job.data.fileId}: ${message}`);
      // pg-boss retries; the file shows "failed" now and turns "ready" if a retry succeeds.
      await markFailed(pool, job.data.fileId, message);
      // A failure trying again cannot fix (a 3D file the renderer cannot draw, ADR-0112): no retry. The file itself
      // is fine, so it moves off the staging disk as a processed one does.
      if (e instanceof FinalError) {
        if (job.data.jobId) await finishJobItem(pool, job.data.jobId, job.data.fileId, message);
        await leaveStaging(job.data.fileId);
        return;
      }
      // A regenerate job counts the file as failed only after its last try, or at once when the job was cancelled
      // meanwhile: a cancelled job tries nothing again (ADR-0072 amendment "cancel").
      const cancelled = Boolean(job.data.jobId) && (await jobCancelled(pool, job.data.jobId!));
      if (job.data.jobId && (cancelled || job.retryCount >= job.retryLimit)) await finishJobItem(pool, job.data.jobId, job.data.fileId, message);
      if (cancelled) return;
      throw e;
    }
  });
}

/**
 * Processed on the staging disk (fast, no download); now off to the default storage. A failed move is retried by its
 * own job: the file stays readable where it is meanwhile. Only a file still on the staging disk moves: one an
 * administrator placed elsewhere stays there when it is regenerated (ADR-0072 amendment).
 */
async function leaveStaging(fileId: number): Promise<void> {
  const on = (await pool.query("SELECT storage FROM files WHERE id = $1", [fileId])).rows[0]?.storage;
  if (storages.defaultName !== storages.staging.name && on === storages.staging.name) {
    await moveFile(pool, storages, fileId, storages.defaultName).catch(async (e: unknown) => {
      console.error(`file ${fileId}: move to ${storages.defaultName} failed: ${(e as Error).message}`);
      await queue.enqueueMove(fileId, storages.defaultName);
    });
  }
}
await queue.boss.work<{ fileId: number; to: string }>(MOVE_QUEUE, { batchSize: 1, pollingIntervalSeconds: 2 }, async ([job]) => {
  if (!job) return;
  if (await moveFile(pool, storages, job.data.fileId, job.data.to)) console.log(`file ${job.data.fileId}: moved to ${job.data.to}`);
});
// Files a permanent delete left without references (ADR-0081): one run works the whole list.
const cleanup = async () => {
  const { removed, kept } = await cleanupFiles(pool);
  if (removed || kept) console.log(`file cleanup: removed ${removed} unreferenced files, kept ${kept} still referenced`);
};
await queue.boss.work(CLEANUP_QUEUE, { batchSize: 1, pollingIntervalSeconds: 5 }, async () => cleanup());
// Trash retention (ADR-0081): daily, records in the Trash longer than `trash.retentionDays` are purged as the system.
// A long run must not be started again while it still runs: expiry well past any run, no retry the same day.
await queue.boss.schedule(RETENTION_QUEUE, "23 3 * * *", {}, { expireInSeconds: 6 * 3600, retryLimit: 0, singletonKey: "trash-retention" });
await queue.boss.work(RETENTION_QUEUE, { batchSize: 1, pollingIntervalSeconds: 60 }, async () => {
  const days = (await loadSettings(pool))["trash.retentionDays"];
  if (!days) return;
  const schema = await new MetaService(pool).load();
  const n = await purgeExpired(pool, schema, days, { queue });
  if (n) console.log(`trash retention: deleted ${n} records in the Trash for more than ${days} days`);
});
// Outgoing webhooks (ADR-0091): the dispatcher follows the journal into deliveries; one pg-boss job per hook sends
// them (at most one sender per hook, WEBHOOK_SENDERS hooks at once); a minute sweep restarts senders for retries and
// lost jobs; finished deliveries are pruned daily.
const webhookSchemas = new SchemaCache(pool, new MetaService(pool));
const webhookPerms = new PermissionService(pool);
const sender = new WebhookSender({
  pool,
  schemas: webhookSchemas,
  perms: webhookPerms,
  sessionSecret: process.env.SESSION_SECRET ?? "",
  allow: parseAllowList(process.env.WEBHOOK_ALLOW_PRIVATE),
});
if (!process.env.SESSION_SECRET) console.warn("webhooks: SESSION_SECRET is not set, nothing will be sent");
const wake = async (ids: number[]) => {
  for (const id of ids) await queue.wakeWebhook(id);
};
const dispatcher = new WebhookDispatcher({ pool, schemas: webhookSchemas, perms: webhookPerms, databaseUrl, wake });
for (let i = 0; i < webhookSenders; i++) {
  await queue.boss.work<{ hookId: number }>(WEBHOOK_SEND_QUEUE, { batchSize: 1, pollingIntervalSeconds: 1 }, async ([job]) => {
    if (!job) return;
    const { more } = await sender.runHook(job.data.hookId);
    if (more) await queue.wakeWebhook(job.data.hookId);
  });
}
await queue.boss.schedule(WEBHOOK_SWEEP_QUEUE, "* * * * *", {}, { retryLimit: 0, expireInSeconds: 300, singletonKey: "webhooks-sweep" });
await queue.boss.work(WEBHOOK_SWEEP_QUEUE, { batchSize: 1, pollingIntervalSeconds: 10 }, async () => wake(await sender.dueHooks()));
await queue.boss.schedule(WEBHOOK_PRUNE_QUEUE, "41 4 * * *", {}, { retryLimit: 0, expireInSeconds: 3600, singletonKey: "webhooks-prune" });
await queue.boss.work(WEBHOOK_PRUNE_QUEUE, { batchSize: 1, pollingIntervalSeconds: 60 }, async () => {
  const n = await sender.prune();
  if (n) console.log(`webhooks: pruned ${n} deliveries older than 14 days`);
});
await dispatcher.start();

console.log(`media worker: ${concurrency} at a time, new files go to storage "${storages.defaultName}" (${storages.names().join(", ")} configured)`);

// In "delete" mode, originals of processed media are removed after the configured delay (ADR-0015). Regenerate items
// whose queue job is gone (dropped or expired by pg-boss) are closed as failed, and renditions they replaced are
// removed once their signed links have expired (ADR-0072 amendment).
const sweep = async () => {
  // Each on its own: one failing does not stop the others.
  try {
    const n = await deleteDueOriginals(pool, storages);
    if (n) console.log(`deleted ${n} originals that have web versions`);
  } catch (e) {
    console.error(`original cleanup: ${(e as Error).message}`);
  }
  try {
    const dropped = await sweepDroppedItems(pool);
    if (dropped) console.log(`${dropped} regenerate items had no job left in the queue: marked failed`);
  } catch (e) {
    console.error(`regenerate sweep: ${(e as Error).message}`);
  }
  try {
    await cleanup();
  } catch (e) {
    console.error(`file cleanup: ${(e as Error).message}`);
  }
  try {
    const removed = await emptyTrash(pool, storages);
    if (removed) console.log(`removed ${removed} stored objects (replaced renditions, files no longer referenced)`);
  } catch (e) {
    console.error(`trash: ${(e as Error).message}`);
  }
};
void sweep();
const sweeper = setInterval(sweep, 10 * 60_000);

const shutdown = async () => {
  clearInterval(sweeper);
  await dispatcher.stop();
  await queue.stop();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
