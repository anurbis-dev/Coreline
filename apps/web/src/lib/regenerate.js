// Regenerating previews (ADR-0072 amendment): what can be regenerated, the confirmation's text, a job's progress, and
// the processing state of the files shown on a record page.

import { t } from "../i18n/index.js";
import { api } from "./api.js";

/**
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {{ processing: number, noOriginal: number, notMedia: number, notAllowed: number }} Skipped
 * @typedef {{ job: number | null, queued: number, skipped: Skipped, failed?: number, error?: string, dryRun?: true }} RegenerateResult
 * `failed`: files the queue refused part way, marked failed with `error`; the others were queued.
 * @typedef {{ files?: number[], records?: { type: string, ids: number[], field?: string }, project?: number, before?: string }} RegenerateScope
 * @typedef {{ id: number, scope: Record<string, unknown>, projectId: number | null, createdBy: number | null, createdAt: string,
 *   finishedAt: string | null, total: number, done: number, failed: number, queued: number,
 *   errors: { file: number, error: string | null }[] }} FileJob
 * @typedef {{ status: "loading" | "processing" | "ready" | "failed" | "unknown", error: string | null, done?: true }} FileState
 * `done`: seen processing on this page, now ready: the page says the previews were made.
 */

/** The grid's bulk limit, which the server keeps too. */
export const MAX_REGENERATE_RECORDS = 5000;

/**
 * Whether a file field's value is media the worker makes previews of (a video or an image).
 * @param {unknown} value
 */
export function isMediaValue(value) {
  if (!value || typeof value !== "object") return false;
  const v = /** @type {{ id?: unknown, mime?: unknown }} */ (value);
  return Number.isInteger(v.id) && typeof v.mime === "string" && (v.mime.startsWith("video/") || v.mime.startsWith("image/"));
}

/**
 * File and image fields whose previews the reader may regenerate: used here and editable by them. The server checks
 * again per record.
 * @param {EntityType} type
 * @returns {Field[]}
 */
export function regenerableFields(type) {
  return type.fields.filter(canRegenerate);
}

/**
 * Whether the reader may regenerate the previews of a file field: a file or image field used here that they may edit.
 * @param {Field} f
 */
export function canRegenerate(f) {
  return (f.type === "file" || f.type === "image") && !f.builtin && !f.computed && f.enabled !== false && f.editable !== false;
}

/**
 * The confirmation's text: how many files, that it runs in the background, and what is left out and why.
 * @param {RegenerateResult} r
 * @returns {string[]} paragraphs
 */
export function confirmText(r) {
  const lines = [r.queued ? t("regenerate.willQueue", { count: r.queued }) : t("regenerate.nothing")];
  const s = r.skipped;
  if (s.processing) lines.push(t("regenerate.skippedProcessing", { count: s.processing }));
  if (s.noOriginal) lines.push(t("regenerate.skippedNoOriginal", { count: s.noOriginal }));
  if (s.notMedia) lines.push(t("regenerate.skippedNotMedia", { count: s.notMedia }));
  if (s.notAllowed) lines.push(t("regenerate.skippedNotAllowed", { count: s.notAllowed }));
  return lines;
}

/**
 * What the dialog says once a job has started.
 * @param {RegenerateResult} r
 */
export function startedText(r) {
  if (r.failed) return t("regenerate.startedPartly", { count: r.queued, failed: r.failed });
  return r.queued ? t("regenerate.started", { count: r.queued }) : t("regenerate.nothing");
}

/**
 * A job's progress: the share finished (done or failed) and its line of text.
 * @param {FileJob} job
 * @returns {{ fraction: number, text: string, finished: boolean }}
 */
export function jobProgress(job) {
  const finished = job.finishedAt !== null;
  const fraction = job.total ? (job.done + job.failed) / job.total : 1;
  const parts = [t("regenerate.progress", { done: job.done + job.failed, total: job.total })];
  if (job.failed) parts.push(t("regenerate.failedCount", { count: job.failed }));
  if (finished) parts.push(t("regenerate.finished"));
  return { fraction, text: parts.join(" · "), finished };
}

/**
 * What a job was for, in a few words.
 * @param {FileJob} job
 * @param {(id: number) => string} [projectName]
 */
