// Moves an existing field between JSONB and a real column without stopping writes (ADR-0008).
//
// copying:   copy values in id batches; JSONB (promote) or the column (demote) stays the source of truth.
// switching: one short transaction that waits for in-flight writes, re-copies rows the journal says changed
//            since the job started, and flips the field's storage in metadata.
// cleanup:   promote only, after the switch: build indexes concurrently, then drop the stale JSONB key in batches.
// Copy batches move storage, not data, so they write no journal events and do not bump record versions.

import type pg from "pg";
import type { FieldType } from "@coreline/shared";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { columnsFor, indexDdl, MetaError } from "./meta.ts";

export type JobState = "copying" | "switching" | "cleanup" | "done" | "failed";

interface JobRow {
  id: number;
  entity_type: string;
  field_key: string;
  action: "promote" | "demote";
  state: JobState;
  start_seq: number;
  last_id: number;
  max_id: number;
}

interface FieldRow {
  type: FieldType;
  settings: Record<string, unknown>;
  column_name: string | null;
  table_name: string;
  project_scoped: boolean;
}

const NOT_FILTERABLE: ReadonlySet<FieldType> = new Set(["longtext", "file", "image", "date_ranges", "link_terms"]);
export const DEFAULT_BATCH = 20_000;
const JOB_LOCK = 8008;

