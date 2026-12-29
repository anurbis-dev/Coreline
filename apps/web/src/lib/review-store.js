// Coreline's store for Sight's annotator (ADR-0037, ADR-0038): the `host.store` contract of Sight's
// docs/ARCHITECTURE.md "Annotator store", over the review API (docs/API.md "Review").
//
// The annotator keeps a write queue of its own (in localStorage, replayed after a reload) and calls `writeRow` for
// each entry. Its rows carry `target_asset_id`, the annotator's id of the open file. Here that id names a review:
// `<type>/<id>/<field>` (`reviewAssetId`). Rows go to the server as FORMAT.md rows, without that column.
//
// - A create is a PUT of the full row: the server merges it with the stored copy (an upsert, never a replace).
// - A patch or a batch item carries only the changed columns, but the server merges full rows. So the store keeps the
//   last copy of every row it has seen (the review's GET, live deltas, write answers) and sends that copy with the
//   changed columns laid over it. A row that is gone or deleted on the server is skipped, never revived.
// - A delete is a tombstone stamped with the queue entry's time.
// - The server stamps the author of new notes, replies, state events and review states (`mergesOnServer`).
//
// The cache orders the server's copies by journal seq (a GET's snapshot, a delta, a write's answer), not by stamps:
// a note's `updated_at` can be later than its tombstone's `deleted_at` (a reply merged at server time), so stamps
// would keep a deleted note alive here.
//
// Signed URLs (media and shots) expire: the store re-reads the review shortly before, and on demand (`refresh`).

import { t } from "../i18n/index.js";
import { UNAUTHORIZED_EVENT } from "./api.js";
import { scrubAudioStore } from "./scrub-audio.js";

/** @typedef {{ type: string, id: number, field: string }} ReviewTarget */
/** @typedef {Record<string, any> & { id: string }} Row */
/** @typedef {{ file: number, url: string, mime?: string, width?: number | null, height?: number | null }} Shot */
/**
 * @typedef {{ target: ReviewTarget, file: any, rows: Map<string, Row>, rowSeq: Map<string, number>, shots: Map<string, Shot>, seq: number | null, fetchedAt: number, shown: boolean, caps: string[] | null,
 *   expiresAt: number, timer: ReturnType<typeof setTimeout> | undefined, loading: Promise<void> | null }} Review
 */
/**
 * @typedef {{ t: "review", seq: number, rows: Row[], deleted: { id: string, deleted_at: number }[], shots?: Record<string, Shot> }
 *   | { t: "review_delta", seq: number, rows: Row[], shots?: Record<string, Shot> } | { t: "reload" } | { t: "error", message: string }} ReviewMessage
 */
/** @typedef {(target: ReviewTarget, since: number | null, handler: (msg: ReviewMessage) => void) => () => void} SubscribeReview */
/** @typedef {{ ok: boolean, status: number }} WriteResult */

/** The FORMAT.md columns the server stores (apps/server/src/review/core.ts ROW_COLUMNS, without deleted_at). */
export const ROW_COLUMNS = ["id", "kind", "shape_kind", "x", "y", "w", "h", "rotation", "z_index", "color", "locked", "data", "created_at", "updated_at"];
/** The columns a patch may change (Sight's annotate.js obFields). */
const PATCH_COLUMNS = ["data", "z_index", "color", "x", "y", "w", "h", "shape_kind", "updated_at"];
const HEX16 = /^[0-9a-f]{16}$/;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
/** A review read this recently is not read again when the annotator loads it. */
const FRESH_MS = 5000;
/** Re-read a review this long before its signed URLs expire. */
const REFRESH_BEFORE_MS = 10 * 60_000;
/** The key in this browser that remembers which review a row with a write on the way belongs to. */
const TARGETS_KEY = "coreline-review-targets";
/** At most this many remembered row targets per user (the oldest go first). */
const MAX_TARGETS = 5000;
/** The largest .srev the import route takes (its body limit, ADR-0037). */
export const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

/**
 * The annotator's asset id for a review.
 * @param {ReviewTarget} t
 */
export const reviewAssetId = (t) => `${t.type}/${t.id}/${t.field}`;

/**
 * The review an asset id names, or null.
 * @param {unknown} aid
 * @returns {ReviewTarget | null}
 */
