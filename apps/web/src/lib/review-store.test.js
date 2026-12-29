import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_IMPORT_BYTES, createCorelineStore, isReviewFile, mediaKind, parseAssetId, parseSrev, reviewAssetId, shotIdOf, srevName, toServerRow } from "./review-store.js";

const AID = "version/7/media";
const BASE = "/api/review/version/7/media";

/** A localStorage stand-in. */
function memoryStorage() {
  /** @type {Map<string, string>} */
  const m = new Map();
  return /** @type {Storage} */ (/** @type {unknown} */ ({
    getItem: (/** @type {string} */ k) => m.get(k) ?? null,
    setItem: (/** @type {string} */ k, /** @type {string} */ v) => void m.set(k, String(v)),
    removeItem: (/** @type {string} */ k) => void m.delete(k),
    get length() {
      return m.size;
    },
    key: (/** @type {number} */ i) => [...m.keys()][i] ?? null,
    clear: () => m.clear(),
    _m: m,
  }));
}

/**
 * A fake server: answers by method and path, records every request.
 * @param {Record<string, (init: any, url: string) => { status?: number, body?: any }>} routes `"GET /path"` → answer
 */
function fakeFetch(routes) {
  /** @type {{ method: string, url: string, body: any, init: any }[]} */
  const calls = [];
  /** @type {any} */
  const f = async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
    const method = init.method ?? "GET";
    const path = url.split("?")[0];
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined, init });
    const route = routes[`${method} ${path}`] ?? routes[`${method} *`];
    const ans = route ? route(init, url) : { status: 404 };
    const status = ans.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => ans.body ?? null, blob: async () => new Blob(["x"]) };
  };
  f.calls = calls;
  return f;
}

const note = (/** @type {string} */ id, /** @type {any} */ extra = {}) => ({
  id,
  kind: "note",
  shape_kind: null,
  x: null,
  y: null,
  w: null,
  h: null,
  rotation: 0,
  z_index: 0,
  color: null,
  locked: 0,
  data: { text: "hi", author: "Ann" },
  created_at: 100,
  updated_at: 200,
  ...extra,
});

const reviewAnswer = (/** @type {any} */ over = {}) => ({
  body: {
    target: { type: "version", id: 7, field: "media" },
    file: { id: 3, fps: 24, urls: { web: "/api/media/3/web?exp=1&sig=a", original: "/api/media/3/original?exp=1&sig=b" }, expiresAt: new Date(Date.now() + 6 * 3600e3).toISOString() },
    rows: [note("aaaaaaaaaaaaaaaa")],
    deleted: [{ id: "bbbbbbbbbbbbbbbb", deleted_at: 300 }],
    shots: { cccccccccccccccc: { file: 9, url: "/api/media/9/original?sig=s" } },
    seq: 41,
    ...over,
  },
});

test("asset ids name a review and nothing else", () => {
  assert.equal(reviewAssetId({ type: "version", id: 7, field: "media" }), AID);
  assert.deepEqual(parseAssetId(AID), { type: "version", id: 7, field: "media" });
  for (const bad of ["version/7", "version/07/media", "Version/7/media", "version/0/media", "a/1/b/c", "", null]) assert.equal(parseAssetId(bad), null, String(bad));
});

test("server rows keep only the stored columns", () => {
  const row = toServerRow({ ...note("aaaaaaaaaaaaaaaa"), scope: "asset", target_asset_id: AID, deleted_at: 5 });
  assert.equal("scope" in row, false);
  assert.equal("target_asset_id" in row, false);
  assert.equal("deleted_at" in row, false);
  assert.equal(row.kind, "note");
});

test("loadRows reads the review: live rows with the asset id, file fps and media URL, shots", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer() });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  const rows = await store.loadRows("asset", AID);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "aaaaaaaaaaaaaaaa");
  assert.equal(rows[0].target_asset_id, AID);
  assert.equal("deleted_at" in rows[0], false);
  assert.equal(await store.fps({ id: AID }), 24);
  assert.equal(store.mediaUrl(AID), "/api/media/3/web?exp=1&sig=a");
  assert.match(store.mediaUrl(AID, { copy: true }), /&copy=\d+$/);
  assert.equal(store.shotUrl("cccccccccccccccc"), "/api/media/9/original?sig=s");
  assert.equal(store.shotSrc("not a shot"), "");
  assert.deepEqual(await store.loadRows("board", "1"), []);
  store.close();
});