export class FieldJobs {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  /** Starts moving a field to a column (filterable = true) or back to JSONB. Returns the job id. */
  async request(entityType: string, fieldKey: string, filterable: boolean): Promise<number> {
    return inTransaction(this.pool, async (c) => {
      const f = await c.query(
        `SELECT f.type, f.filterable, f.storage, f.is_unique, t.table_name FROM fields f JOIN entity_types t ON t.key = f.entity_type
         WHERE f.entity_type = $1 AND f.key = $2 AND f.deleted_at IS NULL FOR UPDATE OF f`,
        [entityType, fieldKey],
      );
      const row = f.rows[0];
      if (!row) throw new MetaError(`unknown field "${fieldKey}" on "${entityType}"`);
      if (row.storage === "query") throw new MetaError(`field "${fieldKey}" is a query field: it is computed, not stored (ADR-0070)`);
      if (row.storage === "formula") throw new MetaError(`field "${fieldKey}" is a formula field: it is computed, not stored (ADR-0093)`);
      if (row.filterable === filterable) throw new MetaError(`field "${fieldKey}" is already ${filterable ? "" : "not "}filterable`);
      if (!filterable) {
        // A query field reads the records linking through this field by its index (ADR-0070).
        const users = await c.query(
          "SELECT entity_type, key FROM fields WHERE storage = 'query' AND deleted_at IS NULL AND settings->'query'->>'type' = $1 AND settings->'query'->>'via' = $2",
          [entityType, fieldKey],
        );
        if (users.rowCount) throw new MetaError(`field "${fieldKey}" links query field ${users.rows[0].entity_type}.${users.rows[0].key}, which needs its index; change that field first`);
      }
      // The unique index is built on the field's storage; moving the storage would leave it behind (ADR-0019).
      if (row.is_unique) throw new MetaError(`field "${fieldKey}" is unique; turn that off, change filterable, then turn it on again`);
      if (filterable && NOT_FILTERABLE.has(row.type)) throw new MetaError(`${row.type} fields cannot be filterable`);
      const active = await c.query(`SELECT id FROM field_jobs WHERE entity_type = $1 AND field_key = $2 AND state NOT IN ('done', 'failed')`, [entityType, fieldKey]);
      if (active.rowCount) throw new MetaError(`field "${fieldKey}" already has a running job`);
      const table: string = row.table_name;
      if (filterable) {
        const targets = ((await c.query("SELECT settings FROM fields WHERE entity_type = $1 AND key = $2", [entityType, fieldKey])).rows[0].settings.targets ?? []) as string[];
        for (const [name, sqlType] of columnsFor(row.type, `f_${fieldKey}`, targets.length)) {
          await c.query(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${name}" ${sqlType}`);
        }
      }
      const seq = Number((await c.query("SELECT seq FROM journal_counter")).rows[0].seq);
      const maxId = Number((await c.query(`SELECT coalesce(max(id), 0) AS m FROM "${table}"`)).rows[0].m);
      const job = await c.query(
        `INSERT INTO field_jobs (entity_type, field_key, action, start_seq, max_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [entityType, fieldKey, filterable ? "promote" : "demote", seq, maxId],
      );
      return Number(job.rows[0].id);
    });
  }

  async get(jobId: number): Promise<JobRow & { error: string | null }> {
    const r = await this.pool.query("SELECT * FROM field_jobs WHERE id = $1", [jobId]);
    if (!r.rowCount) throw new MetaError(`unknown job ${jobId}`);
    return r.rows[0];
  }

  /** The newest job of each field of a type, whatever its state: what the admin panel shows next to the fields. */
  async latestFor(entityType: string): Promise<Array<JobRow & { error: string | null }>> {
    const r = await this.pool.query("SELECT DISTINCT ON (field_key) * FROM field_jobs WHERE entity_type = $1 ORDER BY field_key, id DESC", [entityType]);
    return r.rows;
  }

  /**
   * Runs a job to the end. Safe to call again after a crash: it resumes from the recorded state.
   * An advisory lock keeps two servers from running the same job; the loser returns at once.
   */
  async run(jobId: number, batchSize = DEFAULT_BATCH): Promise<void> {
    const lock = await this.pool.connect();
    try {
      const got = await lock.query("SELECT pg_try_advisory_lock($1, $2) AS ok", [JOB_LOCK, jobId]);
      if (!got.rows[0].ok) return;
      try {
        for (;;) {
          const state = await this.step(jobId, batchSize);
          if (state === "done" || state === "failed") return;
        }
      } finally {
        await lock.query("SELECT pg_advisory_unlock($1, $2)", [JOB_LOCK, jobId]);
      }
    } finally {
      lock.release();
    }
  }

  /** Resumes every unfinished job; called at server start. */
  async runPending(): Promise<void> {
    const jobs = await this.pool.query(`SELECT id FROM field_jobs WHERE state NOT IN ('done', 'failed') ORDER BY id`);
    for (const j of jobs.rows) await this.run(Number(j.id));
  }

  /** Does one unit of work (one batch, the switch, or the index build) and returns the new state. */
  async step(jobId: number, batchSize = DEFAULT_BATCH): Promise<JobState> {
    const job = await this.get(jobId);
    if (job.state === "done" || job.state === "failed") return job.state;
    try {
      const field = await this.field(job);
      if (job.state === "copying") return await this.copyBatch(job, field, batchSize);
      if (job.state === "switching") return await this.switchStorage(job, field);
      return await this.cleanup(job, field, batchSize);
    } catch (e) {
      await this.pool.query(`UPDATE field_jobs SET state = 'failed', error = $2, updated_at = now() WHERE id = $1`, [jobId, (e as Error).message]);
      return "failed";
    }
  }

  private async field(job: JobRow): Promise<FieldRow> {
    const r = await this.pool.query(
      `SELECT f.type, f.settings, f.column_name, t.table_name, t.project_scoped FROM fields f JOIN entity_types t ON t.key = f.entity_type
       WHERE f.entity_type = $1 AND f.key = $2`,
      [job.entity_type, job.field_key],
    );
    return r.rows[0];
  }

  private async copyBatch(job: JobRow, f: FieldRow, batchSize: number): Promise<JobState> {
    const to = Math.min(job.last_id + batchSize, job.max_id);
    if (job.last_id < job.max_id) {
      await this.pool.query(`${copySql(job, f)} WHERE id > $1 AND id <= $2`, [job.last_id, to]);
    }
    const next: JobState = to >= job.max_id ? "switching" : "copying";
    await this.pool.query(`UPDATE field_jobs SET last_id = $2, state = $3, updated_at = now() WHERE id = $1`, [job.id, to, next]);
    return next;
  }

  private async switchStorage(job: JobRow, f: FieldRow): Promise<JobState> {
    const promote = job.action === "promote";
    const column = `f_${job.field_key}`;
    await inTransaction(this.pool, async (c) => {
      // Waits for writers holding meta_version FOR SHARE and blocks new ones until commit.
      const v = await c.query("UPDATE meta_version SET version = version + 1 RETURNING version");
      // Rows created or changed since the job started, found through the journal.
      await c.query(
        `${copySql(job, f)} WHERE id IN (SELECT DISTINCT entity_id FROM events WHERE entity_type = $1 AND seq > $2)`,
        [job.entity_type, job.start_seq],
      );
      await c.query(
        `UPDATE fields SET filterable = $3, storage = $4, column_name = $5, updated_at = now() WHERE entity_type = $1 AND key = $2`,
        [job.entity_type, job.field_key, promote, promote ? "column" : "json", promote ? column : null],
      );
      if (!promote) {
        for (const [name] of columnsFor(f.type, f.column_name ?? column, targetCount(f))) await c.query(`ALTER TABLE "${f.table_name}" DROP COLUMN IF EXISTS "${name}"`);
      }
      await c.query(`UPDATE field_jobs SET state = $2, last_id = 0, updated_at = now() WHERE id = $1`, [job.id, promote ? "cleanup" : "done"]);
      const { last } = await appendEvents(c, null, [
        {
          entityType: "_schema",
          entityId: Number(v.rows[0].version),
          op: "schema",
          projectId: null,
          changes: { field_storage: [null, { entityType: job.entity_type, field: job.field_key, filterable: promote }] },
        },
      ]);
      await notifyEvents(c, last);
    });
    return promote ? "cleanup" : "done";
  }

  private async cleanup(job: JobRow, f: FieldRow, batchSize: number): Promise<JobState> {
    if (job.last_id === 0) {
      for (const ddl of indexDdl(f.table_name, f.type, `f_${job.field_key}`, targetCount(f), f.project_scoped)) await this.pool.query(ddl);
    }
    const max = Number((await this.pool.query(`SELECT coalesce(max(id), 0) AS m FROM "${f.table_name}"`)).rows[0].m);
    const to = Math.min(job.last_id + batchSize, max);
    if (job.last_id < max) {
      await this.pool.query(`UPDATE "${f.table_name}" SET data = data - $3::text WHERE id > $1 AND id <= $2 AND data ? $3`, [job.last_id, to, job.field_key]);
    }
    const next: JobState = to >= max ? "done" : "cleanup";
    // last_id 0 means "indexes not built yet", so record at least 1 once they are.
    await this.pool.query(`UPDATE field_jobs SET last_id = $2, state = $3, updated_at = now() WHERE id = $1`, [job.id, Math.max(to, 1), next]);
    return next;
  }
}

const targetCount = (f: FieldRow) => ((f.settings.targets as string[] | undefined) ?? []).length;

/** UPDATE statement (without WHERE) that copies the field in the job's direction. */
function copySql(job: JobRow, f: FieldRow): string {
  const key = job.field_key;
  const table = `"${f.table_name}"`;
  const col = `f_${key}`;
  if (job.action === "promote") {
    const j = `data->'${key}'`;
    const t = `data->>'${key}'`;
    switch (f.type) {
      case "entity":
        return targetCount(f) > 1
          ? `UPDATE ${table} SET "${col}_id" = (${j}->>'id')::bigint, "${col}_type" = ${j}->>'type'`
          : `UPDATE ${table} SET "${col}_id" = (${j}->>'id')::bigint`;
      case "multi_entity":
      case "tags":
      case "multi_enum":
        return `UPDATE ${table} SET "${col}" = CASE WHEN jsonb_typeof(${j}) = 'array' THEN ${j} END`;
      case "number":
      case "percent":
      case "duration":
      case "currency":
      case "timecode":
        return `UPDATE ${table} SET "${col}" = (${t})::numeric`;
      case "checkbox":
        return `UPDATE ${table} SET "${col}" = (${t})::boolean`;
      case "date":
        return `UPDATE ${table} SET "${col}" = (${t})::date`;
      case "datetime":
        return `UPDATE ${table} SET "${col}" = (${t})::timestamptz`;
      default:
        return `UPDATE ${table} SET "${col}" = ${t}`;
    }
  }
  const c = `"${f.column_name}"`;
  let value: string;
  switch (f.type) {
    case "entity": {
      const type = targetCount(f) > 1 ? `"${f.column_name}_type"` : `'${(f.settings.targets as string[])[0]}'`;
      value = `jsonb_build_object('type', ${type}, 'id', "${f.column_name}_id")`;
      const present = `"${f.column_name}_id"`;
      return `UPDATE ${table} SET data = CASE WHEN ${present} IS NULL THEN data - '${key}' ELSE jsonb_set(data, '{${key}}', ${value}) END`;
    }
    case "date":
      value = `to_jsonb(${c}::text)`;
      break;
    case "datetime":
      value = `to_jsonb(to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`;
      break;
    case "multi_entity":
    case "tags":
    case "multi_enum":
      value = c;
      break;
    default:
      value = `to_jsonb(${c})`;
  }
  return `UPDATE ${table} SET data = CASE WHEN ${c} IS NULL THEN data - '${key}' ELSE jsonb_set(data, '{${key}}', ${value}) END`;
}
