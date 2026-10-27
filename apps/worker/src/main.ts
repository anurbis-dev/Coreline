// Media worker (ADR-0013): takes jobs from the pg-boss queue and runs ffmpeg.
// Env: DATABASE_URL, FILES_ROOT, WORKER_CONCURRENCY (default 1; video encoding uses several cores per job).

import { createPool } from "../../server/src/db/pool.ts";
import { migrate } from "../../server/src/db/migrate.ts";
import { DiskStorage, StorageRegistry } from "../../server/src/files/storage.ts";
import { MEDIA_QUEUE, PgBossMediaQueue } from "../../server/src/files/queue.ts";
import { deleteDueOriginals } from "../../server/src/files/files.ts";
import { markFailed, processFile, runTool } from "./media.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");
const filesRoot = process.env.FILES_ROOT ?? "/data/files";
const concurrency = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? 1));

await runTool("ffmpeg", ["-version"]).catch(() => {
  throw new Error("ffmpeg is not installed or not on PATH");
});
const pool = createPool(databaseUrl, concurrency + 2);
const c = await pool.connect();
try {
  await migrate(c);
} finally {
  c.release();
}
const storages = new StorageRegistry([new DiskStorage(filesRoot)]);
const queue = new PgBossMediaQueue(databaseUrl);
await queue.start();

for (let i = 0; i < concurrency; i++) {
  await queue.boss.work<{ fileId: number }>(MEDIA_QUEUE, { batchSize: 1, pollingIntervalSeconds: 2 }, async ([job]) => {
    if (!job) return;
    const started = Date.now();
    try {
      await processFile(pool, storages, job.data.fileId);
      console.log(`file ${job.data.fileId}: done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    } catch (e) {
      const message = (e as Error).message;
      console.error(`file ${job.data.fileId}: ${message}`);
      // pg-boss retries; the file shows "failed" now and turns "ready" if a retry succeeds.
      await markFailed(pool, job.data.fileId, message);
      throw e;
    }
  });
}
console.log(`media worker: ${concurrency} at a time, files in ${filesRoot}`);

// In "delete" mode, originals of processed media are removed after the configured delay (ADR-0015).
const sweep = async () => {
  try {
    const n = await deleteDueOriginals(pool, storages);
    if (n) console.log(`deleted ${n} originals that have web versions`);
  } catch (e) {
    console.error(`original cleanup: ${(e as Error).message}`);
  }
};
void sweep();
const sweeper = setInterval(sweep, 10 * 60_000);

const shutdown = async () => {
  clearInterval(sweeper);
  await queue.stop();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
