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
/** Sends a webhook's due deliveries (ADR-0091): one job per hook, at most one waiting per hook. */
export const WEBHOOK_SEND_QUEUE = "webhooks.send";
/** Every minute: starts senders of hooks with due deliveries (retries, lost jobs) and expires old pending ones. */
export const WEBHOOK_SWEEP_QUEUE = "webhooks.sweep";
/** Daily: removes finished deliveries older than 14 days. */
export const WEBHOOK_PRUNE_QUEUE = "webhooks.prune";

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
      // "short": one waiting job per hook (singleton key). Not "stately": its fetch stalls the whole queue while the
      // oldest waiting job's hook still has one running. Two runs of one hook are harmless: deliveries are claimed under
      // a lease with head of line per record, so none is sent twice or out of order.
      await this.boss.createQueue(WEBHOOK_SEND_QUEUE, { name: WEBHOOK_SEND_QUEUE, policy: "short" });
      await this.boss.createQueue(WEBHOOK_SWEEP_QUEUE);
      await this.boss.createQueue(WEBHOOK_PRUNE_QUEUE);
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

  /** Starts a webhook's sender (ADR-0091); a sender already waiting for the hook makes this a no-op. */
  async wakeWebhook(hookId: number): Promise<void> {
    await this.start();
    await this.boss.send(WEBHOOK_SEND_QUEUE, { hookId }, { singletonKey: String(hookId), retryLimit: 0, expireInSeconds: 15 * 60 });
  }

  async stop(): Promise<void> {
    if (this.started) await this.boss.stop({ graceful: true, wait: true });
  }
}