test("the scrub copy (ADR-0107): Sight's convertForPlayback answers at once, video.scrubUrl gives its URL", async () => {
  const withCopy = reviewAnswer();
  withCopy.body.file.urls = { ...withCopy.body.file.urls, scrub_copy: "/api/media/3/scrub_copy?exp=1&sig=c" };
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => withCopy, "GET /api/review/version/8/media": () => reviewAnswer({ target: { type: "version", id: 8, field: "media" } }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  assert.equal(store.video.scrubUrl(AID), "/api/media/3/scrub_copy?exp=1&sig=c");
  assert.deepEqual(await store.convertForPlayback(AID, null, () => true, "scrub"), { ok: true });
  // No other copy: the web version is the playback copy, so a playback conversion is never offered.
  assert.equal((await store.convertForPlayback(AID, null, () => true)).ok, false);
  // Sight skips the RAM window when the store has none; the scrub sound is the store's (ADR-0116).
  assert.equal("focus" in store.video, false);
  assert.equal(typeof store.video.scrubAudio.range, "function");
  // A video processed before scrub copies existed: no copy, so Sight seeks the web version.
  const old = "version/8/media";
  await store.loadRows("asset", old);
  assert.equal(store.video.scrubUrl(old), "");
  assert.equal((await store.convertForPlayback(old, null, () => true, "scrub")).ok, false);
  assert.equal(fetch.calls.filter((c) => c.url.includes("scrub")).length, 0, "no request: the worker made the copy with the upload");
  store.close();
});

test("the scrub sound (ADR-0116): status from the review's file, ranges from its signed URL, new URLs on a 403", async () => {
  const withSound = reviewAnswer();
  withSound.body.file.duration = 4;
  withSound.body.file.processedAt = "2026-12-28T00:00:00.000Z";
  withSound.body.file.urls = { ...withSound.body.file.urls, scrub_audio: "/api/media/3/scrub_audio?exp=1&sig=a" };
  withSound.body.file.renditions = { scrub_audio: { sampleRate: 16000, channels: 1, format: "s16le" } };
  let expired = true;
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => withSound,
    "GET /api/media/3/scrub_audio": () => (expired ? ((expired = false), { status: 403 }) : { status: 206 }),
  });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  const st = await (await store.video.scrubAudio.status(AID)).json();
  assert.deepEqual(st, { state: "ready", sr: 16000, duration: 4, rev: "2026-12-28T00:00:00.000Z" });
  const before = fetch.calls.filter((c) => c.url.startsWith(BASE)).length;
  const res = await store.video.scrubAudio.range(AID, st.rev, 0, 1535999);
  assert.equal(res.status, 206);
  const reads = fetch.calls.filter((c) => c.url.includes("scrub_audio"));
  assert.equal(reads.length, 2, "asked again once with new URLs");
  assert.deepEqual(reads.map((c) => c.init.headers.range), ["bytes=0-1535999", "bytes=0-1535999"]);
  assert.equal(fetch.calls.filter((c) => c.url.startsWith(BASE)).length, before + 1, "the review read once more for new URLs");
  store.close();
});

test("the contract's flags: merges on the server, a per-user queue prefix without stray colons", () => {
  const store = createCorelineStore({ userId: 12, fetch: fakeFetch({}), storage: memoryStorage() });
  assert.equal(store.mergesOnServer, true);
  assert.equal(store.queue.prefix, "coreline-annot-outbox:u12:");
  assert.equal(store.queue.prefix.slice(0, -1).split(":").length, 2);
});

