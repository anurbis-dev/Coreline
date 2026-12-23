// Media job queue on pg-boss (ADR-0013). The server only sends; apps/worker processes.

import PgBoss from "pg-boss";
import type { MediaQueue } from "./files.ts";

export const MEDIA_QUEUE = "media.process";
/** Moves a file to another storage (ADR-0024). */
export const MOVE_QUEUE = "files.move";
/** Removes files a permanent delete left without references (ADR-0081). */
export const CLEANUP_QUEUE = "files.cleanup";
/** Daily purge of Trash entries older than `trash.retentionDays` (ADR-0081). */
export const RETENTION_QUEUE = "trash.retention";

/** Media jobs: three retries with backoff; one may run six hours. */
const MEDIA_RETRY = { retryLimit: 3, retryDelay: 30, retryBackoff: true, expireInSeconds: 6 * 3600 } as const;

/** A media job: a file to process, and the regenerate job it belongs to, if any. */
export interface MediaJobData {
  fileId: number;
  jobId?: number;
}

export class PgBossMediaQueue implements MediaQueue {
  readonly boss: PgBoss;
  private started: Promise<void> | null = null;

  constructor(databaseUrl: string) {
    this.boss = new PgBoss({ connectionString: databaseUrl });
    this.boss.on("error", (e) => console.error(`job queue: ${e.message}`));
  }

  start(): Promise<void> {
    this.started ??= (async () => {
      await this.boss.start();
      await this.boss.createQueue(MEDIA_QUEUE);
      await this.boss.createQueue(MOVE_QUEUE);
      await this.boss.createQueue(CLEANUP_QUEUE);
      await this.boss.createQueue(RETENTION_QUEUE);
    })();
    return this.started;
  }

  async enqueue(fileId: number, priority = 0): Promise<void> {
    await this.start();
    await this.boss.send(MEDIA_QUEUE, { fileId }, { priority, ...MEDIA_RETRY });
  }

  async enqueueRegenerate(fileIds: readonly number[], jobId: number): Promise<void> {
    await this.start();
    // Below every upload (those get 0..1000), so a studio-wide regenerate never holds up new work; inserted in batches.
    // A large job waits long: kept 90 days instead of pg-boss's 14 (a job dropped anyway is closed by the worker's sweep).
    const keepUntil = new Date(Date.now() + 90 * 86400_000).toISOString();
    for (let i = 0; i < fileIds.length; i += 1000) {
      await this.boss.insert(
        fileIds.slice(i, i + 1000).map((fileId) => ({ name: MEDIA_QUEUE, data: { fileId, jobId }, priority: -1, keepUntil, ...MEDIA_RETRY })),
      );
    }
  }

  async enqueueMove(fileId: number, to: string): Promise<void> {
    await this.start();
    await this.boss.send(MOVE_QUEUE, { fileId, to }, { retryLimit: 5, retryDelay: 60, retryBackoff: true, expireInSeconds: 6 * 3600, singletonKey: `move-${fileId}` });
  }

  /** One cleanup run at a time; it works the whole `file_cleanup` list (ADR-0081). */
  async enqueueCleanup(): Promise<void> {
    await this.start();
    await this.boss.send(CLEANUP_QUEUE, {}, { retryLimit: 5, retryDelay: 60, retryBackoff: true, singletonKey: "files-cleanup" });
  }

  async stop(): Promise<void> {
    if (this.started) await this.boss.stop({ graceful: true, wait: true });
  }
}
