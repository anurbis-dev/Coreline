# ADR-0107: Scrub copy for smooth scrubbing

- Status: accepted
- Date: 2026-12-28

## Context

Dragging a timeline on the review screen, the screening and the version compare (ADR-0038, ADR-0043) should show a picture for every pointer position. The owner expected this to come from the vendored Sight player, which has "a RAM cache, a video bar with scrub audio" (ADR-0037, R0b-2).

Reading Sight's modules showed three separate parts, each with a server side in Sight's own Python server:

- **The RAM window** (`viewers/video-cache.js`, `store.video.focus / cache / release`): Sight's server keeps a sliding window of the file in RAM around the playhead and reports the cached byte runs for the green strip. The `<video>` element streams the file through that window. Sight's own note: RAM "does not change" how fast a long-GOP clip seeks, because each seek decodes from the keyframe before it.
- **The scrub copy** (`viewers/video.js` `loadScrubCopy`, `compare.js` `ensureScrubs`): a short-GOP proxy (a keyframe every 4 frames). While a drag runs, the player seeks only the proxy (~2 ms a seek), shown over the full file with the same geometry, and seeks the full file once when the drag ends. This is what makes a drag smooth. It is asked for through `store.convertForPlayback(id, onProgress, alive, "scrub")` and played from `store.video.scrubUrl(id)`.
- **Scrub sound** (`viewers/scrub-audio.js`, `store.video.scrubAudio`): a mono PCM of the clip from the server, played in slices through Web Audio during a drag.

Coreline's host turned all three off: `ui/sight-player.js` answered `convertForPlayback` with `{ ok: false }` and `scrubUrl` with `""`, and the review store had no `convertForPlayback` or `video`, so compare skipped its proxies too. The player sought the signed `web` rendition (H.264 with a keyframe every second, ADR-0072).

Measured in headless Chromium against a local server (a 30 s 1080p25 clip, 121 pointer positions over about 4 s on the video bar): the review screen and the screening presented 75 and 70 frames (about 60 % of the positions, about 20 frames a second); compare presented 66 and 61 frames on its two lanes. Byte ranges and cache headers were not the problem: the media route answers ranges (206) with `private, max-age=3600`, and no request went out during a drag, as the browser already held the file.

## Options considered

1. **A server RAM window like Sight's.** The server would hold file bytes in memory per viewer and track playheads. Cost: memory per viewer on the server, and a storage-specific read path (object storages serve bytes directly, ADR-0024). Gain: none for seeking. The browser's media cache and the HTTP cache already hold the bytes, and seeking is limited by decoding, not by I/O.
2. **A scrub copy made on demand** (Sight's way: the server encodes when the player asks, with progress). The first drag on a file would wait for an encode, and the web server would run ffmpeg, which Coreline keeps in the media worker.
3. **A scrub copy made by the media worker with the other renditions.** Every video gets it at upload. `convertForPlayback(…, "scrub")` answers at once from the file's rendition list.

## Decision

Option 3.

- **The rendition.** The media worker makes `scrub_copy` beside `web`, `poster` and the sprite (`scrub`) for every video: H.264 High, at most 960 × 540 in either orientation (never upscaled), a keyframe every 4 frames (`-g 4 -keyint_min 4 -sc_threshold 0`), no B-frames, CRF 26, `veryfast`, no audio, fast start. The colour handling is the web version's (BT.709, or a wide-colour source's own tags, ADR-0072). The parameters are fixed in code. The copy is a seeking aid, not a delivery quality, so there is no setting. The rendition kind is a new value in `renditions.kind`, which has no check constraint, so there is no migration.
- **The URL.** `FileService.describe` already lists a signed URL for every rendition, so `urls.scrub_copy` reaches the review read and the client site's file read through the same permission checks as `urls.web`. A file without a copy (a video processed earlier) has no such URL.
- **The host.** The review store gets `convertForPlayback(aid, _, _, kind)`, which answers `{ ok: true }` for `"scrub"` when the file has a copy and `{ ok: false }` otherwise, and `video: { scrubUrl }`. It has no `focus`, `cache`, `release` or `scrubAudio`, so Sight skips the RAM window and scrub sound, as before. `ui/sight-player.js` gets the same two hooks (`scrubCopyHooks`) for the review screen, the screening and the client site's player. Compare reads them from the store. A `.view-scrub` rule in `app.css` puts the copy over the video (Sight's own CSS for it lives in its `index.html`, which is not vendored).
- **No RAM window and no scrub sound.** Both need a server side that Coreline does not build now. The RAM window would not make seeking faster (see above). Scrub sound is a possible later step: a `scrub_audio` PCM rendition from the worker, plus `store.video.scrubAudio` (done in ADR-0116).
- **CLI.** No new command. `coreline files show ID` shows the new URL. `coreline files regenerate ID... | --project P | --before DATE` makes copies for videos uploaded earlier.

## Consequences

- Measured after the change, under the same conditions: the review screen and the screening presented 121–122 frames for 121 positions (119–120 of them from the copy). Compare presented 120 frames on each lane. Each drag made one request per copy, a cache hit after the first. The results were the same with a 40 ms, 50 Mbit/s network and on an iPhone 13 profile. The copy sits exactly over the video, desktop and phone.
- Storage: a copy is about 15 % of the web version for camera-like footage (3.3 MB beside 23.6 MB for the 30 s 1080p test clip), and about 60 % for a near-static picture. Worker time per video grows by the extra encode at 960 px.
- Videos uploaded before this change scrub as before (no copy) until their renditions are regenerated.
- When the drag ends, the full file is sought once and replaces the copy. The copy's frame times can differ by a fraction of a frame, so the hand-over can shift by that much (Sight's note).
