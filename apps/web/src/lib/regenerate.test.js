import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmText, FileStates, isMediaValue, jobProgress, jobTitle, regenerableFields, startedText } from "./regenerate.js";

// Without loaded translations t() gives the key: the tests check which message is chosen.

/** @param {Partial<import("./regenerate.js").FileJob>} o @returns {import("./regenerate.js").FileJob} */
const job = (o) => ({ id: 1, scope: {}, projectId: null, createdBy: 1, createdAt: "2026-12-22T10:00:00.000Z", finishedAt: null, total: 4, done: 0, failed: 0, queued: 4, errors: [], ...o });

test("only videos and images have previews to make again", () => {
  assert.equal(isMediaValue({ id: 3, name: "a.mov", size: 1, mime: "video/quicktime" }), true);
  assert.equal(isMediaValue({ id: 3, name: "a.exr", size: 1, mime: "image/x-exr" }), true);
  assert.equal(isMediaValue({ id: 3, name: "a.pdf", size: 1, mime: "application/pdf" }), false);
  assert.equal(isMediaValue({ id: "3", mime: "video/mp4" }), false);
  assert.equal(isMediaValue(null), false);
});

test("the bulk action is offered for file and image fields the reader may edit and the project uses", () => {
  const type = /** @type {any} */ ({
    key: "version",
    fields: [
      { key: "code", type: "text" },
      { key: "movie", type: "file" },
      { key: "thumb", type: "image", editable: false },
      { key: "old", type: "file", enabled: false },
      { key: "latest", type: "file", computed: true },
    ],
  });
  assert.deepEqual(regenerableFields(type).map((f) => f.key), ["movie"]);
});

test("the confirmation says how many files, and why the others are left out", () => {
  const r = { job: null, queued: 3, skipped: { processing: 1, noOriginal: 0, notMedia: 2, notAllowed: 4 }, dryRun: /** @type {true} */ (true) };
  assert.deepEqual(confirmText(r), ["regenerate.willQueue", "regenerate.skippedProcessing", "regenerate.skippedNotMedia", "regenerate.skippedNotAllowed"]);
  assert.deepEqual(confirmText({ job: null, queued: 0, skipped: { processing: 0, noOriginal: 2, notMedia: 0, notAllowed: 0 } }), ["regenerate.nothing", "regenerate.skippedNoOriginal"]);
  assert.equal(startedText({ job: 5, queued: 3, skipped: r.skipped }), "regenerate.started");
  assert.equal(startedText({ job: 5, queued: 1000, skipped: r.skipped, failed: 500, error: "could not be queued" }), "regenerate.startedPartly");
});

test("a job's progress counts failed files as finished and says when it ended", () => {
  const running = jobProgress(job({ done: 1, failed: 1, queued: 2 }));
  assert.equal(running.fraction, 0.5);
  assert.equal(running.finished, false);
  assert.equal(running.text, "regenerate.progress · regenerate.failedCount");
  const done = jobProgress(job({ done: 4, queued: 0, finishedAt: "2026-12-22T10:05:00.000Z" }));
  assert.equal(done.fraction, 1);
  assert.equal(done.text, "regenerate.progress · regenerate.finished");
  assert.equal(jobProgress(job({ total: 0, queued: 0, finishedAt: "x" })).fraction, 1);
});

test("a job is named by what was asked", () => {
  assert.equal(jobTitle(job({ scope: { project: 2, before: "2026-03-01T00:00:00.000Z" } })), "regenerate.scopeProject, regenerate.scopeBefore");
  assert.equal(jobTitle(job({ scope: { records: { type: "version", count: 3 } } })), "regenerate.scopeRecords");
  assert.equal(jobTitle(job({ scope: {} })), "regenerate.title");
});

test("a file's state is read once, followed while it is processed, and shown as it ends", async () => {
  /** @type {Array<{ id: number, status: string, error: string | null }>} */
  const answers = [
    { id: 7, status: "processing", error: null },
    { id: 7, status: "processing", error: null },
    { id: 7, status: "failed", error: "ffmpeg failed (1): invalid data" },
  ];
  let reads = 0;
  let changes = 0;
  const states = new FileStates({
    load: async () => answers[Math.min(reads++, answers.length - 1)],
    onChange: () => changes++,
    pollMs: 5,
  });
  assert.equal(states.get("version", 1, "movie", 7).status, "loading");
  assert.equal(states.get("version", 1, "movie", 7).status, "loading", "asked again before the answer: no second read");
  await new Promise((r) => setTimeout(r, 60));
  const end = states.get("version", 1, "movie", 7);
  assert.equal(end.status, "failed");
  assert.equal(end.error, "ffmpeg failed (1): invalid data");
  assert.equal(end.done, undefined);
  assert.equal(reads, 3, "read while processing, then stopped");
  assert.equal(changes, 2, "loading → processing, processing → failed");
  // A regenerate started from the page shows at once and is followed again.
  answers.push({ id: 7, status: "ready", error: null });
  states.mark("version", 1, "movie", 7);
  assert.equal(states.get("version", 1, "movie", 7).status, "processing");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(states.get("version", 1, "movie", 7).status, "ready");
  assert.equal(states.get("version", 1, "movie", 7).done, true, "the page says the previews were made");
  states.stop();
});

test("a field that holds another file by now, or a failed read, shows nothing and asks nothing more", async () => {
  let reads = 0;
  const states = new FileStates({
    load: async (_type, id) => {
      reads++;
      if (id === 2) throw new Error("network");
      return { id: 99, status: "processing", error: null };
    },
    onChange: () => {},
    pollMs: 5,
  });
  states.get("version", 1, "movie", 7);
  states.get("version", 2, "movie", 8);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(states.get("version", 1, "movie", 7).status, "loading", "the answer was about file 99");
  assert.equal(states.get("version", 2, "movie", 8).status, "unknown");
  assert.equal(reads, 2);
  states.stop();
});
