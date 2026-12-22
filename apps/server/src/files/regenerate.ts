// Regenerating renditions (ADR-0072 amendment): files are made again with the current media settings, in the worker,
// as a job whose progress is kept per file. Permissions: edit on a record that holds the file (its file field, the
// record's view and edit conditions), or administrator; a whole project or everything processed before a date is for
// administrators only.

import type pg from "pg";
import { FILE_TYPES } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import { PROJECT_TYPE, type EntityTypeMeta, type LoadedSchema } from "../meta/meta.ts";
import { compileFilter } from "../filter/compile.ts";
import { appendEvents, notifyEvents } from "../journal.ts";
import { FileError, type MediaQueue } from "./files.ts";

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

  // What can be made again: a video or an image whose original is kept, and that is not being processed right now.
  // A file with an open regenerate item is still in the queue (between retries it shows "failed"): not queued twice.
  const rows = candidates.length
    ? (
        await pool.query(
          `SELECT f.id, f.status, f.kind, f.original_deleted_at, EXISTS (SELECT 1 FROM file_job_items i WHERE i.file_id = f.id AND i.state = 'queued') AS queued
             FROM files f WHERE f.id = ANY($1::bigint[]) ORDER BY f.id`,
          [candidates],
        )
      ).rows
    : [];
  const skipped = { processing: 0, noOriginal: 0, notMedia: 0, notAllowed };
  const ids: number[] = [];
  for (const r of rows) {
    if (r.status === "processing" || r.queued) skipped.processing++;
    else if (r.kind !== "video" && r.kind !== "image") skipped.notMedia++;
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
    const upd = await c.query(
      `UPDATE files f SET status = 'processing', error = NULL, updated_at = now()
        WHERE f.id = ANY($1::bigint[]) AND f.status <> 'processing' AND f.original_deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM file_job_items i WHERE i.file_id = f.id AND i.state = 'queued')
        RETURNING f.id`,
      [ids],
    );
    marked = upd.rows.map((r) => Number(r.id)).sort((a, b) => a - b);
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
    await c.query("INSERT INTO file_job_items (job_id, file_id) SELECT $1, unnest($2::bigint[])", [job, marked]);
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

/** Jobs with their progress: an administrator sees everyone's, others their own. Open jobs first, then the latest. */
export async function listJobs(pool: pg.Pool, who: Who, options: { id?: number; limit?: number } = {}): Promise<FileJob[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (!who.admin) where.push(`j.created_by = $${params.push(who.actorId)}`);
  if (options.id !== undefined) where.push(`j.id = $${params.push(options.id)}`);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  const r = await pool.query(
    `SELECT j.*, s.done, s.failed, s.queued, e.errors
       FROM file_jobs j
       CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE state = 'done') AS done, count(*) FILTER (WHERE state = 'failed') AS failed,
                                  count(*) FILTER (WHERE state = 'queued') AS queued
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