test("a create is a PUT of the full row, without the annotator's own columns", async () => {
  const fetch = fakeFetch({ [`PUT ${BASE}/rows/dddddddddddddddd`]: (init) => ({ body: { row: { ...JSON.parse(init.body), data: { author: "Me" } }, changed: true, seq: 50 } }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  const body = { ...note("dddddddddddddddd"), scope: "asset", target_asset_id: AID };
  const res = await store.writeRow({ op: "create", id: "dddddddddddddddd", body }, {});
  assert.deepEqual(res, { ok: true, status: 200 });
  const call = fetch.calls[0];
  assert.equal(call.method, "PUT");
  assert.equal(call.body.target_asset_id, undefined);
  assert.equal(call.body.scope, undefined);
  assert.equal(call.body.kind, "note");
  store.close();
});

test("a patch merges the changed columns into the stored copy and posts full rows", async () => {
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => reviewAnswer(),
    [`POST ${BASE}/rows`]: (init) => ({ body: { changed: JSON.parse(init.body).rows, stats: {}, seq: 51 } }),
  });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  const res = await store.writeRow({ op: "patch", id: "aaaaaaaaaaaaaaaa", body: { data: { text: "edited" }, z_index: 3, updated_at: 900 } });
  assert.equal(res.ok, true);
  const sent = fetch.calls.find((c) => c.method === "POST")?.body;
  assert.equal(sent.rows.length, 1);
  assert.equal(sent.rows[0].kind, "note");
  assert.equal(sent.rows[0].created_at, 100);
  assert.equal(sent.rows[0].z_index, 3);
  assert.equal(sent.rows[0].updated_at, 900);
  assert.deepEqual(sent.rows[0].data, { text: "edited" });
  store.close();
});

test("a patch of a row deleted on the server is skipped, never revived", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer() });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  // bbbb… is a tombstone in the GET; it is known to this review, so the patch is "landed" without a request.
  const res = await store.writeRow({ op: "batch", items: [{ id: "bbbbbbbbbbbbbbbb", data: {}, updated_at: 1000 }] });
  assert.deepEqual(res, { ok: true, status: 200 });
  assert.equal(fetch.calls.filter((c) => c.method === "POST").length, 0);
  store.close();
});

test("a delete sends the tombstone stamped with the entry's time", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer(), [`DELETE ${BASE}/rows/aaaaaaaaaaaaaaaa`]: () => ({ body: { row: { id: "aaaaaaaaaaaaaaaa", deleted_at: 777, updated_at: 200 }, changed: true, seq: 52 } }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  const res = await store.writeRow({ op: "delete", id: "aaaaaaaaaaaaaaaa", at: 777 });
  assert.equal(res.ok, true);
  assert.match(fetch.calls.at(-1)?.url ?? "", /\?deletedAt=777$/);
  // The server's copy read later is older than the tombstone: the row stays deleted.
  assert.deepEqual(await store.loadRows("asset", AID), []);
  store.close();
});

test("a write replayed after a reload finds its review: remembered while on the way, read before the patch", async () => {
  const storage = memoryStorage();
  let fail = true;
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => reviewAnswer(),
    [`POST ${BASE}/rows`]: () => (fail ? { status: 503 } : { body: { changed: [], stats: {}, seq: 53 } }),
  });
  const first = createCorelineStore({ userId: 1, fetch, storage });
  await first.loadRows("asset", AID);
  const r1 = await first.writeRow({ op: "patch", id: "aaaaaaaaaaaaaaaa", body: { data: { text: "x" }, updated_at: 900 } });
  assert.equal(r1.ok, false);
  first.close();
  // A new page: nothing cached; the remembered target leads the replayed patch to the review.
  fail = false;
  const second = createCorelineStore({ userId: 1, fetch, storage });
  const r2 = await second.writeRow({ op: "patch", id: "aaaaaaaaaaaaaaaa", body: { data: { text: "x" }, updated_at: 900 } });
  assert.equal(r2.ok, true);
  assert.equal(fetch.calls.filter((c) => c.method === "GET").length, 2);
  // Still remembered for later writes of the row; a landed delete forgets it.
  assert.match(storage.getItem("coreline-review-targets@1") ?? "", /aaaaaaaaaaaaaaaa/);
  // Another user's page does not know the row: refused for good (404), so the queue drops it.
  const other = createCorelineStore({ userId: 2, fetch, storage });
  assert.equal((await other.writeRow({ op: "delete", id: "eeeeeeeeeeeeeeee", at: 1 })).status, 404);
  second.close();
  other.close();
});