export function parseAssetId(aid) {
  const parts = String(aid ?? "").split("/");
  if (parts.length !== 3) return null;
  const [type = "", idText = "", field = ""] = parts;
  const id = Number(idText);
  if (!KEY.test(type) || !KEY.test(field) || !Number.isSafeInteger(id) || id < 1 || String(id) !== idText) return null;
  return { type, id, field };
}

/** @param {ReviewTarget} t */
const basePath = (t) => `/api/review/${encodeURIComponent(t.type)}/${t.id}/${encodeURIComponent(t.field)}`;

/**
 * A FORMAT.md row for the server: the stored columns only (no `scope`, `target_asset_id`, `deleted_at`).
 * @param {Record<string, any>} r
 * @returns {Row}
 */
export function toServerRow(r) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const c of ROW_COLUMNS) if (r[c] !== undefined) out[c] = r[c];
  return /** @type {Row} */ (out);
}

/**
 * File extensions the review screen opens in the 3D viewer (ADR-0040): the single-file formats Sight's loadModel
 * reads in the browser, and Gaussian splats (a .ply is told apart by its header). A .gltf opens when it is
 * self-contained (data: buffers and images), or inside a .zip with its siblings: a .zip is a model archive when
 * it holds a model (the review screen reads its member list; ADR-0040).
 */
export const MODEL3D_EXT = new Set([".zip", ".glb", ".gltf", ".stl", ".ply", ".obj", ".fbx", ".usd", ".usda", ".usdc", ".usdz", ".splat", ".spz", ".ksplat", ".sog"]);

/** The lower-case extension of a file name (".glb"), or "". @param {unknown} name */
export function extOf(name) {
  const m = /\.[a-z0-9]+$/i.exec(String(name ?? ""));
  return m ? m[0].toLowerCase() : "";
}

/**
 * What a file is for the viewers: a 3D model by its extension (the media worker makes nothing of models), else the
 * media worker's kind, else its MIME type (a file the worker has not processed).
 * @param {{ kind?: string | null, mime?: string | null, name?: string | null }} file
 */
export function mediaKind(file) {
  if (MODEL3D_EXT.has(extOf(file.name))) return "model3d";
  if (file.kind === "image" || file.kind === "video") return file.kind;
  const mime = String(file.mime ?? "");
  return mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video" : null;
}

