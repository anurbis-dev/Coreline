// Media job queue on pg-boss (ADR-0013). The server only sends; apps/worker processes.

import PgBoss from "pg-boss";
import type { MediaQueue } from "./files.ts";

export const MEDIA_QUEUE = "media.process";
/** Moves a file to another storage (ADR-0024). */
export const MOVE_QUEUE = "files.move";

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
    })();
    return this.started;
  }

  async enqueue(fileId: number, priority = 0): Promise<void> {
    await this.start();
    await this.boss.send(MEDIA_QUEUE, { fileId }, { priority, retryLimit: 3, retryDelay: 30, retryBackoff: true, expireInSeconds: 6 * 3600 });
  }

  async enqueueMove(fileId: number, to: string): Promise<void> {
    await this.start();
    await this.boss.send(MOVE_QUEUE, { fileId, to }, { retryLimit: 5, retryDelay: 60, retryBackoff: true, expireInSeconds: 6 * 3600, singletonKey: `move-${fileId}` });
  }

  async stop(): Promise<void> {
    if (this.started) await this.boss.stop({ graceful: true, wait: true });
  }
}