export function jobTitle(job, projectName = (id) => `#${id}`) {
  const s = job.scope;
  const parts = [];
  if (typeof s.project === "number") parts.push(t("regenerate.scopeProject", { project: projectName(s.project) }));
  if (typeof s.before === "string") parts.push(t("regenerate.scopeBefore", { date: s.before.slice(0, 10) }));
  if (s.records && typeof s.records === "object") parts.push(t("regenerate.scopeRecords", { count: Number(/** @type {{ count?: unknown }} */ (s.records).count) || 0 }));
  if (s.files !== undefined) parts.push(t("regenerate.scopeFiles", { count: Array.isArray(s.files) ? s.files.length : Number(s.files) || 0 }));
  return parts.join(", ") || t("regenerate.title");
}

/**
 * @param {RegenerateScope} scope
 * @param {boolean} dryRun
 * @returns {Promise<RegenerateResult>}
 */
export function requestRegenerate(scope, dryRun) {
  return api("POST", "/files/regenerate", { ...scope, ...(dryRun ? { dryRun: true } : {}) });
}

/** @returns {Promise<FileJob[]>} */
export async function loadJobs() {
  return (await api("GET", "/files/jobs")).jobs;
}

/**
 * The processing state of files shown on a page, read once per file and again every few seconds while one is being
 * processed, so the page shows "Making previews…" until it ends and then what happened.
 */
export class FileStates {
  /** @type {Map<string, FileState>} */
  states = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  timers = new Map();
  stopped = false;

  /**
   * @param {{ load?: (type: string, id: number, field: string) => Promise<{ id: number, status: string, error: string | null }>, onChange: () => void, pollMs?: number }} o
   */
  constructor(o) {
    this.load = o.load ?? ((type, id, field) => api("GET", `/records/${encodeURIComponent(type)}/${id}/files/${encodeURIComponent(field)}`));
    this.onChange = o.onChange;
    this.pollMs = o.pollMs ?? 3000;
  }

  /**
   * The known state of a record's file, reading it the first time it is asked for.
   * @param {string} type
   * @param {number} id
   * @param {string} field
   * @param {number} fileId
   * @returns {FileState}
   */
  get(type, id, field, fileId) {
    const key = `${type} ${id} ${field} ${fileId}`;
    const known = this.states.get(key);
    if (known) return known;
    const loading = /** @type {FileState} */ ({ status: "loading", error: null });
    this.states.set(key, loading);
    void this.read(key, type, id, field, fileId);
    return loading;
  }

  /**
   * A regenerate was just queued for this file: it shows as processing at once, and is followed to the end.
   * @param {string} type
   * @param {number} id
   * @param {string} field
   * @param {number} fileId
   */
  mark(type, id, field, fileId) {
    const key = `${type} ${id} ${field} ${fileId}`;
    this.states.set(key, { status: "processing", error: null });
    this.onChange();
    this.follow(key, type, id, field, fileId);
  }

  stop() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /**
   * @param {string} key
   * @param {string} type
   * @param {number} id
   * @param {string} field
   * @param {number} fileId
   */
  async read(key, type, id, field, fileId) {
    /** @type {FileState} */
    let next;
    try {
      const f = await this.load(type, id, field);
      // The field may hold another file by now: that one gets its own key when it is drawn.
      if (f.id !== fileId) return;
      next = { status: f.status === "processing" || f.status === "failed" || f.status === "ready" ? f.status : "unknown", error: f.error ?? null };
    } catch {
      // Not knowing is not a failure of the file: nothing is shown for it, and the next draw does not ask again.
      next = { status: "unknown", error: null };
    }
    if (this.stopped) return;
    const was = this.states.get(key);
    if (was?.status === "processing" && next.status === "ready") next.done = true;
    this.states.set(key, next);
    if (!was || was.status !== next.status || was.error !== next.error) this.onChange();
    if (next.status === "processing") this.follow(key, type, id, field, fileId);
  }

  /**
   * @param {string} key
   * @param {string} type
   * @param {number} id
   * @param {string} field
   * @param {number} fileId
   */
  follow(key, type, id, field, fileId) {
    if (this.stopped) return;
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.read(key, type, id, field, fileId);
      }, this.pollMs),
    );
  }
}
