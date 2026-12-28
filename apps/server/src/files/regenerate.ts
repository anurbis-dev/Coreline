// Regenerating renditions (ADR-0072 amendment): files are made again with the current media settings, in the worker,
// as a job whose progress is kept per file. Permissions: edit on a record that holds the file (its file field, the
// record's view and edit conditions), or administrator; a whole project or everything processed before a date is for
// administrators only.

import type pg from "pg";
import { FILE_TYPES } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { PROJECT_TYPE, type EntityTypeMeta, type LoadedSchema } from "../meta/meta.ts";
import { compileFilter } from "../filter/compile.ts";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { COLOR_SPACES, isColorSpace } from "./color.ts";
import { isModelFile } from "./model3d.ts";
import { FileError, type MediaQueue } from "./files.ts";
import { MEDIA_QUEUE } from "./queue.ts";

/** Files one request may regenerate. */
export const MAX_REGENERATE = 100_000;
/** The reason the sweep gives an item whose queue job is gone. */
export const DROPPED = "the media queue dropped this file's job; regenerate it again";
/** Files sent to the queue per call: a failure fails only the files not sent yet. */
const QUEUE_BATCH = 1000;
/** Jobs up to this many files tell open views at once that their files are being processed. */
export const ANNOUNCE_LIMIT = 5000;
/** Records one request may name (the grid's bulk limit). */
export const MAX_REGENERATE_RECORDS = 5000;

export interface RegenerateInput {
  /** File ids (the CLI). */
  files?: number[];
  /** Records whose file fields are regenerated (the record page, a grid selection); one field when given. */
  records?: { type: string; ids: number[]; field?: string };
  /** Every file held by a record of this project (administrators). */
  project?: number;
  /** Every file processed before this time (administrators); with `project`, both must hold. */
  before?: string;
  /** Counts only: what would be queued, for the confirmation. */
  dryRun?: boolean;
}

export interface RegenerateResult {
  /** The job's id, or null when nothing was queued (or a dry run). */
  job: number | null;
  /** Files queued (or, in a dry run, that would be). */
  queued: number;
  skipped: {
    /** Being processed already: the current run uses the settings it started with. */
    processing: number;
    /** The original was deleted after processing (ADR-0015): nothing to make previews from. */
    noOriginal: number;
    /** Neither video nor image: there are no previews to make. */
    notMedia: number;
    /** Records of the selection the user may not edit (the selection form only). */
    notAllowed: number;
  };
  /** Files the queue refused part way (marked failed with `error`); the others were queued. */
  failed?: number;
  error?: string;
  dryRun?: true;
}

export interface FileJob {
  id: number;
  scope: Record<string, unknown>;
  projectId: number | null;
  createdBy: number | null;
  createdAt: string;
  finishedAt: string | null;
  total: number;
  done: number;
  failed: number;
  queued: number;
  /** Items cancelled before the worker took them (ADR-0072 amendment "cancel"). */
  cancelled: number;
  /** When someone asked to cancel the job; null if never. Items being processed then still finish. */
  cancelledAt: string | null;
  /** The first failures, with the worker's reason. */
  errors: Array<{ file: number; error: string | null }>;
}

interface Who {
  actorId: number;
  admin: boolean;
}

/**
 * Checks the request, picks the files, and (unless a dry run) marks them processing, records the job and its journal
 * event in one transaction, then queues them in the worker.
 */