test("a keepalive write starts its request synchronously", () => {
  const fetch = fakeFetch({ [`PUT ${BASE}/rows/dddddddddddddddd`]: () => ({ body: { row: null } }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  void store.writeRow({ op: "create", id: "dddddddddddddddd", body: { ...note("dddddddddddddddd"), target_asset_id: AID } }, { keepalive: true });
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].init.keepalive, true);
  store.close();
});

test("the review state is the status row: kept id, history extended", async () => {
  const status = { ...note("ffffffffffffffff"), kind: "status", data: { state: "review", author: "Ann", at: 150, history: [{ state: "review", author: "Ann", at: 150 }] }, updated_at: 150 };
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => reviewAnswer({ rows: [status] }),
    [`PUT ${BASE}/rows/ffffffffffffffff`]: (init) => ({ body: { row: JSON.parse(init.body), changed: true, seq: 60 } }),
  });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage(), now: () => 5000 });
  await store.loadRows("asset", AID);
  const res = await store.setReviewState(AID, "approved", "Me");
  const sent = fetch.calls.at(-1)?.body;
  assert.equal(sent.kind, "status");
  assert.equal(sent.created_at, 100);
  assert.equal(sent.updated_at, 5000);
  assert.equal(sent.data.state, "approved");
  assert.deepEqual(res.history.map((/** @type {any} */ h) => h.state), ["review", "approved"]);
  store.close();
});

test("a refused review state throws", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer(), [`PUT *`]: () => ({ status: 403 }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  await assert.rejects(store.setReviewState(AID, "changes", "Me"));
  store.close();
});

test("live messages update the cache and reach applyRows with the asset id", async () => {
  /** @type {any} */
  let handler = null;
  /** @type {any} */
  let since = undefined;
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer() });
  const store = createCorelineStore({
    userId: 1,
    fetch,
    storage: memoryStorage(),
    subscribe: (_t, s, h) => {
      since = s;
      handler = h;
      return () => {};
    },
  });
  await store.loadRows("asset", AID);
  /** @type {any[][]} */
  const applied = [];
  store.watch(AID, (rows) => applied.push(rows));
  assert.equal(since, 41);
  handler({ t: "review_delta", seq: 42, rows: [{ ...note("AAAAAAAAAAAAAAAA"), updated_at: 999, deleted_at: 999 }], shots: { "1111111111111111": { file: 2, url: "/s" } } });
  assert.equal(applied[0][0].id, "aaaaaaaaaaaaaaaa");
  assert.equal(applied[0][0].target_asset_id, AID);
  assert.equal(store.shotUrl("1111111111111111"), "/s");
  assert.deepEqual(await store.loadRows("asset", AID), []);
  // A whole review (after a reload): tombstones come as rows with deleted_at.
  handler({ t: "review", seq: 43, rows: [], deleted: [{ id: "aaaaaaaaaaaaaaaa", deleted_at: 999 }] });
  assert.equal(applied[1][0].deleted_at, 999);
  store.close();
});

test("the cache orders copies by journal seq: a tombstone wins over a note with a later updated_at", async () => {
  /** @type {any} */
  let handler = null;
  let gets = 0;
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => (gets++ === 0 ? reviewAnswer({ rows: [note("aaaaaaaaaaaaaaaa", { updated_at: 1000 })], seq: 41 }) : reviewAnswer({ rows: [note("aaaaaaaaaaaaaaaa", { updated_at: 1000 })], deleted: [], seq: 40 })),
  });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage(), subscribe: (_t, _s, h) => ((handler = h), () => {}) });
  await store.loadRows("asset", AID);
  store.watch(AID, () => {});
  // A reply merged at server time 1000, then deleted with this browser's earlier clock (800): the tombstone stands.
  handler({ t: "review_delta", seq: 42, rows: [{ ...note("aaaaaaaaaaaaaaaa", { updated_at: 800 }), deleted_at: 800 }] });
  // A GET answered from an earlier snapshot (seq 40) does not bring the note back.
  assert.deepEqual(await store.loadRows("asset", AID), []);
  // And a patch of it is skipped, never revived.
  fetch.calls.length = 0;
  assert.deepEqual(await store.writeRow({ op: "patch", id: "aaaaaaaaaaaaaaaa", body: { z_index: 1, updated_at: 2000 } }), { ok: true, status: 200 });
  assert.equal(fetch.calls.length, 0);
  store.close();
});

test("a patch on page hide for a review not read yet stays queued", async () => {
  const storage = memoryStorage();
  storage.setItem("coreline-review-targets@1", JSON.stringify({ aaaaaaaaaaaaaaaa: AID }));
  const fetch = fakeFetch({});
  const store = createCorelineStore({ userId: 1, fetch, storage });
  const res = await store.writeRow({ op: "patch", id: "aaaaaaaaaaaaaaaa", body: { z_index: 1, updated_at: 5 } }, { keepalive: true });
  assert.equal(res.ok, false);
  assert.equal(res.status, 503);
  assert.equal(fetch.calls.length, 0);
  store.close();
});