/** 16 random hex characters, a FORMAT.md id. */
function newId() {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Sight's shot id for a picture: the first 16 hex digits of the bytes' SHA-1 (review.put_shot), so the same picture
 * is the same shot everywhere.
 * @param {Blob} blob
 */
export async function shotIdOf(blob) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", await blob.arrayBuffer()));
  return [...digest.slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * The download name of a review's package: the media file's name with `.srev` for its extension, as Sight names its
 * packages (ADR-0041), else the server's `<type>-<id>-<field>.srev`.
 * @param {unknown} fileName
 * @param {ReviewTarget} target
 */
export function srevName(fileName, target) {
  const base = String(fileName ?? "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.[^.]*$/, "")
    .trim();
  return `${base || `${target.type}-${target.id}-${target.field}`}.srev`;
}

/** Whether a file is a Sight review package (`.srev`, or the legacy `.sightreview`). @param {string} name */
export function isReviewFile(name) {
  return /\.(srev|sightreview)$/i.test(name);
}

/**
 * Reads a .srev file's bytes: UTF-8 JSON, a BOM accepted (FORMAT.md). Null when it is not JSON.
 * @param {ArrayBuffer | Uint8Array} bytes
 * @returns {Record<string, any> | null}
 */
export function parseSrev(bytes) {
  try {
    const v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Hands a file to the browser as a download (a hidden link with an object URL; desktop browsers, Android, iOS
 * Safari 13 or newer).
 * @param {Blob} blob
 * @param {string} name
 */
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  // Some browsers start the download after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * A Response the annotator reads after an import (Sight's answer shape).
 * @param {number} status
 * @param {Record<string, unknown>} body
 */
const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Creates the page's one store (the annotator takes one store per page).
 * @param {{
 *   userId: number,
 *   fetch?: typeof fetch,
 *   subscribe?: SubscribeReview,
 *   upload?: (file: File) => Promise<number>,
 *   save?: (blob: Blob, name: string) => void,
 *   storage?: Storage | null,
 *   now?: () => number,
 * }} options
 */
export function createCorelineStore(options) {
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const save = options.save ?? downloadBlob;
  const storage = options.storage === undefined ? safeLocalStorage() : options.storage;
  /** @type {Map<string, Review>} */
  const reviews = new Map();
  /** Object URLs of shots put from this page, shown before the server's signed URL arrives. */
  /** @type {Map<string, string>} */
  const localShots = new Map();
  /** The review the annotator loaded last: new shots are linked to it. */
  let current = /** @type {string | null} */ (null);
  /** @type {Set<(aid: string) => void>} */
  const urlWatchers = new Set();

  // Which review a row belongs to, for writes replayed after a reload (the annotator's patch / delete carry only the
  // row id). Kept per user from a row's first write until its delete lands, at most MAX_TARGETS rows.
  const targetsKey = `${TARGETS_KEY}@${options.userId}`;
  /** @param {string} id @param {string | null} aid */
  const rememberTarget = (id, aid) => {
    if (!storage) return;
    try {
      const all = readTargetsAt(targetsKey);
      if (aid && all[id] === aid) return;
      delete all[id];
      if (aid) all[id] = aid;
      const keys = Object.keys(all);
      for (let i = 0; i < keys.length - MAX_TARGETS; i++) delete all[/** @type {string} */ (keys[i])];
      if (Object.keys(all).length) storage.setItem(targetsKey, JSON.stringify(all));
      else storage.removeItem(targetsKey);
    } catch {
      // Without storage a replayed write of an unknown row is refused (the badge shows it).
    }
  };
  /** @param {string} key */
  const readTargetsAt = (key) => {
    try {
      const v = JSON.parse(storage?.getItem(key) ?? "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? /** @type {Record<string, string>} */ (v) : {};
    } catch {
      return {};
    }
  };

  /** @param {string} id */
  const targetOfRow = (id) => {
    for (const [aid, r] of reviews) if (r.rows.has(id)) return aid;
    return readTargetsAt(targetsKey)[id] ?? null;
  };

  /** @param {string} aid */
  const reviewOf = (aid) => {
    let r = reviews.get(aid);
    if (!r) {
      const target = parseAssetId(aid);
      if (!target) throw new Error(`not a review: ${aid}`);
      r = { target, file: null, rows: new Map(), rowSeq: new Map(), shots: new Map(), seq: null, fetchedAt: 0, shown: false, caps: null, expiresAt: 0, timer: undefined, loading: null };
      reviews.set(aid, r);
    }
    return r;
  };

  /**
   * Takes rows the server sent (live and tombstones) into the cache. `seq` is the journal position the copies are
   * from; a copy from an earlier position never replaces one from a later. Without a position (a write that changed
   * nothing) a copy only fills a gap.
   * @param {Review} r
   * @param {Row[]} rows
   * @param {number | null} seq
   */
  const keepRows = (r, rows, seq) => {
    for (const row of rows) {
      if (!row || typeof row.id !== "string") continue;
      const id = row.id.toLowerCase();
      if (r.rows.has(id) && (seq === null || seq < (r.rowSeq.get(id) ?? -1))) continue;
      r.rows.set(id, { ...row, id });
      if (seq !== null) r.rowSeq.set(id, seq);
    }
  };
  /** @param {unknown} v */
  const seqOf = (v) => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
  /** @param {{ id: string, deleted_at: number }[] | undefined} deleted tombstones as rows */
  const tombRows = (deleted) => (deleted ?? []).map((d) => ({ id: d.id, deleted_at: d.deleted_at, updated_at: d.deleted_at }));

  /**
   * A status as the queue reads it. A 401 (the session ended) is retried after signing in again, not refused for
   * good: the queue drops every 4xx other than 408 / 429.
   * @param {number} status
   */
  const answer = (status) => {
    if (status === 401) {
      try {
        globalThis.dispatchEvent?.(new Event(UNAUTHORIZED_EVENT));
      } catch {
        // No window (tests).
      }
      return { ok: false, status: 503 };
    }
    return { ok: status >= 200 && status < 300, status };
  };

  /**
   * @param {Review} r
   * @param {Record<string, Shot> | undefined} shots
   */
  const keepShots = (r, shots) => {
    for (const [id, s] of Object.entries(shots ?? {})) if (s && typeof s.url === "string") r.shots.set(id.toLowerCase(), s);
  };

  /** The live rows of a review as the annotator reads them (ms stamps, `target_asset_id`). @param {string} aid */
  const liveRows = (aid) => {
    const r = reviews.get(aid);
    if (!r) return [];
    return [...r.rows.values()].filter((x) => x.deleted_at == null).map(({ deleted_at: _d, ...x }) => ({ ...x, scope: "asset", target_asset_id: aid }));
  };

  /** Re-reads the review before its signed URLs expire. @param {string} aid @param {Review} r */
  const scheduleRefresh = (aid, r) => {
    clearTimeout(r.timer);
    // Only while a screen shows it (loadRows until release).
    if (!r.expiresAt || !r.shown) return;
    const ms = Math.max(30_000, r.expiresAt - REFRESH_BEFORE_MS - now());
    r.timer = setTimeout(() => void refresh(aid).catch(() => {}), ms);
    /** @type {any} */ (r.timer)?.unref?.();
  };

  /**
   * GETs a review into the cache.
   * @param {string} aid
   */
  async function fetchReview(aid) {
    const r = reviewOf(aid);
    const res = await doFetch(basePath(r.target), { credentials: "same-origin", headers: { accept: "application/json" } });
    if (!res.ok) throw Object.assign(new Error(`review ${aid}: ${res.status}`), { status: answer(res.status).status });
    const body = await res.json();
    const seq = seqOf(body.seq) ?? -1;
    keepRows(r, body.rows ?? [], seq);
    keepRows(r, tombRows(body.deleted), seq);
    keepShots(r, body.shots);
    r.file = body.file ?? null;
    // What the user may do with it (ADR-0039); null until read.
    r.caps = Array.isArray(body.caps) ? body.caps.map(String) : null;
    r.seq = typeof body.seq === "number" ? body.seq : r.seq;
    r.fetchedAt = now();
    const exp = Date.parse(r.file?.expiresAt ?? "");
    r.expiresAt = Number.isFinite(exp) ? exp : 0;
    scheduleRefresh(aid, r);
    for (const fn of urlWatchers) fn(aid);
  }

  /**
   * Re-reads a review: new signed URLs (after a 403 or near their expiry) and the rows as the server has them.
   * `recent`: a copy read within that many milliseconds is good enough (a screening's item read ahead, ADR-0043);
   * the annotator's loadRows still re-reads rows older than a few seconds.
   * @param {string} aid
   */
  function refresh(aid, /** @type {{ fresh?: boolean, recent?: number }} */ opts = {}) {
    const r = reviewOf(aid);
    if (r.loading && !opts.fresh) return r.loading;
    if (opts.recent && !opts.fresh && r.fetchedAt && now() - r.fetchedAt <= opts.recent) return Promise.resolve();
    // fresh: a read started after this call (permissions changed: a read on the way may predate the change).
    const p = (r.loading ?? Promise.resolve()).catch(() => {}).then(() => fetchReview(aid));
    const mine = p.finally(() => {
      if (r.loading === mine) r.loading = null;
    });
    r.loading = mine;
    return mine;
  }

  /**
   * One request of a write; updates the cache from the answer.
   * @param {string} aid
   * @param {string} path below the review's base path
   * @param {RequestInit} init
   * @param {{ signal?: AbortSignal, keepalive?: boolean }} [extra]
   * @returns {Promise<WriteResult>}
   */
  function send(aid, path, init, extra) {
    const r = reviewOf(aid);
    const res = doFetch(basePath(r.target) + path, { credentials: "same-origin", ...init, ...(extra ?? {}) });
    return res.then(async (resp) => {
      if (resp.ok) {
        const body = await resp.json().catch(() => null);
        const seq = seqOf(body?.seq);
        if (body?.row) keepRows(r, [body.row], seq);
        if (Array.isArray(body?.changed)) keepRows(r, body.changed, seq);
      }
      return answer(resp.status);
    });
  }

  const JSON_HDR = { "content-type": "application/json", accept: "application/json" };

  /**
   * The annotator's row writes (the queue's transport). Synchronous up to the first request, so a write on page hide
   * (`keepalive`) goes out before the page is gone.
   * @param {{ op: "create" | "patch" | "delete", id: string, body?: any, at?: number | null } | { op: "batch", items: any[] }} req
   * @param {{ signal?: AbortSignal, keepalive?: boolean }} [extra]
   * @returns {Promise<WriteResult>}
   */
  function writeRow(req, extra) {
    try {
      if (req.op === "batch") return writeBatch(req.items, extra);
      const id = String(req.id).toLowerCase();
      if (!HEX16.test(id)) return Promise.resolve({ ok: false, status: 400 });
      if (req.op === "create") {
        const aid = String(req.body?.target_asset_id ?? "") || targetOfRow(id);
        if (!aid || !parseAssetId(aid)) return Promise.resolve({ ok: false, status: 404 });
        const row = toServerRow({ ...req.body, id });
        return track(id, aid, send(aid, `/rows/${id}`, { method: "PUT", headers: JSON_HDR, body: JSON.stringify(row) }, extra));
      }
      const aid = targetOfRow(id);
      // A row of no review this browser knows: nothing to write it to.
      if (!aid) return Promise.resolve({ ok: false, status: 404 });
      if (req.op === "delete") {
        const at = Number(req.at) || now();
        return track(id, aid, send(aid, `/rows/${id}?deletedAt=${Math.trunc(at)}`, { method: "DELETE", headers: { accept: "application/json" } }, extra), true);
      }
      if (req.op === "patch") return writePatches(aid, [{ ...req.body, id }], extra);
      return Promise.resolve({ ok: false, status: 400 });
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /**
   * Remembers the row's review for later writes (also ones replayed after a reload); a landed delete forgets it.
   * @param {string} id
   * @param {string} aid
   * @param {Promise<WriteResult>} p
   * @param {boolean} [isDelete]
   */
  function track(id, aid, p, isDelete) {
    rememberTarget(id, aid);
    if (!isDelete) return p;
    return p.then((res) => {
      if (res.ok) rememberTarget(id, null);
      return res;
    });
  }

  /**
   * Patches of rows in one review: each the stored copy with the changed columns laid over it, sent as one merge.
   * @param {string} aid
   * @param {any[]} items `{ id, ...changed columns }`
   * @param {{ signal?: AbortSignal, keepalive?: boolean }} [extra]
   * @returns {Promise<WriteResult>}
   */
  function writePatches(aid, items, extra) {
    const r = reviewOf(aid);
    const missing = items.some((it) => !r.rows.has(it.id));
    // After a reload the queue may replay a patch before the review was read: read it first. Not on page hide (no
    // time for a read): the entry stays stored for the next start.
    if (missing && r.seq === null && extra?.keepalive) return Promise.resolve({ ok: false, status: 503 });
    if (missing && r.seq === null) {
      return refresh(aid).then(
        () => writePatches(aid, items, extra),
        (/** @type {any} */ e) => ({ ok: false, status: Number(e?.status) || 503 }),
      );
    }
    /** @type {Row[]} */
    const rows = [];
    for (const it of items) {
      const stored = r.rows.get(it.id);
      // Gone or deleted on the server: skipped, never revived (the store contract).
      if (!stored || stored.deleted_at != null) continue;
      /** @type {Record<string, any>} */
      const row = { ...stored };
      for (const c of PATCH_COLUMNS) if (it[c] !== undefined) row[c] = it[c];
      rows.push(toServerRow(row));
    }
    if (!rows.length) return Promise.resolve({ ok: true, status: 200 });
    for (const row of rows) rememberTarget(row.id, aid);
    return send(aid, "/rows", { method: "POST", headers: JSON_HDR, body: JSON.stringify({ rows, deleted: [] }) }, extra);
  }

  /**
   * A batch of patches, which may span reviews (one merge per review).
   * @param {any[]} items
   * @param {{ signal?: AbortSignal, keepalive?: boolean }} [extra]
   * @returns {Promise<WriteResult>}
   */
  function writeBatch(items, extra) {
    /** @type {Map<string, any[]>} */
    const byReview = new Map();
    for (const it of items ?? []) {
      const id = String(it?.id ?? "").toLowerCase();
      if (!HEX16.test(id)) return Promise.resolve({ ok: false, status: 400 });
      const aid = targetOfRow(id);
      if (!aid) return Promise.resolve({ ok: false, status: 404 });
      if (!byReview.has(aid)) byReview.set(aid, []);
      byReview.get(aid)?.push({ ...it, id });
    }
    const sends = [...byReview].map(([aid, list]) => writePatches(aid, list, extra));
    // The worst answer stands for the batch: the queue then retries its items one by one.
    return Promise.all(sends).then((all) => all.find((x) => !x.ok) ?? { ok: true, status: 200 });
  }

  /**
   * Sets the file's review state: the review's status row (FORMAT.md), its history extended. The server stamps the
   * author.
   * @param {string} aid
   * @param {string} state "review" | "changes" | "approved", or "" to clear
   * @param {string} author
   */
  async function setReviewState(aid, state, author) {
    const r = reviewOf(aid);
    if (r.seq === null) await refresh(aid);
    const current = [...r.rows.values()].filter((x) => x.kind === "status" && x.deleted_at == null).sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0))[0];
    const at = now();
    const history = Array.isArray(current?.data?.history) ? [...current.data.history] : current?.data?.state ? [{ state: current.data.state, author: current.data.author ?? "", at: current.data.at ?? current.updated_at }] : [];
    history.push({ state, author, at });
    const row = {
      id: current?.id ?? newId(),
      kind: "status",
      shape_kind: null,
      z_index: 0,
      data: { ...(current?.data ?? {}), state, author, at, history },
      created_at: current?.created_at ?? at,
      updated_at: at,
    };
    const res = await doFetch(`${basePath(r.target)}/rows/${row.id}`, { method: "PUT", credentials: "same-origin", headers: JSON_HDR, body: JSON.stringify(row) });
    if (!res.ok) throw Object.assign(new Error(`review state: ${res.status}`), { status: answer(res.status).status });
    const body = await res.json();
    if (body?.row) keepRows(r, [body.row], seqOf(body.seq));
    return { history: Array.isArray(body?.row?.data?.history) ? body.row.data.history : history };
  }

  /** @param {string} id */
  const shotUrl = (id) => {
    const sid = String(id).toLowerCase();
    const local = localShots.get(sid);
    if (local) return local;
    for (const r of reviews.values()) {
      const s = r.shots.get(sid);
      if (s) return s.url;
    }
    return "";
  };

  /**
   * Stores a picture as a shot of the open review: uploaded, then linked under its content id.
   * @param {Blob} blob
   * @param {string} type
   */
  async function putShot(blob, type) {
    if (!current) throw new Error("no review is open");
    if (!options.upload) throw new Error("uploads are not available");
    const r = reviewOf(current);
    const id = await shotIdOf(blob);
    // The same picture is the same shot: already linked (or put from this page), nothing to upload.
    if (r.shots.has(id) || localShots.has(id)) return { id };
    const ext = type === "image/jpeg" ? "jpg" : "png";
    const file = new File([blob], `shot-${id}.${ext}`, { type });
    const fileId = await options.upload(file);
    const res = await doFetch(`${basePath(r.target)}/shots/${id}`, { method: "PUT", credentials: "same-origin", headers: JSON_HDR, body: JSON.stringify({ file: fileId }) });
    // 409: the id is linked to another file. Shot ids come from the bytes, so that file holds the same picture.
    if (!res.ok && res.status !== 409) throw Object.assign(new Error(`shot ${id}: ${res.status}`), { status: answer(res.status).status });
    if (!localShots.has(id) && typeof URL.createObjectURL === "function") localShots.set(id, URL.createObjectURL(blob));
    return { id };
  }

  /**
   * Sight's `exportReview`: only the `.srev` package (ADR-0041). Coreline builds no PDF, HTML or ZIP report; the
   * annotator does not offer them (`exportKinds`).
   * @param {string} kind
   * @param {{ asset_id?: string }} [payload]
   */
  async function exportReview(kind, payload) {
    if (kind !== "package") throw new Error(`export "${kind}" is not available in Coreline`);
    const aid = payload?.asset_id || current;
    if (!aid) throw new Error("no review is open");
    const r = reviewOf(aid);
    const res = await doFetch(`${basePath(r.target)}/export`, { credentials: "same-origin" });
    if (!res.ok) throw Object.assign(new Error(`export ${aid}: ${res.status}`), { status: answer(res.status).status });
    const name = srevName(r.file?.name, r.target);
    save(new Blob([await res.blob()], { type: "application/json" }), name);
    return { name };
  }

  /**
   * Sight's `importReview`: a .srev file merged into the open review (`POST …/import`), answered in Sight's shape.
   * The review is read again afterwards, so the annotator's reload shows the new rows and their pictures. There is
   * no restore pass (Sight-only, outside mergeRows): `deleted_here` is always 0 (ADR-0041).
   * @param {ArrayBuffer} bytes
   * @param {{ restore?: boolean } | null} [opts]
   * @returns {Promise<Response>}
   */
  async function importReview(bytes, opts) {
    const aid = current;
    if (!aid) throw new Error("no review is open");
    if (opts?.restore) return jsonResponse(400, { detail: t("review.import.noRestore") });
    if (bytes.byteLength > MAX_IMPORT_BYTES) return jsonResponse(413, { detail: t("review.import.tooLarge") });
    const pkg = parseSrev(bytes);
    if (!pkg) return jsonResponse(400, { detail: t("review.import.notSrev") });
    const r = reviewOf(aid);
    const at = now();
    const res = await doFetch(`${basePath(r.target)}/import`, { method: "POST", credentials: "same-origin", headers: JSON_HDR, body: JSON.stringify(pkg) });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const status = answer(res.status).status;
      const server = typeof body?.error?.message === "string" ? body.error.message : "";
      const detail =
        res.status === 403 ? t("review.import.forbidden")
        : res.status === 404 ? t("review.notFound")
        : res.status === 413 ? t("review.import.tooLarge")
        : res.status === 401 ? t("review.import.signedOut")
        : server || t("review.import.failed");
      // A 404 is "the media is not in the library" to the annotator; here it is a review the user cannot see.
      return jsonResponse(status === 404 ? 403 : status, { detail });
    }
    // The imported rows and the new pictures' signed URLs, before the annotator reloads the file.
    await refresh(aid, { fresh: true }).catch(() => {});
    const stats = body?.stats ?? {};
    const clip = pkg.format === "sight-review-bundle" && Array.isArray(pkg.packages) ? pkg.packages[0] ?? {} : pkg;
    return jsonResponse(200, {
      ok: true,
      asset_id: aid,
      added: Number(stats.added) || 0,
      updated: Number(stats.updated) || 0,
      deleted: Number(stats.deleted) || 0,
      author: String(clip?.author || pkg.author || ""),
      deleted_here: 0,
      at,
    });
  }

  /**
   * The playable picture of the file: the browser rendition of a video or an image, else the original.
   * @param {string} aid
   * @param {{ copy?: boolean }} [opts]
   */
  const mediaUrl = (aid, opts) => {
    const r = reviews.get(aid);
    const urls = r?.file?.urls ?? {};
    const url = String(urls.web ?? urls.original ?? "");
    if (!url) return "";
    // Near expiry: new URLs are fetched in the background; this one still works for a while.
    if (r && r.expiresAt && r.expiresAt - now() < REFRESH_BEFORE_MS) void refresh(aid).catch(() => {});
    return opts?.copy ? `${url}${url.includes("?") ? "&" : "?"}copy=${now()}` : url;
  };

  /**
   * The file's scrub copy (ADR-0107): a small video with a keyframe every 4 frames that the media worker makes beside
   * the web version. Sight's player and compare seek it while a timeline is dragged. "" when the file has none (an
   * image, or a video processed before scrub copies existed).
   * @param {string} aid
   */
  const scrubUrl = (aid) => {
    const r = reviews.get(aid);
    const url = String(r?.file?.urls?.scrub_copy ?? "");
    if (url && r && r.expiresAt && r.expiresAt - now() < REFRESH_BEFORE_MS) void refresh(aid).catch(() => {});
    return url;
  };

  return {
    kind: "coreline",
    mergesOnServer: true,
    // Per user: one user's queued writes are never replayed under another's session. The browser keeps storage per
    // origin, so one server's queue never mixes with another's. The parts hold no ":" (the annotator's rule).
    queue: { prefix: `coreline-annot-outbox:u${options.userId}:` },

    /** @param {"asset" | "board"} scope @param {string} aid */
    async loadRows(scope, aid) {
      if (scope !== "asset") return [];
      current = aid;
      // Read just now (the screen reads the file first): no second request. Live deltas keep it current.
      const r = reviewOf(aid);
      r.shown = true;
      if (r.loading) await r.loading;
      else if (!r.fetchedAt || now() - r.fetchedAt > FRESH_MS) await refresh(aid);
      return liveRows(aid);
    },
    /**
     * Coreline addition: loadRows without making the review the open one (`current`, where shots and imports go).
     * The version compare reads every layer's rows for its timeline marks through this (ADR-0111), so a note's
     * picture drawn on one layer is never stored with another layer's review.
     * @param {"asset" | "board"} scope @param {string} aid
     */
    async peekRows(scope, aid) {
      if (scope !== "asset") return [];
      const r = reviewOf(aid);
      if (r.loading) await r.loading;
      else if (!r.fetchedAt || now() - r.fetchedAt > FRESH_MS) await refresh(aid);
      return liveRows(aid);
    },
    writeRow,
    setReviewState,
    /** @param {{ id: string }} asset */
    fps: async (asset) => Number(reviews.get(asset?.id)?.file?.fps) || 0,
    mediaUrl,
    /**
     * Sight's call for a server copy (viewers/video.js, compare.js). Coreline's worker makes the copies when the file
     * is uploaded, so nothing is converted here: a scrub copy is ready when the file has one; the playback copy is the
     * web version itself, so there is no other to offer.
     * @param {string} aid @param {unknown} _onProgress @param {unknown} _alive @param {string} [kind]
     * @returns {Promise<{ ok: boolean, error?: string }>}
     */
    convertForPlayback: async (aid, _onProgress, _alive, kind) => (kind === "scrub" && scrubUrl(aid) ? { ok: true } : { ok: false, error: "" }),
    // The scrub copy's URL and the scrub sound (ADR-0116); no RAM window (focus / cache / release), so Sight skips it.
    video: { scrubUrl, scrubAudio: scrubAudioStore((aid) => reviews.get(aid)?.file ?? null, { fetch: doFetch, refresh: (aid) => refresh(aid) }) },
    putShot,
    // Sight 0.151.0: the annotator offers only these exports (Coreline builds no PDF, HTML or ZIP report; ADR-0041).
    exportKinds: ["package"],
    exportReview,
    importReview,
    shotUrl,
    /** @param {string} id */
    shotSrc: (id) => (HEX16.test(String(id).toLowerCase()) ? shotUrl(id) : ""),
    /** @param {string} id */
    async shotBlob(id) {
      let res = await doFetch(shotUrl(id));
      if (res.status === 403 && current) {
        // An expired signed URL: new ones, then once more.
        await refresh(current);
        res = await doFetch(shotUrl(id));
      }
      if (!res.ok) throw new Error(`shot ${id}: ${res.status}`);
      return res.blob();
    },

    // Coreline additions (not part of Sight's contract).

    /**
     * Makes this review the one the annotator works on again (shots, imports): another screen part (the version
     * compare, ADR-0043) may have read other reviews through loadRows meanwhile.
     * @param {string} aid
     */
    setCurrent(aid) {
      current = aid;
    },

    /** The file in the review's field (`GET /api/records/.../files/:field`), or null. @param {string} aid */
    file: (aid) => reviews.get(aid)?.file ?? null,
    /** The review's rows as last read or received, without reading (none when it was never read). @param {string} aid */
    rowsNow: (aid) => liveRows(aid),
    /**
     * Whether the user may do `cap` with the review (ADR-0039): the server's `caps` from its last read; true until
     * the review was read (the server refuses what is not allowed anyway).
     * @param {string} aid
     * @param {string} cap
     */
    can(aid, cap) {
      const caps = reviews.get(aid)?.caps;
      return caps ? caps.includes(cap) : true;
    },
    refresh,
    /** Called with the asset id whenever a review's signed URLs were re-read. @param {(aid: string) => void} fn */
    onUrls(fn) {
      urlWatchers.add(fn);
      return () => urlWatchers.delete(fn);
    },
    /**
     * Live updates of a review: rows changed elsewhere go to `apply` (the annotator's `applyRows`) by id. Starts from
     * the position of the last read, so nothing is sent twice. Returns the function that ends the subscription.
     * @param {string} aid
     * @param {(rows: any[]) => unknown} apply
     * @param {(msg: ReviewMessage) => void} [onOther] reload and error notices
     */
    watch(aid, apply, onOther) {
      if (!options.subscribe) return () => {};
      const r = reviewOf(aid);
      return options.subscribe(r.target, r.seq, (msg) => {
        if (msg.t === "review" || msg.t === "review_delta") {
          const rows = [...(msg.rows ?? []), ...(msg.t === "review" ? tombRows(msg.deleted) : [])];
          keepRows(r, rows, msg.seq);
          keepShots(r, msg.shots);
          r.seq = msg.seq;
          if (rows.length) apply(rows.map((x) => ({ ...x, id: String(x.id).toLowerCase(), scope: "asset", target_asset_id: aid })));
        } else onOther?.(msg);
      });
    },
    /**
     * The screen showing a review closed: its signed URLs are no longer re-read before they expire.
     * @param {string} aid
     */
    release(aid) {
      const r = reviews.get(aid);
      if (r) {
        r.shown = false;
        clearTimeout(r.timer);
        r.timer = undefined;
      }
    },
    /** Stops the timers of every review (the screen closed). */
    close() {
      for (const r of reviews.values()) clearTimeout(r.timer);
      for (const url of localShots.values()) URL.revokeObjectURL?.(url);
      localShots.clear();
      reviews.clear();
      current = null;
    },
  };
}

function safeLocalStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