export async function regenerate(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  queue: MediaQueue | null,
  input: RegenerateInput,
): Promise<RegenerateResult> {
  const who: Who = { actorId: access.user.id, admin: access.admin };
  const forms = [input.files !== undefined, input.records !== undefined, input.project !== undefined || input.before !== undefined].filter(Boolean).length;
  if (forms !== 1) throw new FileError(400, "give files, records, or a project and/or a date");
  let before: Date | null = null;
  if (input.before !== undefined) {
    before = new Date(input.before);
    if (!/^\d{4}-\d{2}-\d{2}/.test(input.before) || Number.isNaN(before.getTime())) throw new FileError(400, `"${input.before}" is not a date (YYYY-MM-DD or an ISO time)`);
  }

  let candidates: number[];
  let notAllowed = 0;
  if (input.files) {
    candidates = [...new Set(input.files)];
    if (!candidates.length) throw new FileError(400, "no files given");
    if (candidates.length > MAX_REGENERATE) throw new FileError(413, `at most ${MAX_REGENERATE} files at once`);
    const known = new Set((await pool.query("SELECT id FROM files WHERE id = ANY($1::bigint[])", [candidates])).rows.map((r) => Number(r.id)));
    const missing = candidates.filter((id) => !known.has(id));
    if (missing.length) throw new FileError(404, `no file ${missing.slice(0, 10).join(", ")}`, { missing });
    if (!who.admin) {
      const allowed = await heldFiles(pool, schema, { files: candidates, access });
      const refused = candidates.filter((id) => !allowed.has(id));
      if (refused.length) throw new FileError(403, `you may not regenerate file ${refused.slice(0, 10).join(", ")}: it needs edit rights on a record that holds it`, { refused });
    }
  } else if (input.records) {
    const { type, ids, field } = input.records;
    const unique = [...new Set(ids)];
    if (!unique.length) throw new FileError(400, "no records given");
    if (unique.length > MAX_REGENERATE_RECORDS) throw new FileError(413, `at most ${MAX_REGENERATE_RECORDS} records at once`);
    const t = access.schema.types.get(type);
    if (!t) throw new FileError(404, `unknown entity type "${type}"`);
    if (field !== undefined && !(t.fields.get(field) && FILE_TYPES.has(t.fields.get(field)!.def.type))) throw new FileError(404, `no file field "${field}" on ${type}`);
    const records = { type, ids: unique, ...(field ? { field } : {}) };
    const held = await heldFiles(pool, schema, { records, access, withRecords: true });
    candidates = [...held.keys()];
    if (!who.admin) {
      // Records that hold a file, but none the user may regenerate.
      const editable = new Set([...held.values()].flat());
      const holding = new Set([...(await heldFiles(pool, schema, { records, withRecords: true })).values()].flat());
      notAllowed = [...holding].filter((id) => !editable.has(id)).length;
    }
  } else {
    if (!who.admin) throw new FileError(403, "only administrators may regenerate a whole project or every file before a date");
    if (input.project !== undefined) {
      const table = schema.types.get(PROJECT_TYPE)?.table;
      const p = table ? await pool.query(`SELECT 1 FROM "${table}" WHERE id = $1 AND deleted_at IS NULL`, [input.project]) : { rowCount: 0 };
      if (!p.rowCount) throw new FileError(404, `no project ${input.project}`);
    }
    candidates = input.project !== undefined ? [...(await heldFiles(pool, schema, { project: input.project })).keys()] : [];
    if (before) {
      const r = await pool.query(
        `SELECT id FROM files WHERE processed_at < $1 ${input.project !== undefined ? "AND id = ANY($2::bigint[])" : ""} ORDER BY id LIMIT ${MAX_REGENERATE + 1}`,
        input.project !== undefined ? [before, candidates] : [before],
      );
      candidates = r.rows.map((x) => Number(x.id));
    }
    if (candidates.length > MAX_REGENERATE) throw new FileError(413, `more than ${MAX_REGENERATE} files match; narrow it with a date or a project`);
  }

  // What can be made again: a video, an image or a 3D file whose original is kept, and that is not being processed right now.
  // A file with an open regenerate item is still in the queue (between retries it shows "failed"): not queued twice.
  const rows = candidates.length
    ? (
        await pool.query(
          `SELECT f.id, f.status, f.kind, f.name, f.original_deleted_at, EXISTS (SELECT 1 FROM file_job_items i WHERE i.file_id = f.id AND i.state = 'queued') AS queued
             FROM files f WHERE f.id = ANY($1::bigint[]) ORDER BY f.id`,
          [candidates],
        )
      ).rows
    : [];
  const skipped = { processing: 0, noOriginal: 0, notMedia: 0, notAllowed };
  const ids: number[] = [];
  for (const r of rows) {
    if (r.status === "processing" || r.queued) skipped.processing++;
    // 3D files are drawn by the worker's 3D renderer (ADR-0112), whatever kind an earlier run recorded.
    else if (r.kind !== "video" && r.kind !== "image" && !isModelFile(r)) skipped.notMedia++;
    else if (r.original_deleted_at) skipped.noOriginal++;
    else ids.push(Number(r.id));
  }
  if (input.dryRun) return { job: null, queued: ids.length, skipped, dryRun: true };
  if (!ids.length) return { job: null, queued: 0, skipped };
  if (!queue?.enqueueRegenerate) throw new FileError(503, "no media worker is configured on this server");

  const scope = input.files
    ? { files: ids.length <= 100 ? ids : ids.length }
    : input.records
      ? { records: { type: input.records.type, count: input.records.ids.length, ...(input.records.field ? { field: input.records.field } : {}) } }
      : { ...(input.project !== undefined ? { project: input.project } : {}), ...(before ? { before: before.toISOString() } : {}) };
  const c = await pool.connect();
  let job: number;
  let marked: number[];
  try {
    await c.query("BEGIN");
    // Only files that are still not processing: another request may have taken some since they were counted.
    // The state each file had is kept with its item, so a cancel can put it back (ADR-0072 amendment "cancel").
    const upd = await c.query(
      `UPDATE files f SET status = 'processing', error = NULL, updated_at = now()
         FROM (SELECT id, status, error FROM files WHERE id = ANY($1::bigint[]) FOR UPDATE) o
        WHERE f.id = o.id AND f.status <> 'processing' AND f.original_deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM file_job_items i WHERE i.file_id = f.id AND i.state = 'queued')
        RETURNING f.id, o.status AS prev_status, o.error AS prev_error`,
      [ids],
    );
    upd.rows.sort((a, b) => Number(a.id) - Number(b.id));
    marked = upd.rows.map((r) => Number(r.id));
    skipped.processing += ids.length - marked.length;
    if (!marked.length) {
      await c.query("ROLLBACK");
      return { job: null, queued: 0, skipped };
    }
    const j = await c.query("INSERT INTO file_jobs (scope, project_id, created_by, total) VALUES ($1, $2, $3, $4) RETURNING id", [
      JSON.stringify(scope),
      input.project ?? null,
      who.actorId,
      marked.length,
    ]);
    job = Number(j.rows[0].id);
    await c.query("INSERT INTO file_job_items (job_id, file_id, prev_status, prev_error) SELECT $1, unnest($2::bigint[]), unnest($3::text[]), unnest($4::text[])", [
      job,
      marked,
      upd.rows.map((r) => r.prev_status),
      upd.rows.map((r) => r.prev_error),
    ]);
    const { last } = await appendEvents(c, who.actorId, [
      { entityType: "_file_job", entityId: job, op: "create", projectId: input.project ?? null, changes: { regenerate: [null, { ...scope, total: marked.length }] } },
    ]);
    await c.query("COMMIT");
    await notifyEvents(c, last).catch(() => {});
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  for (let i = 0; i < marked.length; i += QUEUE_BATCH) {
    // A job cancelled while it is still being queued stops here; its items are cancelled already (cancelJob).
    if (i > 0 && (await pool.query("SELECT cancelled_at FROM file_jobs WHERE id = $1", [job])).rows[0]?.cancelled_at) return { job, queued: i, skipped };
    try {
      await queue.enqueueRegenerate(marked.slice(i, i + QUEUE_BATCH), job);
    } catch (e) {
      // What did not reach the worker says so, instead of staying "processing" for ever; batches already queued run.
      const rest = marked.slice(i);
      const message = `could not be queued: ${(e as Error).message}`.slice(0, 2000);
      await pool.query("UPDATE file_job_items SET state = 'failed', error = $3 WHERE job_id = $1 AND file_id = ANY($2::bigint[]) AND state = 'queued'", [job, rest, message]);
      await pool.query("UPDATE files SET status = 'failed', error = $2, updated_at = now() WHERE id = ANY($1::bigint[]) AND status = 'processing'", [rest, message]);
      await closeIfDone(pool, job);
      if (marked.length <= ANNOUNCE_LIMIT) await announceFiles(pool, marked);
      if (i === 0) throw new FileError(503, `the media queue refused the job: ${(e as Error).message}`, { job });
      // Part of it runs: the answer says so, with the files that could not be queued.
      return { job, queued: i, skipped, failed: rest.length, error: message };
    }
  }
  // Open views show the processing mark at once (ADR-0061). A studio-wide job is not announced file by file: the
  // realtime hub would look up the holders of every file in one pass (0.5 s for 100k files), holding up other
  // deliveries; views show the marks on their next read, and each file's end is announced by the worker as usual.
  if (marked.length <= ANNOUNCE_LIMIT) await announceFiles(pool, marked);
  return { job, queued: marked.length, skipped };
}

/** Tells open views that files changed state (the same channel the worker uses when processing ends). */
export async function announceFiles(pool: pg.Pool, ids: readonly number[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 5000) await pool.query("SELECT pg_notify('files', x::text) FROM unnest($1::bigint[]) AS x", [ids.slice(i, i + 5000)]);
}

/**
 * The worker's report on one regenerate item: done, or failed after the last retry. The job is finished when no item
 * is left queued.
 */
export async function finishJobItem(pool: pg.Pool, jobId: number, fileId: number, error: string | null): Promise<void> {
  // A file the sweep gave up on (its queue job expired while the encode ran on) still counts when it ends.
  await pool.query("UPDATE file_job_items SET state = $3, error = $4 WHERE job_id = $1 AND file_id = $2 AND (state = 'queued' OR (state = 'failed' AND error = $5))", [
    jobId,
    fileId,
    error === null ? "done" : "failed",
    error?.slice(0, 2000) ?? null,
    DROPPED,
  ]);
  await closeIfDone(pool, jobId);
}

/** Marks a job finished when none of its items is queued any more. */
async function closeIfDone(pool: pg.Pool, jobId: number): Promise<void> {
  await pool.query(
    "UPDATE file_jobs SET finished_at = now() WHERE id = $1 AND finished_at IS NULL AND NOT EXISTS (SELECT 1 FROM file_job_items WHERE job_id = $1 AND state = 'queued')",
    [jobId],
  );
}

/**
 * Closes regenerate items whose queue job is gone: pg-boss drops jobs waiting past their keep time and fails jobs that
 * expire on their last try without the worker's error path running. Their files are marked failed (unless another job
 * of the queue still holds them) and their jobs finish. Items younger than ten minutes are left alone: they may be
 * between the job's commit and the queue insert. Returns how many items were closed.
 */
export async function sweepDroppedItems(pool: pg.Pool): Promise<number> {
  if (!(await pool.query("SELECT to_regclass('pgboss.job') AS t")).rows[0].t) return 0;
  const live = `SELECT (data->>'jobId')::bigint AS job_id, (data->>'fileId')::bigint AS file_id FROM pgboss.job
                 WHERE name = 'media.process' AND state::text IN ('created', 'retry', 'active')`;
  const message = DROPPED;
  const closed = await pool.query(
    `WITH live AS (${live})
     UPDATE file_job_items i SET state = 'failed', error = $1
       FROM file_jobs j
      WHERE j.id = i.job_id AND j.finished_at IS NULL AND j.created_at < now() - interval '10 minutes' AND i.state = 'queued'
        AND NOT EXISTS (SELECT 1 FROM live l WHERE l.job_id = i.job_id AND l.file_id = i.file_id)
      RETURNING i.job_id, i.file_id`,
    [message],
  );
  if (!closed.rowCount) return 0;
  const files = [...new Set(closed.rows.map((r) => Number(r.file_id)))];
  const failed = await pool.query(
    `WITH live AS (${live})
     UPDATE files f SET status = 'failed', error = $2, updated_at = now()
      WHERE f.id = ANY($1::bigint[]) AND f.status = 'processing' AND NOT EXISTS (SELECT 1 FROM live l WHERE l.file_id = f.id)
      RETURNING f.id`,
    [files, message],
  );
  for (const job of new Set(closed.rows.map((r) => Number(r.job_id)))) await closeIfDone(pool, job);
  // As in regenerate(): a studio-wide job is not announced file by file.
  if (failed.rows.length <= ANNOUNCE_LIMIT) await announceFiles(pool, failed.rows.map((r) => Number(r.id)));
  return closed.rowCount;
}

/** pg-boss's own table, when the queue has been set up in this database. */
async function hasQueueTable(c: pg.ClientBase | pg.Pool): Promise<boolean> {
  return Boolean((await c.query("SELECT to_regclass('pgboss.job') AS t")).rows[0].t);
}

export interface CancelResult {
  job: FileJob;
  /** Items cancelled now: their files are back in the state they had before the job. */
  cancelled: number;
  /** Items the worker is processing now: they finish, and the job finishes with them. */
  processing: number;
  /** Items that had failed a try and were waiting for another: they end failed, their files keep the reason. */
  failed: number;
}

/**
 * Cancels a regenerate job (ADR-0072 amendment "cancel"): its queue jobs still waiting (or waiting for a retry) are
 * cancelled, their items marked `cancelled`, and their files put back in the state they had before the job, with their
 * renditions untouched (a regenerate replaces them only when a file is processed). Items the worker holds now finish.
 * One transaction with the job's journal event, so the queue, the items and the files agree. The job's author or an
 * administrator may cancel it; others get 404, as for reading it.
 */
export async function cancelJob(pool: pg.Pool, who: Who, jobId: number): Promise<CancelResult> {
  const c = await pool.connect();
  let restored: number[];
  let result: { cancelled: number; processing: number; failed: number };
  try {
    await c.query("BEGIN");
    const j = await c.query("SELECT id, created_by, finished_at, cancelled_at, project_id FROM file_jobs WHERE id = $1 FOR UPDATE", [jobId]);
    const row = j.rows[0];
    if (!row || (!who.admin && Number(row.created_by) !== who.actorId)) throw new FileError(404, `no job ${jobId}`);
    const open = await c.query("SELECT count(*)::int AS n FROM file_job_items WHERE job_id = $1 AND state = 'queued'", [jobId]);
    if (row.finished_at || open.rows[0].n === 0) throw new FileError(409, `job ${jobId} has finished: nothing is left to cancel`);
    // Waiting queue jobs are cancelled here rather than with pg-boss's cancel(), which also cancels active jobs: those
    // are being processed and must finish. The rows the worker could take next are locked by this update, so it skips
    // them until the commit, and then they are cancelled.
    const active = new Set<number>();
    /** Files the worker tried and failed, waiting for another try: their old state is not theirs any more. */
    const tried: number[] = [];
    if (await hasQueueTable(c)) {
      const rows = await c.query(
        `SELECT (data->>'fileId')::bigint AS file_id, state::text AS state FROM pgboss.job
          WHERE name = $1 AND state::text IN ('created', 'retry', 'active') AND (data->>'jobId')::bigint = $2 FOR UPDATE`,
        [MEDIA_QUEUE, jobId],
      );
      for (const r of rows.rows) {
        if (r.state === "active") active.add(Number(r.file_id));
        else if (r.state === "retry") tried.push(Number(r.file_id));
      }
      await c.query(
        `UPDATE pgboss.job SET state = 'cancelled', completed_on = now()
          WHERE name = $1 AND state::text IN ('created', 'retry') AND (data->>'jobId')::bigint = $2`,
        [MEDIA_QUEUE, jobId],
      );
    }
    // A file that failed a try may have had part of its renditions made again: it stays failed with the worker's
    // reason, and its item ends failed, rather than claiming the old previews are back.
    const failedNow = await c.query(
      `UPDATE file_job_items i SET state = 'failed', error = coalesce(f.error, 'cancelled after a failed try')
         FROM files f WHERE f.id = i.file_id AND i.job_id = $1 AND i.state = 'queued' AND i.file_id = ANY($2::bigint[])`,
      [jobId, tried],
    );
    // Items not queued yet (the request is still inserting them) are cancelled too: the worker skips a cancelled item.
    const items = await c.query(
      `UPDATE file_job_items SET state = 'cancelled' WHERE job_id = $1 AND state = 'queued' AND NOT (file_id = ANY($2::bigint[]))
        RETURNING file_id, prev_status, prev_error`,
      [jobId, [...active]],
    );
    const back = await c.query(
      `UPDATE files f SET status = coalesce(x.prev_status, 'ready'), error = x.prev_error, updated_at = now()
         FROM unnest($1::bigint[], $2::text[], $3::text[]) AS x(id, prev_status, prev_error)
        WHERE f.id = x.id AND f.status IN ('processing', 'failed')
        RETURNING f.id`,
      [items.rows.map((r) => r.file_id), items.rows.map((r) => r.prev_status), items.rows.map((r) => r.prev_error)],
    );
    restored = back.rows.map((r) => Number(r.id));
    const processing = (await c.query("SELECT count(*)::int AS n FROM file_job_items WHERE job_id = $1 AND state = 'queued'", [jobId])).rows[0].n as number;
    result = { cancelled: items.rowCount ?? 0, processing, failed: failedNow.rowCount ?? 0 };
    await c.query(
      `UPDATE file_jobs SET cancelled_at = coalesce(cancelled_at, now()), cancelled_by = coalesce(cancelled_by, $2),
              finished_at = CASE WHEN $3::int = 0 THEN now() ELSE finished_at END
        WHERE id = $1`,
      [jobId, who.actorId, processing],
    );
    const { last } = await appendEvents(c, who.actorId, [
      { entityType: "_file_job", entityId: jobId, op: "update", projectId: row.project_id === null ? null : Number(row.project_id), changes: { cancel: [null, result] } },
    ]);
    await c.query("COMMIT");
    await notifyEvents(c, last).catch(() => {});
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  // The last file being processed may have ended while this ran: its report waited on the job's row and could not see
  // the cancelled items yet. Checked again now.
  await closeIfDone(pool, jobId);
  // Open views drop the processing mark (as regenerate() marks them, up to the same limit).
  if (restored.length <= ANNOUNCE_LIMIT) await announceFiles(pool, restored);
  const [job] = await listJobs(pool, who, { id: jobId });
  return { job: job!, ...result };
}

/** Whether a regenerate job was cancelled: a file being processed then is not tried again if it fails. */
export async function jobCancelled(pool: pg.Pool, jobId: number): Promise<boolean> {
  return Boolean((await pool.query("SELECT cancelled_at FROM file_jobs WHERE id = $1", [jobId])).rows[0]?.cancelled_at);
}

/** Whether the worker should process a regenerate item: not once the job was cancelled (ADR-0072 amendment "cancel"). */
export async function itemCancelled(pool: pg.Pool, jobId: number, fileId: number): Promise<boolean> {
  const r = await pool.query("SELECT state FROM file_job_items WHERE job_id = $1 AND file_id = $2", [jobId, fileId]);
  return r.rows[0]?.state === "cancelled";
}

/** Jobs with their progress: an administrator sees everyone's, others their own. Open jobs first, then the latest. */
export async function listJobs(pool: pg.Pool, who: Who, options: { id?: number; limit?: number } = {}): Promise<FileJob[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (!who.admin) where.push(`j.created_by = $${params.push(who.actorId)}`);
  if (options.id !== undefined) where.push(`j.id = $${params.push(options.id)}`);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  const r = await pool.query(
    `SELECT j.*, s.done, s.failed, s.queued, s.cancelled, e.errors
       FROM file_jobs j
       CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE state = 'done') AS done, count(*) FILTER (WHERE state = 'failed') AS failed,
                                  count(*) FILTER (WHERE state = 'queued') AS queued, count(*) FILTER (WHERE state = 'cancelled') AS cancelled
                             FROM file_job_items WHERE job_id = j.id) s
       CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(jsonb_build_object('file', file_id, 'error', error) ORDER BY file_id), '[]') AS errors
                             FROM (SELECT file_id, error FROM file_job_items WHERE job_id = j.id AND state = 'failed' ORDER BY file_id LIMIT 5) x) e
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY (j.finished_at IS NULL) DESC, j.id DESC LIMIT ${limit}`,
    params,
  );
  return r.rows.map((x) => ({
    id: Number(x.id),
    scope: x.scope,
    projectId: x.project_id === null ? null : Number(x.project_id),
    createdBy: x.created_by === null ? null : Number(x.created_by),
    createdAt: new Date(x.created_at).toISOString(),
    // Items removed with their files can leave a job with nothing queued that no worker will close.
    finishedAt: x.finished_at ? new Date(x.finished_at).toISOString() : Number(x.queued) === 0 ? new Date(x.created_at).toISOString() : null,
    total: Number(x.total),
    done: Number(x.done),
    failed: Number(x.failed),
    queued: Number(x.queued),
    cancelled: Number(x.cancelled),
    cancelledAt: x.cancelled_at ? new Date(x.cancelled_at).toISOString() : null,
    errors: (x.errors as Array<{ file: number | string; error: string | null }>).map((e) => ({ file: Number(e.file), error: e.error })),
  }));
}

/** File and image fields of a type that hold a file id (built-in fields never do). */
function fileFields(type: EntityTypeMeta, only?: string) {
  return [...type.fields.values()].filter((f) => !f.builtin && FILE_TYPES.has(f.def.type) && (only === undefined || f.def.key === only));
}

/**
 * Files held by live records (with `withRecords`, each with the records that hold it): limited to some files, some
 * records of one type, or one project. With an Access, only records the user may see and edit, through fields they may see and edit.
 */
export async function heldFiles(
  pool: pg.Pool,
  schema: LoadedSchema,
  by: { files?: number[]; records?: { type: string; ids: number[]; field?: string }; project?: number; access?: Access; withRecords?: boolean },
): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  const access = by.access && !by.access.admin ? by.access : undefined;
  for (const type of schema.types.values()) {
    if (by.records && type.key !== by.records.type) continue;
    if (by.project !== undefined && !type.projectScoped) continue;
    let fields = fileFields(type, by.records?.field);
    const params: unknown[] = [];
    const where = ["t.deleted_at IS NULL"];
    if (access) {
      const seen = access.rows(type.key, "view");
      const edit = access.rows(type.key, "edit");
      const view = access.schema.types.get(type.key);
      if (seen === "deny" || edit === "deny" || !view) continue;
      fields = fields.filter((f) => view.fields.has(f.def.key) && access.canEditField(type.key, f.def.key));
      for (const cond of [seen, edit]) {
        if (!cond) continue;
        const compiled = compileFilter(cond, schema.storage, { alias: "t", entityType: type.key, paramOffset: params.length });
        where.push(compiled.sql);
        params.push(...compiled.params);
      }
    }
    if (!fields.length) continue;
    const refs = fields.map((f) =>
      f.storage.kind === "column" ? `(t."${f.storage.column}"->>'id')` : f.storage.kind === "json" ? `(t.data->$${params.push(f.storage.key)}::text->>'id')` : "NULL",
    );
    if (by.records) where.push(`t.id = ANY($${params.push(by.records.ids)}::bigint[])`);
    if (by.project !== undefined) where.push(`t.project_id = $${params.push(by.project)}`);
    const fileFilter = by.files ? `AND x.fid = ANY($${params.push(by.files.map(String))}::text[])` : "";
    const r = await pool.query(
      `SELECT x.fid${by.withRecords ? ", array_agg(DISTINCT t.id) AS ids" : ""}
         FROM "${type.table}" t CROSS JOIN LATERAL (VALUES ${refs.map((x) => `(${x})`).join(", ")}) AS x(fid)
        WHERE ${where.join(" AND ")} AND x.fid ~ '^[0-9]{1,18}$' ${fileFilter}
        GROUP BY x.fid`,
      params,
    );
    for (const row of r.rows) {
      const id = Number(row.fid);
      out.set(id, by.withRecords ? [...(out.get(id) ?? []), ...(row.ids as Array<string | number>).map(Number)] : []);
    }
  }
  return out;
}

/**
 * Sets a file's own input colour space (ADR-0106), or clears it with null so the settings decide, then makes its
 * renditions again. Who may: whoever may regenerate the file. The change and its journal event (`_file` / `update`)
 * share one transaction; the regenerate that follows is its own (ADR-0072 amendment), and its skips are returned.
 */
export async function setFileColorSpace(
  pool: pg.Pool,
  schema: LoadedSchema,
  access: Access,
  queue: MediaQueue | null,
  fileId: number,
  colorSpace: string | null,
): Promise<{ id: number; colorSpace: string | null; changed: boolean; regenerate: RegenerateResult | null }> {
  if (colorSpace !== null && !isColorSpace(colorSpace)) throw new FileError(400, `colorSpace must be null or one of ${Object.keys(COLOR_SPACES).join(", ")}`);
  // The same check as a regenerate of this file: 404 for an unknown file, 403 without edit rights on a holding record.
  await regenerate(pool, schema, access, null, { files: [fileId], dryRun: true });
  const last = await inTransaction(pool, async (c) => {
    const f = (await c.query("SELECT color_space FROM files WHERE id = $1 FOR UPDATE", [fileId])).rows[0];
    if (!f) throw new FileError(404, `no file ${fileId}`);
    if (f.color_space === colorSpace) return null;
    await c.query("UPDATE files SET color_space = $2, updated_at = now() WHERE id = $1", [fileId, colorSpace]);
    const events = await appendEvents(c, access.user.id, [
      // No project: a file belongs to records, and the upload's project is only an unchecked hint.
      { entityType: "_file", entityId: fileId, op: "update", projectId: null, changes: { colorSpace: [f.color_space, colorSpace] } },
    ]);
    // pg_notify is delivered at commit.
    await notifyEvents(c, events.last);
    return events.last;
  });
  const changed = last !== null;
  // Without a media worker (tests, tools) the change waits for the next processing of the file. A file being
  // processed right now is skipped here; the worker sees the new space when it finishes and makes the previews again.
  const again = changed && queue ? await regenerate(pool, schema, access, queue, { files: [fileId] }) : null;
  return { id: fileId, colorSpace, changed, regenerate: again };
}

/** The project of a live record that holds a file, or null when no project-scoped record holds it (ADR-0106). */
export async function projectOfFile(pool: pg.Pool, schema: LoadedSchema, fileId: number): Promise<number | null> {
  for (const type of schema.types.values()) {
    if (!type.projectScoped) continue;
    const params: unknown[] = [String(fileId)];
    const refs = fileFields(type).flatMap((f) =>
      f.storage.kind === "column" ? [`(t."${f.storage.column}"->>'id')`] : f.storage.kind === "json" ? [`(t.data->$${params.push(f.storage.key)}::text->>'id')`] : [],
    );
    if (!refs.length) continue;
    const r = await pool.query(`SELECT t.project_id FROM "${type.table}" t WHERE t.deleted_at IS NULL AND $1 IN (${refs.join(", ")}) ORDER BY t.id LIMIT 1`, params);
    if (r.rows[0]?.project_id != null) return Number(r.rows[0].project_id);
  }
  return null;
}