test("a 401 is retried, not refused for good", async () => {
  const fetch = fakeFetch({ [`PUT *`]: () => ({ status: 401 }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  const res = await store.writeRow({ op: "create", id: "dddddddddddddddd", body: { ...note("dddddddddddddddd"), target_asset_id: AID } });
  assert.deepEqual(res, { ok: false, status: 503 });
  store.close();
});

test("the same picture twice is one shot: no second upload, a 409 is the same picture", async () => {
  let link = 201;
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer(), [`PUT *`]: () => ({ status: link, body: {} }) });
  let uploads = 0;
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage(), upload: async () => (uploads++, 99) });
  await store.loadRows("asset", AID);
  const blob = new Blob([new Uint8Array([4, 5, 6])], { type: "image/png" });
  const a = await store.putShot(blob, "image/png");
  const b = await store.putShot(blob, "image/png");
  assert.equal(a.id, b.id);
  assert.equal(uploads, 1);
  link = 409;
  const other = await store.putShot(new Blob([new Uint8Array([7])], { type: "image/png" }), "image/png");
  assert.match(other.id, /^[0-9a-f]{16}$/);
  store.close();
});

test("putShot uploads the picture and links it under its content id", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer(), [`PUT *`]: () => ({ status: 201, body: { created: true, seq: 70 } }) });
  /** @type {File[]} */
  const uploaded = [];
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage(), upload: async (f) => (uploaded.push(f), 99) });
  await store.loadRows("asset", AID);
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  const { id } = await store.putShot(blob, "image/png");
  assert.equal(id, await shotIdOf(blob));
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(uploaded[0].type, "image/png");
  const link = fetch.calls.at(-1);
  assert.equal(link?.url, `${BASE}/shots/${id}`);
  assert.deepEqual(link?.body, { file: 99 });
  assert.notEqual(store.shotUrl(id), "");
  store.close();
});

test("an expired shot URL is re-read once", async () => {
  let reads = 0;
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => (reads++, reviewAnswer({ shots: { cccccccccccccccc: { file: 9, url: `/api/media/9/original?n=${reads}` } } })),
    "GET /api/media/9/original": (_i, url) => (url.endsWith("n=1") ? { status: 403 } : { status: 200 }),
  });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  const blob = await store.shotBlob("cccccccccccccccc");
  assert.ok(blob instanceof Blob);
  assert.equal(reads, 2);
  store.close();
});

test("a file's kind for the viewers: the worker's kind, else its MIME type", () => {
  assert.equal(mediaKind({ kind: "video", mime: "application/octet-stream" }), "video");
  assert.equal(mediaKind({ kind: null, mime: "image/png" }), "image");
  assert.equal(mediaKind({ mime: "video/mp4" }), "video");
  assert.equal(mediaKind({ kind: "other", mime: "application/pdf" }), null);
  // 3D by extension (ADR-0040), whatever the worker or the browser called it.
  assert.equal(mediaKind({ kind: "other", mime: "model/gltf-binary", name: "Hero.GLB" }), "model3d");
  assert.equal(mediaKind({ kind: null, mime: "application/octet-stream", name: "a.glb" }), "model3d");
  assert.equal(mediaKind({ kind: "other", mime: "application/octet-stream", name: "glb" }), null);
  for (const name of ["car.zip", "a.stl", "a.PLY", "a.obj", "a.fbx", "a.usd", "a.usda", "a.usdc", "a.usdz", "a.splat", "a.spz", "a.ksplat", "a.sog"]) {
    assert.equal(mediaKind({ kind: "other", mime: "application/octet-stream", name }), "model3d", name);
  }
  // A self-contained .gltf (data: buffers and images) opens; sibling files are a later step (ADR-0040).
  assert.equal(mediaKind({ kind: "other", mime: "model/gltf+json", name: "a.gltf" }), "model3d");
});

test("the annotator's load right after the screen's read sends no second request", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer() });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.refresh(AID);
  await store.loadRows("asset", AID);
  assert.equal(fetch.calls.length, 1);
  store.close();
});

