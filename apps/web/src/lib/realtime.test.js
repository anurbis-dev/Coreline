import { test } from "node:test";
import assert from "node:assert/strict";
import { realtime } from "./realtime.js";

test("review messages reach their subscription and keep its position for the next subscribe", () => {
  /** @type {any[]} */
  const got = [];
  /** @type {any[]} */
  const sent = [];
  realtime.connect = () => {};
  realtime.send = (/** @type {any} */ m) => void sent.push(m);
  const stop = realtime.subscribeReview({ type: "version", id: 7, field: "media" }, 41, (m) => got.push(m));
  const sub = [...realtime.reviews.keys()][0];
  realtime.receive({ t: "hello", unread: 0 });
  assert.deepEqual(sent.find((m) => m.t === "review_sub"), { t: "review_sub", sub, type: "version", id: 7, field: "media", since: 41 });
  realtime.receive({ t: "review_delta", sub, seq: 45, rows: [{ id: "a" }], shots: {} });
  realtime.receive({ t: "review_delta", sub: "r999", seq: 46, rows: [], shots: {} });
  assert.equal(got.length, 1);
  assert.equal(got[0].seq, 45);
  // A reload notice re-subscribes from the last position.
  sent.length = 0;
  realtime.receive({ t: "reload", sub, reason: "permissions changed" });
  assert.equal(got.at(-1).t, "reload");
  assert.equal(sent[0].since, 45);
  realtime.receive({ t: "error", sub, message: "not found" });
  assert.deepEqual(got.at(-1), { t: "error", message: "not found" });
  stop();
  assert.equal(realtime.reviews.size, 0);
  clearInterval(realtime.pinger);
});

test("a watched view asked again re-sends its subscription from the last change received", () => {
  /** @type {any[]} */
  const sent = [];
  realtime.connect = () => {};
  realtime.send = (/** @type {any} */ m) => void sent.push(m);
  const watched = realtime.watch({ type: "task" }, () => {});
  const sub = [...realtime.subs.keys()].at(-1);
  realtime.receive({ t: "hello", unread: 0 });
  sent.length = 0;
  watched.resend();
  assert.equal(sent.length, 0, "nothing to ask again before the first id list");
  realtime.receive({ t: "view", sub, seq: 10, ids: [1] });
  realtime.receive({ t: "delta", seq: 12, changes: [] });
  watched.resend();
  assert.deepEqual(sent, [{ t: "sub", sub, type: "task", since: 12 }]);
  watched.stop();
  assert.equal(realtime.subs.has(/** @type {string} */ (sub)), false);
  clearInterval(realtime.pinger);
});

test("a view subscribed from stored records sends since, is told which since its id list answers, and its catch-up end", () => {
  /** @type {any[]} */
  const sent = [];
  /** @type {any[]} */
  const got = [];
  realtime.connect = () => {};
  realtime.send = (/** @type {any} */ m) => void sent.push(m);
  const watched = realtime.watch({ type: "shot" }, (m) => got.push(m), 30);
  const sub = /** @type {string} */ ([...realtime.subs.keys()].at(-1));
  assert.equal(watched.seq(), 30);
  realtime.receive({ t: "hello", seq: 100, unread: 0 });
  assert.deepEqual(sent.filter((m) => m.sub === sub).at(-1), { t: "sub", sub, type: "shot", since: 30 });
  realtime.receive({ t: "view", sub, seq: 100, ids: [1] });
  assert.deepEqual(got.at(-1), { t: "view", seq: 100, ids: [1], since: 30, types: null });
  realtime.receive({ t: "caught_up", sub, seq: 100 });
  assert.deepEqual(got.at(-1), { t: "caught_up" });
  realtime.receive({ t: "reload", sub, code: "catch_up", reason: "x" });
  assert.deepEqual(got.at(-1), { t: "reload", code: "catch_up" });
  realtime.receive({ t: "view", sub, seq: 101, ids: [1] });
  assert.equal(got.at(-1).since, null, "subscribed again without since");
  realtime.receive({ t: "reload", sub, code: "something new", reason: "x" });
  assert.deepEqual(got.at(-1), { t: "reload", code: "access" }, "an unknown code counts as access");
  watched.stop();
  clearInterval(realtime.pinger);
});

test("a view ahead of the server's journal (database restored) starts again from nothing", () => {
  /** @type {any[]} */
  const sent = [];
  /** @type {any[]} */
  const got = [];
  realtime.connect = () => {};
  realtime.send = (/** @type {any} */ m) => void sent.push(m);
  const watched = realtime.watch({ type: "asset" }, (m) => got.push(m), 500);
  const sub = /** @type {string} */ ([...realtime.subs.keys()].at(-1));
  realtime.receive({ t: "hello", seq: 400, head: 600, unread: 0 });
  assert.deepEqual(got, [], "a server whose pump is behind its journal is not a database that went back");
  realtime.receive({ t: "hello", seq: 200, head: 200, unread: 0 });
  assert.deepEqual(got, [{ t: "reload", code: "access" }]);
  assert.deepEqual(sent.filter((m) => m.sub === sub).at(-1), { t: "sub", sub, type: "asset" });
  watched.stop();
  clearInterval(realtime.pinger);
});

test("a view waiting for its id list keeps its seq, so a reconnect meanwhile asks from the records it holds", () => {
  /** @type {any[]} */
  const sent = [];
  realtime.connect = () => {};
  realtime.send = (/** @type {any} */ m) => void sent.push(m);
  const watched = realtime.watch({ type: "step" }, () => {}, 70);
  const sub = /** @type {string} */ ([...realtime.subs.keys()].at(-1));
  realtime.receive({ t: "hello", seq: 100, unread: 0 });
  realtime.receive({ t: "delta", seq: 105, changes: [] });
  realtime.receive({ t: "seq", seq: 106 });
  assert.equal(watched.seq(), 70);
  realtime.receive({ t: "hello", seq: 106, unread: 0 });
  assert.deepEqual(sent.filter((m) => m.sub === sub).at(-1), { t: "sub", sub, type: "step", since: 70 });
  realtime.receive({ t: "view", sub, seq: 106, ids: [] });
  realtime.receive({ t: "seq", seq: 107 });
  assert.equal(watched.seq(), 107);
  watched.stop();
  clearInterval(realtime.pinger);
});

test("aggregates_stale reaches its subscription, which asked for it (ADR-0048)", () => {
  /** @type {any[]} */
  const got = [];
  /** @type {any[]} */
  const sent = [];
  realtime.connect = () => {};
  realtime.send = (/** @type {any} */ m) => void sent.push(m);
  const stop = realtime.subscribe({ type: "task", filter: { field: "id", op: "is", value: 0 }, aggregates: { paths: ["entity:shot.sequence"] } }, (m) => got.push(m));
  const sub = [...realtime.subs.keys()].at(-1);
  realtime.receive({ t: "hello", unread: 0 });
  assert.deepEqual(sent.find((m) => m.t === "sub" && m.sub === sub)?.aggregates, { paths: ["entity:shot.sequence"] });
  realtime.receive({ t: "aggregates_stale", sub });
  realtime.receive({ t: "aggregates_stale", sub: "v9999" });
  assert.deepEqual(got.filter((m) => m.t === "aggregates_stale"), [{ t: "aggregates_stale" }]);
  stop();
  clearInterval(realtime.pinger);
});
