import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubAudioState, scrubAudioStore, SCRUB_AUDIO_RATE } from "./scrub-audio.js";
import { createScrubAudio } from "../vendor/sight/viewers/scrub-audio.js";

const URL_A = "/api/media/7/scrub_audio?exp=1&sig=a";
const withSound = { duration: 4, processedAt: "p1", urls: { web: "/w", scrub_audio: URL_A }, renditions: { web: { audio: true }, scrub_audio: { sampleRate: 16000, channels: 1, format: "s16le", samples: 64000 } } };

test("the state Sight reads: ready with the rendition's rate, silent without a sound track, else failed", () => {
  assert.deepEqual(scrubAudioState(withSound), { state: "ready", sr: 16000, duration: 4, rev: "p1" });
  assert.equal(scrubAudioState({ urls: { scrub_audio: URL_A } }).sr, SCRUB_AUDIO_RATE, "a rendition without a rate: the worker's");
  assert.deepEqual(scrubAudioState({ urls: { web: "/w" }, renditions: { web: { audio: false } } }), { state: "silent" });
  // Processed before scrub sound existed, or the worker could not make it: nothing to start from the browser.
  assert.deepEqual(scrubAudioState({ urls: { web: "/w" }, renditions: { web: {} } }), { state: "failed" });
  assert.deepEqual(scrubAudioState({ urls: { web: "/w" }, renditions: { web: { audio: true, scrubAudioError: "x" } } }), { state: "failed" });
  assert.deepEqual(scrubAudioState(null), { state: "failed" });
});

test("status and start answer at once as Responses; range asks the signed URL for the bytes, 404 once it is gone", async () => {
  /** @type {any[]} */
  const calls = [];
  let file = /** @type {any} */ (withSound);
  const store = scrubAudioStore(() => file, { fetch: async (url, init) => (calls.push({ url, init }), new Response(new Uint8Array(8), { status: 206, headers: { "content-range": "bytes 0-7/128000" } })) });
  assert.deepEqual(await (await store.status("a")).json(), { state: "ready", sr: 16000, duration: 4, rev: "p1" });
  assert.deepEqual(await (await store.start("a")).json(), { state: "ready", sr: 16000, duration: 4, rev: "p1" });
  assert.equal(calls.length, 0, "no request for the status");
  const r = await store.range("a", "p1", 32000, 1567999);
  assert.equal(r.status, 206);
  assert.deepEqual(calls, [{ url: URL_A, init: { headers: { range: "bytes=32000-1567999" } } }]);
  file = { urls: { web: "/w" } };
  assert.equal((await store.range("a", "p1", 0, 9)).status, 404);
  assert.equal(calls.length, 1);
});

test("an expired link: new URLs once, then the range again; a second 403 is Sight's to drop", async () => {
  let file = /** @type {any} */ ({ ...withSound, urls: { scrub_audio: "/old" } });
  const seen = /** @type {string[]} */ ([]);
  const store = scrubAudioStore(() => file, {
    fetch: async (url) => (seen.push(url), new Response(null, { status: url === "/old" ? 403 : 206 })),
    refresh: async () => {
      file = { ...withSound, urls: { scrub_audio: "/new" } };
    },
  });
  assert.equal((await store.range("a", "", 0, 9)).status, 206);
  assert.deepEqual(seen, ["/old", "/new"]);
});

/** A Web Audio stand-in that records the buffers Sight fills. */
function fakeAudio() {
  /** @type {{ rate: number, data: Float32Array }[]} */
  const buffers = [];
  class Ctx {
    state = "running";
    currentTime = 0;
    destination = {};
    createGain() {
      return { gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} };
    }
    /** @param {number} _ch @param {number} n @param {number} rate */
    createBuffer(_ch, n, rate) {
      const data = new Float32Array(n);
      buffers.push({ rate, data });
      return { getChannelData: () => data };
    }
    createBufferSource() {
      return { connect() {}, start() {}, stop() {}, buffer: null, onended: null };
    }
    resume() {}
  }
  return { Ctx, buffers };
}

test("Sight's scrub audio plays the rendition through the store: a drag fills a buffer at 16 kHz from the right samples", async () => {
  const { Ctx, buffers } = fakeAudio();
  const g = /** @type {any} */ (globalThis);
  const had = g.window;
  g.window = { AudioContext: Ctx };
  try {
    // 4 s of PCM where sample n is n % 30000: the bytes Sight asks for show in the buffer.
    const pcm = Int16Array.from({ length: 64000 }, (_, i) => i % 30000);
    const bytes = new Uint8Array(pcm.buffer);
    /** @type {string[]} */
    const ranges = [];
    const store = {
      video: {
        scrubAudio: scrubAudioStore(() => withSound, {
          fetch: async (_url, init) => {
            const range = /** @type {any} */ (init).headers.range;
            ranges.push(range);
            const [, a, b] = /bytes=(\d+)-(\d+)/.exec(range) ?? [];
            const end = Math.min(Number(b), bytes.length - 1);
            return new Response(bytes.slice(Number(a), end + 1), { status: 206, headers: { "content-range": `bytes ${a}-${end}/${bytes.length}` } });
          },
        }),
      },
    };
    const ctl = { scrubbing: true, scrubT: 2 };
    let vol = 0.5;
    let muted = false;
    const sa = createScrubAudio({ ctl: () => ctl, store, flash: () => {}, t: () => undefined, sound: () => ({ vol, muted, scrub: true }), muted: () => muted || vol < 0.02 });
    sa.scrubHear("a", 2);
    for (let i = 0; i < 50 && !buffers.length; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0], `bytes=0-${48 * 16000 * 2 - 1}`, "Sight's 48 s window from the start");
    assert.equal(buffers.length, 1, "a slice was played");
    assert.equal(buffers[0]?.rate, 16000);
    // The slice starts at 2 s: sample 32000 is 2000 % 30000 → 2000 / 32768 (after the short fade-in).
    const first = buffers[0]?.data ?? new Float32Array();
    assert.ok(Math.abs(first[200] - (32200 % 30000) / 32768) < 1e-6);
    // Muted: no new slice.
    muted = true;
    sa.scrubSilence();
    sa.scrubHear("a", 3);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(buffers.length, 1);
    sa.scrubAudioStop();
  } finally {
    g.window = had;
  }
});
