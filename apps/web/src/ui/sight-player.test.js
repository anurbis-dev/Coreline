import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtTime, scrubCopyHooks } from "./sight-player.js";

test("scrub copy hooks (ADR-0107): ready at once when the file has one, never a playback conversion", async () => {
  const urls = new Map([["a", "/api/media/1/scrub_copy?sig=x"]]);
  const hooks = scrubCopyHooks((id) => urls.get(id) ?? "");
  assert.equal(hooks.scrubUrl("a"), "/api/media/1/scrub_copy?sig=x");
  assert.deepEqual(await hooks.convertForPlayback("a", null, () => true, "scrub"), { ok: true });
  assert.equal((await hooks.convertForPlayback("a", null, () => true)).ok, false);
  assert.equal((await hooks.convertForPlayback("b", null, () => true, "scrub")).ok, false);
  assert.equal(hooks.scrubUrl("b"), "");
});

test("scrub copy hooks without a source: no copy, as before", async () => {
  const hooks = scrubCopyHooks(undefined);
  assert.equal(hooks.scrubUrl("a"), "");
  assert.equal((await hooks.convertForPlayback("a", null, () => true, "scrub")).ok, false);
});

test("times read m:ss.t, rounded by tenths", () => {
  assert.equal(fmtTime(0), "0:00.0");
  assert.equal(fmtTime(59.96), "1:00.0");
  assert.equal(fmtTime(-1), "0:00.0");
});

test("the scrub sound hooks (ADR-0116): the bar's own when the store has video.scrubAudio, silent otherwise", async () => {
  const { sightVideoHooks } = await import("./sight-player.js");
  const frame = (/** @type {any} */ store) =>
    sightVideoHooks({ ctl: () => null, annot: {}, store: { fps: async () => 24, ...store }, asset: { id: "a" }, mediaUrl: () => "/w", t: () => undefined });
  const heard = frame({ video: { scrubAudio: { status: async () => new Response("{}"), start: async () => new Response("{}"), range: async () => new Response(null) } } });
  assert.equal(heard.hooks.scrubPrepare, heard.vbar.scrubPrepare);
  assert.equal(heard.hooks.scrubHear, heard.vbar.scrubHear);
  assert.equal(heard.hooks.scrubSilence, heard.vbar.scrubSilence);
  const silent = frame({});
  assert.notEqual(silent.hooks.scrubHear, silent.vbar.scrubHear);
  assert.equal(silent.hooks.scrubHear("a", 1), undefined);
});
