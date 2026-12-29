// The scrub sound's store calls (ADR-0116) for Sight's scrub audio (vendor/sight/viewers/scrub-audio.js), which asks
// `store.video.scrubAudio` for three things, each answered with a fetch Response:
//
//   status(id) / start(id)     JSON { state, sr, duration, rev }: "ready", "silent" (no sound track), "failed", or
//                              "working" / "none" while a server makes it (Sight's own server encodes on demand)
//   range(id, rev, b0, b1)     bytes b0..b1 of the clip's mono 16-bit PCM (206 with Content-Range, or 200 from 0)
//
// Coreline's media worker makes the PCM with the other renditions (`scrub_audio`), so status and start answer at once
// from the file the screen already read, and range reads the signed rendition URL with a byte range. A file without
// one is "silent" when its web version says it has no sound, else "failed" (processed before scrub sound existed, or
// the worker could not make it): there is nothing to start from the browser.

/** The sample rate the worker writes (apps/worker SCRUB_AUDIO), used when a rendition does not say. */
export const SCRUB_AUDIO_RATE = 16000;

/**
 * Sight's scrub sound state for a file as the API describes it (`FileService.describe`).
 * @param {any} file
 * @returns {{ state: "ready", sr: number, duration: number, rev: string } | { state: "silent" | "failed" }}
 */
export function scrubAudioState(file) {
  const url = String(file?.urls?.scrub_audio ?? "");
  if (url) {
    const info = file?.renditions?.scrub_audio ?? {};
    const sr = Number(info.sampleRate);
    return { state: "ready", sr: sr > 0 ? sr : SCRUB_AUDIO_RATE, duration: Number(file?.duration) || 0, rev: String(file?.processedAt ?? "") };
  }
  return { state: file?.renditions?.web?.audio === false ? "silent" : "failed" };
}

/**
 * `store.video.scrubAudio` for Sight's scrub audio.
 * @param {(id: string) => any} fileOf the file on screen for Sight's asset id, as the API describes it (null if none)
 * @param {{
 *   fetch?: (input: string, init?: RequestInit) => Promise<Response>,
 *   refresh?: (id: string) => Promise<unknown>,
 * }} [options] refresh: read new signed URLs (an expired link answers 403); then the range is asked once more
 */
export function scrubAudioStore(fileOf, options = {}) {
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const json = (/** @type {unknown} */ body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const answer = async (/** @type {string} */ id) => json(scrubAudioState(fileOf(id)));
  return {
    status: answer,
    start: answer,
    /**
     * @param {string} id @param {string} _rev @param {number} b0 @param {number} b1
     * @returns {Promise<Response>}
     */
    async range(id, _rev, b0, b1) {
      const get = () => {
        const url = String(fileOf(id)?.urls?.scrub_audio ?? "");
        // No rendition (any more): Sight forgets what it had and asks the status again.
        if (!url) return Promise.resolve(new Response(null, { status: 404 }));
        return doFetch(url, { headers: { range: `bytes=${Math.max(0, Math.floor(b0))}-${Math.max(0, Math.floor(b1))}` } });
      };
      let res = await get();
      if (res.status === 403 && options.refresh) {
        await options.refresh(id).catch(() => {});
        res = await get();
      }
      return res;
    },
  };
}
