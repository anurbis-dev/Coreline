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