test("signed URLs are re-read only while a screen shows the review", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer() });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.refresh(AID);
  /** @type {any} */
  const internal = store;
  await store.loadRows("asset", AID);
  await store.refresh(AID);
  store.release(AID);
  // After release a read (a replayed write) arms no timer: the test ends without one pending.
  await store.refresh(AID);
  assert.equal(typeof internal.release, "function");
  store.close();
});

test("can() follows the server's caps once the review is read (ADR-0039)", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer({ caps: ["view", "noteState"] }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  assert.equal(store.can(AID, "write"), true);
  await store.refresh(AID);
  assert.equal(store.can(AID, "noteState"), true);
  assert.equal(store.can(AID, "write"), false);
  assert.equal(store.can(AID, "reviewState"), false);
  store.close();
});

test("a fresh refresh reads again after a read already on the way", async () => {
  let n = 0;
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer({ caps: n++ === 0 ? ["view", "write"] : ["view"] }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  const first = store.refresh(AID);
  const again = store.refresh(AID, { fresh: true });
  await Promise.all([first, again]);
  assert.equal(n, 2);
  assert.equal(store.can(AID, "write"), false);
  store.close();
});

test("a package's download name is the media file's, with .srev (ADR-0041)", () => {
  const tg = { type: "version", id: 7, field: "media" };
  assert.equal(srevName("shot010_v003.mov", tg), "shot010_v003.srev");
  assert.equal(srevName("C:\\work\\a.b.png", tg), "a.b.srev");
  assert.equal(srevName("noext", tg), "noext.srev");
  assert.equal(srevName("", tg), "version-7-media.srev");
  assert.equal(srevName(null, tg), "version-7-media.srev");
  assert.ok(isReviewFile("A.SREV") && isReviewFile("old.sightreview"));
  assert.ok(!isReviewFile("a.srev.png") && !isReviewFile("a.json"));
});

test("a .srev is UTF-8 JSON with a BOM accepted; anything else is not a package", () => {
  const enc = (/** @type {string} */ x) => new TextEncoder().encode(x);
  assert.deepEqual(parseSrev(enc("\uFEFF{\"format\":\"sight-review\"}")), { format: "sight-review" });
  assert.equal(parseSrev(enc("[1]")), null);
  assert.equal(parseSrev(enc("not json")), null);
  assert.equal(parseSrev(new Uint8Array([0xff, 0xfe, 0x7b])), null);
});

test("exportReview offers the package only: read from the server, saved under the media's name", async () => {
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => reviewAnswer({ file: { ...reviewAnswer().body.file, name: "shot_v002.mov" } }),
    [`GET ${BASE}/export`]: () => ({ body: { format: "sight-review" } }),
  });
  /** @type {{ blob: Blob, name: string }[]} */
  const saved = [];
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage(), save: (blob, name) => saved.push({ blob, name }) });
  await store.loadRows("asset", AID);
  assert.deepEqual(await store.exportReview("package", { asset_id: AID }), { name: "shot_v002.srev" });
  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.name, "shot_v002.srev");
  assert.equal(fetch.calls.at(-1)?.url, `${BASE}/export`);
  assert.deepEqual(store.exportKinds, ["package"], "the annotator offers only the package (Sight 0.151.0)");
  for (const kind of ["pdf", "html", "zip"]) await assert.rejects(store.exportReview(kind, { asset_id: AID }));
  assert.equal(saved.length, 1);
  store.close();
});

test("a refused export throws and saves nothing", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer(), [`GET ${BASE}/export`]: () => ({ status: 404 }) });
  let saves = 0;
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage(), save: () => saves++ });
  await store.loadRows("asset", AID);
  await assert.rejects(store.exportReview("package", { asset_id: AID }));
  assert.equal(saves, 0);
  store.close();
});

const pkgBytes = (/** @type {any} */ pkg) => new TextEncoder().encode("\uFEFF" + JSON.stringify(pkg)).buffer;

