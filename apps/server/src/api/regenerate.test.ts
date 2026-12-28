import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.ts";
import { MetaService } from "../meta/meta.ts";
import { AuthService } from "../auth/auth.ts";
import { PermissionService } from "../auth/permissions.ts";
import { DiskStorage, StorageRegistry } from "../files/storage.ts";
import { FileService, renditionVersion, type MediaQueue } from "../files/files.ts";
import { finishJobItem, itemCancelled, projectOfFile, sweepDroppedItems } from "../files/regenerate.ts";
import { MEDIA_QUEUE, PgBossMediaQueue } from "../files/queue.ts";
import { createTestDb, skipWithoutDb, type TestDb } from "../db/testing.ts";

describe("regenerating renditions", { skip: skipWithoutDb }, () => {
  let db: TestDb;
  let app: FastifyInstance;
  let files: FileService;
  const tokens: Record<string, string> = {};
  const sent: Array<{ ids: number[]; job: number }> = [];
  let refuse = false;
  /** Calls left before the queue starts refusing (null: never). */
  let refuseAfter: number | null = null;
  const queue: MediaQueue = {
    enqueue: async () => {},
    enqueueRegenerate: async (ids, job) => {
      if (refuse || refuseAfter === 0) throw new Error("queue down");
      if (refuseAfter !== null) refuseAfter--;
      sent.push({ ids: [...ids], job });
    },
  };
  /** File ids by name. */
  const f: Record<string, number> = {};
  /** Version record ids by code. */
  const v: Record<string, number> = {};

  const call = async (who: string, method: "GET" | "POST" | "PUT", url: string, json?: unknown) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(json !== undefined ? { payload: json as object } : {}) });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const status = async (id: number) => (await db.pool.query("SELECT status, error FROM files WHERE id = $1", [id])).rows[0] as { status: string; error: string | null };
  const setReady = (ids: number[]) => db.pool.query("UPDATE files SET status = 'ready', error = NULL WHERE id = ANY($1::bigint[])", [ids]);

  before(async () => {
    db = await createTestDb();
    const meta = new MetaService(db.pool);
    await meta.ensureBuiltins();
    await meta.createEntityType(null, { key: "version", label: "Version" });
    await meta.createField(null, "version", { key: "code", label: "Code", type: "text" });
    await meta.createField(null, "version", { key: "movie", label: "Movie", type: "file" });
    const auth = new AuthService(db.pool);
    const perms = new PermissionService(db.pool);
    await auth.createUser({ login: "admin", name: "Admin", password: "admin-password", isAdmin: true });
    await auth.createUser({ login: "ann", name: "Ann", password: "ann-password-1" });
    await auth.createUser({ login: "bob", name: "Bob", password: "bob-password-1" });
    await auth.createUser({ login: "cat", name: "Cat", password: "cat-password-1" });
    await perms.saveRole("editor", "Editor", [{ entityType: "*", ops: ["view", "create", "edit"] }]);
    await perms.saveRole("viewer", "Viewer", [{ entityType: "*", ops: ["view"] }]);
    // May edit versions, but not their movie: regenerating it is not hers to do.
    await perms.saveRole("coder", "Coder", [{ entityType: "*", ops: ["view"] }, { entityType: "version", ops: ["view", "edit"], fields: { edit: ["code"] } }]);
    await perms.assignRole("editor", { userId: 2 });
    await perms.assignRole("viewer", { userId: 3 });
    await perms.assignRole("coder", { userId: 4 });
    const storage = new DiskStorage(await mkdtemp(join(tmpdir(), "regen-")));
    files = new FileService(db.pool, new StorageRegistry([storage]), "test-secret-long-enough", queue);
    app = buildApp({ checkDatabase: async () => {}, version: "test", api: { pool: db.pool, meta, auth, perms, secureCookies: false, files } });
    for (const [who, pw] of [["admin", "admin-password"], ["ann", "ann-password-1"], ["bob", "bob-password-1"], ["cat", "cat-password-1"]] as const)
      tokens[who] = (await auth.login(who, pw))!.token;
    await call("admin", "POST", "/api/batch", { ops: [{ op: "create", type: "project", fields: { name: "P" } }, { op: "create", type: "project", fields: { name: "Q" } }] });
    // Processed files as the worker leaves them: a video, an image, a document, a video whose original was deleted.
    const add = async (name: string, kind: string, processed: string, extra = "") => {
      const r = await db.pool.query(
        `INSERT INTO files (storage, key, name, size, mime, sha256, status, kind, processed_at${extra ? ", original_deleted_at" : ""})
         VALUES ('disk', $1, $1, 10, 'video/mp4', 'x', 'ready', $2, $3${extra ? ", now()" : ""}) RETURNING id`,
        [name, kind, processed],
      );
      f[name] = Number(r.rows[0].id);
      await db.pool.query("INSERT INTO renditions (file_id, kind, key, mime, size) VALUES ($1, 'poster', $2, 'image/jpeg', 5)", [f[name], `media/${f[name]}/poster.jpg`]);
    };
    await add("a.mov", "video", "2026-01-10");
    await add("b.exr", "image", "2026-06-01");
    await add("c.pdf", "other", "2026-01-10");
    await add("d.mov", "video", "2026-01-10", "deleted");
    await add("e.mov", "video", "2026-01-10");
    const ops = [
      ["v1", 1, "a.mov"],
      ["v2", 1, "b.exr"],
      ["v3", 1, "c.pdf"],
      ["v4", 1, "d.mov"],
      ["v5", 2, "e.mov"],
    ].map(([code, project, file]) => ({ op: "create", type: "version", fields: { project: { type: "project", id: project }, code, movie: { id: f[file as string] } } }));
    const w = await call("admin", "POST", "/api/batch", { ops });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    for (const r of w.body.records) v[r.fields.code] = r.id;
  });
  after(async () => {
    await app.close();
    await db.drop();
  });

  test("a dry run counts what would be queued and why the rest is left out", async () => {
    const r = await call("ann", "POST", "/api/files/regenerate", { records: { type: "version", ids: Object.values(v) }, dryRun: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { job: null, queued: 3, skipped: { processing: 0, noOriginal: 1, notMedia: 1, notAllowed: 0 }, dryRun: true });
    assert.equal(sent.length, 0);
    assert.equal((await status(f["a.mov"]!)).status, "ready", "a dry run changes nothing");
  });

  test("a record's file is marked processing, journaled and queued as one job", async () => {
    const r = await call("ann", "POST", "/api/files/regenerate", { records: { type: "version", ids: [v.v1, v.v2], field: "movie" } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.queued, 2);
    assert.deepEqual(sent.at(-1), { ids: [f["a.mov"], f["b.exr"]].sort((x, y) => x! - y!), job: r.body.job });
    assert.equal((await status(f["a.mov"]!)).status, "processing");
    const ev = await db.pool.query("SELECT actor_id, op, changes FROM events WHERE entity_type = '_file_job' AND entity_id = $1", [r.body.job]);
    assert.equal(ev.rowCount, 1);
    assert.equal(Number(ev.rows[0].actor_id), 2);
    assert.deepEqual(ev.rows[0].changes.regenerate[1], { records: { type: "version", count: 2, field: "movie" }, total: 2 });
    // Asked again while it runs: nothing is queued twice.
    const again = await call("ann", "POST", "/api/files/regenerate", { files: [f["a.mov"]] });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { job: null, queued: 0, skipped: { processing: 1, noOriginal: 0, notMedia: 0, notAllowed: 0 } });
    // The thumbnail keeps its poster with the processing mark; the scrub sprite is not offered meanwhile.
    const pics = await files.pictures([f["a.mov"]!]);
    assert.equal((pics.get(f["a.mov"]!) as { processing?: boolean }).processing, true);
    assert.ok((pics.get(f["a.mov"]!) as { url?: string }).url);
  });

  test("the worker's reports finish the job; progress and failures are listed", async () => {
    const [job] = (await call("ann", "GET", "/api/files/jobs")).body.jobs;
    assert.equal(job.total, 2);
    assert.equal(job.queued, 2);
    assert.equal(job.finishedAt, null);
    await finishJobItem(db.pool, job.id, f["a.mov"]!, null);
    await finishJobItem(db.pool, job.id, f["b.exr"]!, "ffmpeg failed (1): invalid data");
    const done = (await call("ann", "GET", `/api/files/jobs/${job.id}`)).body;
    assert.equal(done.done, 1);
    assert.equal(done.failed, 1);
    assert.equal(done.queued, 0);
    assert.ok(done.finishedAt);
    assert.deepEqual(done.errors, [{ file: f["b.exr"], error: "ffmpeg failed (1): invalid data" }]);
    // Others' jobs are theirs; an administrator sees every job.
    assert.equal((await call("bob", "GET", `/api/files/jobs/${job.id}`)).status, 404);
    assert.equal((await call("admin", "GET", "/api/files/jobs")).body.jobs[0].id, job.id);
    await setReady([f["a.mov"]!, f["b.exr"]!]);
  });

  test("only someone who may edit the file field of a record holding the file may regenerate it", async () => {
    const byFile = await call("bob", "POST", "/api/files/regenerate", { files: [f["a.mov"]] });
    assert.equal(byFile.status, 403, JSON.stringify(byFile.body));
    assert.equal((await call("cat", "POST", "/api/files/regenerate", { files: [f["a.mov"]] })).status, 403, "editing other fields is not enough");
    const bySelection = await call("bob", "POST", "/api/files/regenerate", { records: { type: "version", ids: [v.v1, v.v5] } });
    assert.equal(bySelection.status, 200);
    assert.deepEqual(bySelection.body, { job: null, queued: 0, skipped: { processing: 0, noOriginal: 0, notMedia: 0, notAllowed: 2 } });
    assert.equal((await call("ann", "POST", "/api/files/regenerate", { files: [999999] })).status, 404);
    // A whole project or a date: administrators only.
    assert.equal((await call("ann", "POST", "/api/files/regenerate", { project: 1, dryRun: true })).status, 403);
    assert.equal((await call("ann", "POST", "/api/files/regenerate", { before: "2026-03-01", dryRun: true })).status, 403);
    assert.equal((await status(f["a.mov"]!)).status, "ready");
  });

  test("a file's own colour space: set by whoever may regenerate it, journaled, then made again (ADR-0106)", async () => {
    const url = `/api/files/${f["b.exr"]}/color-space`;
    assert.equal((await call("bob", "PUT", url, { colorSpace: "acescg" })).status, 403);
    assert.equal((await call("cat", "PUT", url, { colorSpace: "acescg" })).status, 403, "editing other fields is not enough");
    assert.equal((await call("ann", "PUT", url, { colorSpace: "p3" })).status, 400);
    assert.equal((await call("ann", "PUT", "/api/files/999999/color-space", { colorSpace: "acescg" })).status, 404);
    const r = await call("ann", "PUT", url, { colorSpace: "acescg" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    assert.equal(r.body.regenerate.queued, 1);
    assert.deepEqual(sent.at(-1)!.ids, [f["b.exr"]]);
    const ev = await db.pool.query("SELECT actor_id, changes FROM events WHERE entity_type = '_file' AND entity_id = $1", [f["b.exr"]]);
    assert.deepEqual(ev.rows.map((x) => [Number(x.actor_id), x.changes]), [[2, { colorSpace: [null, "acescg"] }]]);
    assert.equal((await db.pool.query("SELECT color_space FROM files WHERE id = $1", [f["b.exr"]])).rows[0].color_space, "acescg");
    // The same value again changes nothing and queues nothing.
    const same = await call("ann", "PUT", url, { colorSpace: "acescg" });
    assert.deepEqual([same.body.changed, same.body.regenerate], [false, null]);
    // The worker finds the project of a file held by a record, for the project's colour settings.
    assert.equal(await projectOfFile(db.pool, await new MetaService(db.pool).load(), f["b.exr"]!), 1);
    assert.equal(await projectOfFile(db.pool, await new MetaService(db.pool).load(), 999999), null);
    await finishJobItem(db.pool, r.body.regenerate.job, f["b.exr"]!, null);
    await setReady([f["b.exr"]!]);
  });

  test("administrators regenerate a project, or every file processed before a date", async () => {
    const project = await call("admin", "POST", "/api/files/regenerate", { project: 1, dryRun: true });
    assert.deepEqual(project.body, { job: null, queued: 2, skipped: { processing: 0, noOriginal: 1, notMedia: 1, notAllowed: 0 }, dryRun: true });
    const old = await call("admin", "POST", "/api/files/regenerate", { before: "2026-03-01", dryRun: true });
    assert.equal(old.body.queued, 2, "a.mov and e.mov, not b.exr processed in June");
    const both = await call("admin", "POST", "/api/files/regenerate", { project: 2, before: "2026-03-01" });
    assert.equal(both.status, 202);
    assert.equal(both.body.queued, 1);
    assert.deepEqual(sent.at(-1)!.ids, [f["e.mov"]]);
    const ev = await db.pool.query("SELECT project_id, changes FROM events WHERE entity_type = '_file_job' AND entity_id = $1", [both.body.job]);
    assert.equal(Number(ev.rows[0].project_id), 2);
    assert.deepEqual(ev.rows[0].changes.regenerate[1], { project: 2, before: "2026-03-01T00:00:00.000Z", total: 1 });
    await finishJobItem(db.pool, both.body.job, f["e.mov"]!, null);
    await setReady([f["e.mov"]!]);
    assert.equal((await call("admin", "POST", "/api/files/regenerate", { project: 99 })).status, 404);
    assert.equal((await call("admin", "POST", "/api/files/regenerate", { before: "soon" })).status, 400);
    assert.equal((await call("admin", "POST", "/api/files/regenerate", { files: [f["a.mov"]], project: 1 })).status, 400, "one form at a time");
  });

  test("a queue that refuses the job leaves the files failed with the reason, not processing", async () => {
    refuse = true;
    try {
      const r = await call("admin", "POST", "/api/files/regenerate", { files: [f["a.mov"]] });
      assert.equal(r.status, 503);
      const s = await status(f["a.mov"]!);
      assert.equal(s.status, "failed");
      assert.match(s.error!, /could not be queued: queue down/);
      const jobs = (await call("admin", "GET", "/api/files/jobs")).body.jobs as Array<{ id: number; failed: number; finishedAt: string | null }>;
      const job = jobs.reduce((a, b) => (b.id > a.id ? b : a));
      assert.equal(job.failed, 1);
      assert.ok(job.finishedAt);
    } finally {
      refuse = false;
    }
    await setReady([f["a.mov"]!]);
  });

  test("a queue failing part way fails only the files it did not take", async () => {
    const r = await db.pool.query(
      `INSERT INTO files (storage, key, name, size, mime, sha256, status, kind, processed_at)
       SELECT 'disk', 'bulk/' || i, 'b' || i, 1, 'video/mp4', 'x', 'ready', 'video', '2026-01-01' FROM generate_series(1, 1500) i RETURNING id`,
    );
    const ids = r.rows.map((x) => Number(x.id)).sort((a, b) => a - b);
    refuseAfter = 1;
    try {
      const res = await call("admin", "POST", "/api/files/regenerate", { files: ids });
      assert.equal(res.status, 202, JSON.stringify(res.body));
      assert.deepEqual({ queued: res.body.queued, failed: res.body.failed }, { queued: 1000, failed: 500 });
      assert.match(res.body.error, /could not be queued: queue down/);
      const job = (await call("admin", "GET", `/api/files/jobs/${res.body.job}`)).body;
      assert.deepEqual([job.total, job.queued, job.failed, job.finishedAt], [1500, 1000, 500, null], "the queued thousand still run");
      const states = (await db.pool.query("SELECT status, count(*)::int AS n FROM files WHERE id = ANY($1::bigint[]) GROUP BY status ORDER BY status", [ids])).rows;
      assert.deepEqual(states, [{ status: "failed", n: 500 }, { status: "processing", n: 1000 }]);
    } finally {
      refuseAfter = null;
    }
    await db.pool.query("UPDATE file_job_items SET state = 'done' WHERE file_id = ANY($1::bigint[]) AND state = 'queued'", [ids]);
    await setReady(ids);
  });

  test("a file still in the queue between retries is not queued twice", async () => {
    const r = await call("ann", "POST", "/api/files/regenerate", { files: [f["a.mov"]] });
    assert.equal(r.status, 202);
    // A failed try: the file shows "failed" while pg-boss retries it.
    await db.pool.query("UPDATE files SET status = 'failed', error = 'try 1 failed' WHERE id = $1", [f["a.mov"]]);
    const again = await call("ann", "POST", "/api/files/regenerate", { files: [f["a.mov"]] });
    assert.deepEqual(again.body, { job: null, queued: 0, skipped: { processing: 1, noOriginal: 0, notMedia: 0, notAllowed: 0 } });
    await finishJobItem(db.pool, r.body.job, f["a.mov"]!, null);
    await setReady([f["a.mov"]!]);
  });

  test("items whose queue job is gone are closed as failed by the worker's sweep", async () => {
    assert.equal(await sweepDroppedItems(db.pool), 0, "no queue tables: nothing to do");
    const r = await call("admin", "POST", "/api/files/regenerate", { files: [f["a.mov"], f["e.mov"]] });
    assert.equal(r.status, 202);
    // pg-boss's table, reduced to what the sweep reads: e.mov's job is still waiting, a.mov's was dropped.
    await db.pool.query("CREATE SCHEMA pgboss; CREATE TABLE pgboss.job (name text, state text, data jsonb)");
    await db.pool.query("INSERT INTO pgboss.job VALUES ('media.process', 'created', $1)", [JSON.stringify({ fileId: f["e.mov"], jobId: r.body.job })]);
    assert.equal(await sweepDroppedItems(db.pool), 0, "a job just made is left alone");
    await db.pool.query("UPDATE file_jobs SET created_at = now() - interval '1 hour' WHERE id = $1", [r.body.job]);
    assert.equal(await sweepDroppedItems(db.pool), 1);
    const a = await status(f["a.mov"]!);
    assert.equal(a.status, "failed");
    assert.match(a.error!, /dropped/);
    assert.equal((await status(f["e.mov"]!)).status, "processing");
    const job = (await call("admin", "GET", `/api/files/jobs/${r.body.job}`)).body;
    assert.deepEqual([job.failed, job.queued, job.finishedAt], [1, 1, null]);
    await db.pool.query("DELETE FROM pgboss.job");
    assert.equal(await sweepDroppedItems(db.pool), 1);
    assert.ok((await call("admin", "GET", `/api/files/jobs/${r.body.job}`)).body.finishedAt, "nothing queued: finished");
    // An encode that ran on after its queue job expired still counts when it ends.
    await finishJobItem(db.pool, r.body.job, f["e.mov"]!, null);
    const end = (await call("admin", "GET", `/api/files/jobs/${r.body.job}`)).body;
    assert.deepEqual([end.done, end.failed], [1, 1]);
    await db.pool.query("DROP SCHEMA pgboss CASCADE");
    await setReady([f["a.mov"]!, f["e.mov"]!]);
  });

  test("cancelling a job: waiting files go back to their old state, the one being processed finishes (ADR-0072 cancel)", async () => {
    // b.exr failed before: it goes back to failed with its reason. a.mov and e.mov were ready.
    await db.pool.query("UPDATE files SET status = 'failed', error = 'old failure' WHERE id = $1", [f["b.exr"]]);
    const r = await call("ann", "POST", "/api/files/regenerate", { files: [f["a.mov"], f["b.exr"], f["e.mov"]] });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const job = r.body.job as number;
    // The real queue: the three are inserted, the worker has taken one (a.mov) and is processing it.
    const real = new PgBossMediaQueue(db.url);
    await real.start();
    try {
      await real.enqueueRegenerate([f["a.mov"]!, f["b.exr"]!, f["e.mov"]!], job);
      await db.pool.query("UPDATE pgboss.job SET state = 'active', started_on = now() WHERE name = $1 AND (data->>'fileId')::bigint = $2", [MEDIA_QUEUE, f["a.mov"]]);
      // e.mov failed its first try and waits for another: it may have part of its renditions made again.
      await db.pool.query("UPDATE pgboss.job SET state = 'retry' WHERE name = $1 AND (data->>'fileId')::bigint = $2", [MEDIA_QUEUE, f["e.mov"]]);
      await db.pool.query("UPDATE files SET status = 'failed', error = 'try 1 failed' WHERE id = $1", [f["e.mov"]]);
      // Only the author or an administrator may cancel; others do not see the job.
      assert.equal((await call("bob", "POST", `/api/files/jobs/${job}/cancel`)).status, 404);
      const c = await call("ann", "POST", `/api/files/jobs/${job}/cancel`);
      assert.equal(c.status, 200, JSON.stringify(c.body));
      assert.deepEqual([c.body.cancelled, c.body.processing, c.body.failed], [1, 1, 1]);
      assert.deepEqual([c.body.job.cancelled, c.body.job.failed, c.body.job.queued, c.body.job.finishedAt], [1, 1, 1, null]);
      assert.ok(c.body.job.cancelledAt);
      assert.deepEqual(await status(f["b.exr"]!), { status: "failed", error: "old failure" });
      assert.deepEqual(await status(f["e.mov"]!), { status: "failed", error: "try 1 failed" }, "a tried file keeps its failure");
      assert.deepEqual(c.body.job.errors, [{ file: f["e.mov"], error: "try 1 failed" }]);
      assert.equal((await status(f["a.mov"]!)).status, "processing");
      const states = await db.pool.query("SELECT (data->>'fileId')::bigint AS file, state::text FROM pgboss.job WHERE name = $1 ORDER BY 1", [MEDIA_QUEUE]);
      assert.deepEqual(states.rows.map((x) => [Number(x.file), x.state]), [[f["a.mov"], "active"], [f["b.exr"], "cancelled"], [f["e.mov"], "cancelled"]].sort((x, y) => (x[0] as number) - (y[0] as number)));
      assert.equal(await itemCancelled(db.pool, job, f["b.exr"]!), true, "the worker skips it if it still gets it");
      assert.equal(await itemCancelled(db.pool, job, f["a.mov"]!), false);
      // Journaled.
      const ev = await db.pool.query("SELECT op, changes FROM events WHERE entity_type = '_file_job' AND entity_id = $1 ORDER BY seq", [job]);
      assert.deepEqual(ev.rows.map((x) => x.op), ["create", "update"]);
      assert.deepEqual(ev.rows[1].changes.cancel, [null, { cancelled: 1, processing: 1, failed: 1 }]);
      // The file being processed ends: the job is finished, "Cancelled (1 done, 1 cancelled)".
      await finishJobItem(db.pool, job, f["a.mov"]!, null);
      const end = (await call("ann", "GET", `/api/files/jobs/${job}`)).body;
      assert.deepEqual([end.done, end.cancelled, end.failed, end.queued, Boolean(end.finishedAt), Boolean(end.cancelledAt)], [1, 1, 1, 0, true, true]);
      assert.equal((await call("admin", "POST", `/api/files/jobs/${job}/cancel`)).status, 409, "nothing left to cancel");
      // A job whose files all wait finishes at once.
      const r2 = await call("admin", "POST", "/api/files/regenerate", { files: [f["e.mov"]] });
      const c2 = await call("admin", "POST", `/api/files/jobs/${r2.body.job}/cancel`);
      assert.deepEqual([c2.body.cancelled, c2.body.processing, Boolean(c2.body.job.finishedAt)], [1, 0, true]);
      assert.deepEqual(await status(f["e.mov"]!), { status: "failed", error: "try 1 failed" }, "back to the state before this job");
    } finally {
      await real.stop();
      await db.pool.query("DROP SCHEMA pgboss CASCADE");
      await setReady([f["a.mov"]!, f["b.exr"]!, f["e.mov"]!]);
    }
  });

  test("media URLs carry the renditions' version, so regenerated previews are fetched again", async () => {
    const urls = async () => (await call("ann", "GET", `/api/records/version/${v.v1}/files/movie`)).body.urls as Record<string, string>;
    const first = await urls();
    assert.match(first.poster!, /&v=[0-9a-z]+$/);
    assert.doesNotMatch(first.original!, /&v=/, "the original never changes");
    await db.pool.query("UPDATE files SET processed_at = processed_at + interval '1 day' WHERE id = $1", [f["a.mov"]]);
    const second = await urls();
    assert.notEqual(second.poster, first.poster);
    // The version is not signed: the URL with it still serves (404 here only because the test has no bytes on disk).
    const path = new URL(second.poster!, "http://x");
    const res = await app.inject({ method: "GET", url: path.pathname + path.search });
    assert.notEqual(res.statusCode, 403);
    assert.equal(renditionVersion(null), "");
  });

  test("3D files and model archives are regenerated too: their poster comes from the 3D renderer (ADR-0112)", async () => {
    const ids: number[] = [];
    for (const [name, mime] of [["chair.glb", "model/gltf-binary"], ["set.ZIP", "application/zip"], ["notes.txt", "text/plain"]] as const) {
      const r = await db.pool.query(`INSERT INTO files (storage, key, name, size, mime, sha256, status, kind, processed_at) VALUES ('disk', $1, $1, 10, $2, 'x', 'ready', 'other', now()) RETURNING id`, [name, mime]);
      ids.push(Number(r.rows[0].id));
    }
    const r = await call("admin", "POST", "/api/files/regenerate", { files: ids, dryRun: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { job: null, queued: 2, skipped: { processing: 0, noOriginal: 0, notMedia: 1, notAllowed: 0 }, dryRun: true });
  });
});