test("importReview posts the package, reads the review again, and answers in Sight's shape", async () => {
  let reads = 0;
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => (reads++, reviewAnswer()),
    [`POST ${BASE}/import`]: () => ({ body: { changed: [], stats: { added: 2, updated: 1, deleted: 0, unchanged: 3 }, seq: 50, shotsAdded: 1, shotsSkipped: 0 } }),
  });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage(), now: () => 12345 });
  await store.loadRows("asset", AID);
  const pkg = { format: "sight-review", version: 1, author: "Kim", asset: {}, annotations: [] };
  const res = await store.importReview(pkgBytes(pkg), null);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, asset_id: AID, added: 2, updated: 1, deleted: 0, author: "Kim", deleted_here: 0, at: 12345 });
  const post = fetch.calls.find((c) => c.method === "POST");
  assert.deepEqual(post?.body, pkg, "the BOM is gone, the JSON is the file's");
  assert.equal(reads, 2, "read again after the import");
  store.close();
});

test("a one-clip bundle's author is its clip's", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer(), [`POST ${BASE}/import`]: () => ({ body: { stats: { added: 1 } } }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  const res = await store.importReview(pkgBytes({ format: "sight-review-bundle", version: 1, author: "Lead", packages: [{ author: "Kim" }] }));
  assert.equal((await res.json()).author, "Kim");
  store.close();
});

test("an import that is not a package, too large, or refused answers a detail and never a 404", async () => {
  let status = 403;
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer(), [`POST ${BASE}/import`]: () => ({ status, body: { error: { message: "this review file was made by a newer Sight" } } }) });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.loadRows("asset", AID);
  const posts = () => fetch.calls.filter((c) => c.method === "POST").length;

  let res = await store.importReview(new TextEncoder().encode("hello").buffer);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).detail, "review.import.notSrev");
  res = await store.importReview(new ArrayBuffer(MAX_IMPORT_BYTES + 1));
  assert.equal(res.status, 413);
  assert.equal(posts(), 0, "nothing sent for a file refused here");

  const ok = pkgBytes({ format: "sight-review" });
  res = await store.importReview(ok);
  assert.deepEqual([res.status, (await res.json()).detail], [403, "review.import.forbidden"]);
  status = 404;
  res = await store.importReview(ok);
  assert.equal(res.status, 403, "a 404 would read as 'media not in the library' to the annotator");
  status = 400;
  res = await store.importReview(ok);
  assert.deepEqual([res.status, (await res.json()).detail], [400, "this review file was made by a newer Sight"]);
  status = 401;
  res = await store.importReview(ok);
  assert.equal(res.status, 503);
  res = await store.importReview(ok, { restore: true });
  assert.equal(res.status, 400);
  store.close();
});

test("a screening item read ahead opens from that copy; fresh reads always go out (ADR-0043)", async () => {
  const fetch = fakeFetch({ [`GET ${BASE}`]: () => reviewAnswer() });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await store.refresh(AID);
  await store.refresh(AID, { recent: 60_000 });
  assert.equal(fetch.calls.length, 1);
  await store.refresh(AID, { recent: 60_000, fresh: true });
  assert.equal(fetch.calls.length, 2);
  // Never read: `recent` reads it.
  const other = createCorelineStore({ userId: 1, fetch, storage: memoryStorage() });
  await other.refresh(AID, { recent: 60_000 });
  assert.equal(fetch.calls.length, 3);
  store.close();
  other.close();
});

test("peekRows reads another review's rows without making it the open one (ADR-0111)", async () => {
  const OTHER = "version/8/media";
  const fetch = fakeFetch({
    [`GET ${BASE}`]: () => reviewAnswer(),
    ["GET /api/review/version/8/media"]: () => reviewAnswer({ target: { type: "version", id: 8, field: "media" }, rows: [note("dddddddddddddddd")] }),
    [`GET ${BASE}/export`]: () => ({ body: { format: "sight-review" } }),
  });
  const store = createCorelineStore({ userId: 1, fetch, storage: memoryStorage(), save: () => {} });
  await store.loadRows("asset", AID);
  const rows = await store.peekRows("asset", OTHER);
  assert.deepEqual(rows.map((r) => [r.id, r.target_asset_id]), [["dddddddddddddddd", OTHER]]);
  assert.deepEqual(await store.peekRows("board", OTHER), []);
  // The open review is still the first one: shots and exports go there.
  await store.exportReview("package");
  assert.equal(fetch.calls.at(-1)?.url, `${BASE}/export`);
  // Read just now: a second peek asks nothing.
  const asked = fetch.calls.length;
  await store.peekRows("asset", OTHER);
  assert.equal(fetch.calls.length, asked);
  store.close();
});
