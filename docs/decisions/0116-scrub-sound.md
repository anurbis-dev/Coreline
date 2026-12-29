# ADR-0116: Scrub sound

- Status: accepted
- Date: 2026-12-28

## Context

ADR-0107 gave Sight's player a scrub copy, so a drag shows a picture for every position. Sight can also play sound during a drag (`viewers/scrub-audio.js`). The sound is off by default. A person turns it on from the video bar's sound button (right-click, or a long press on a touch screen), and the choice is kept in `localStorage["sight.vsnd"]`. Coreline gave it nothing: the review store had no `video.scrubAudio`, and `ui/sight-player.js` replaced `scrubPrepare / scrubHear / scrubSilence` with empty functions.

Reading `scrub-audio.js` gives the contract. Every call returns a fetch `Response`:

- `store.video.scrubAudio.status(id)` and `start(id)`: JSON `{ state, sr, duration, rev }`. `state` is `ready`, `silent` (no sound track), `failed`, or `working` / `none` while a server makes it. Sight's own server encodes the PCM on demand when `start` is called.
- `store.video.scrubAudio.range(id, rev, b0, b1)`: bytes `b0..b1` of the clip's PCM, as 206 with `Content-Range` or 200 from byte 0. A 404 means "gone": Sight forgets the PCM and asks for the status again.
- The PCM has no header. It is 16-bit little-endian mono (read as `Int16Array`). Byte `2·n` is sample `n`, and sample 0 is time 0 of the clip. The sample rate is whatever `status` reports as `sr` (22050 Hz if it reports none). Sight reads a 48 s window around the playhead, starting 12 s before it, and plays slices of up to 0.4 s through Web Audio. A gain node follows the bar's volume and mute.

Compare (`compare.js`) has no scrub sound path in Sight: it never calls `scrubAudio`.

## Options considered

1. **PCM made on demand by the server**, as in Sight. The web server would run ffmpeg, which Coreline keeps in the media worker (the same reason ADR-0107 rejected on-demand scrub copies). The first drag would also wait for the encode.
2. **A WAV or compressed rendition decoded in the browser.** Sight reads raw samples by byte offset, so a header shifts every sample, and a compressed format cannot be read by range. Sight would need a change.
3. **A raw PCM rendition made by the media worker with the other renditions**, served through the existing signed media URL. `status` answers at once from the file the screen already read.

## Decision

Option 3.

- **The rendition.** For a video with an audio track, the worker makes `scrub_audio`: the first audio stream as headerless `s16le`, mono, 16 kHz (`-map 0:a:0 -ac 1 -ar 16000 -c:a pcm_s16le -f s16le`). Silence is padded at the start (`aresample=async=1:first_pts=0`), so when the sound starts after the picture, the samples still line up with the player's clock. 16 kHz is enough to recognise speech and effects at drag speed, and it costs 32 KB a second: about 1.9 MB a minute, or 1.5 MB for one 48 s window. The rendition's `extra` records `{ sampleRate, channels, format, samples }`, and the player reads the rate from there. The parameters are fixed in code (`SCRUB_AUDIO` in `apps/worker/src/media.ts`), as for the scrub copy. A silent video gets no rendition. `renditions.kind` has no check constraint, so there is no migration.
- **Optional, and failures are recorded.** If the scrub sound cannot be made, the file is not failed. Its other renditions are stored, it is marked ready, and the reason is logged and written on the web version's record as `extra.scrubAudioError`, which `coreline files show ID` prints under `renditions.web`. The web version's record also says `audio: true | false`. A player can then tell a silent video apart from one whose sound was not made.
- **Permissions.** `FileService.describe` already lists a signed URL for every rendition. `urls.scrub_audio` reaches the review read and the client site's file read through the same checks as `urls.web`.
- **Served from this server, also with object storage.** For object storages the media route normally redirects to the storage's signed URL (ADR-0024). The scrub sound is the exception: Sight reads it with `fetch()`, and a cross-origin redirect would put that read under the bucket's CORS rules (`<video>` and `<img>` are not subject to them). The route therefore always sends `scrub_audio` itself, with byte ranges (`sendRange`).
- **The host.** `lib/scrub-audio.js` has `scrubAudioStore(fileOf, { fetch, refresh })`. `status` and `start` return `ready` with `sr`, `duration` and `rev` (the file's `processedAt`) when the file has the rendition. They return `silent` when the web version says it has no sound, and `failed` otherwise (a video processed before this change, or the sound could not be made). There is nothing to start from the browser. `range` reads the signed URL with a `Range` header. On a 403 (an expired link) it reads new signed URLs once and asks again. The review store (review screen and screening) and the client site's player provide it as `store.video.scrubAudio`. `sightVideoHooks` gives the video module the bar's own `scrubPrepare / scrubHear / scrubSilence` when the store has `video.scrubAudio`, and empty functions otherwise. The bar's cleanup also stops the sound. Volume and mute are the bar's own (`sight.vsnd`, shared with playback), so no new setting or UI string is needed. Sight's strings (`sight.vbar.scrubOn`, …) are already in both catalogs.
- **Compare gets no sound.** Sight's compare has no scrub sound path, and vendored files are not edited. Sight would need, in `compare.js`, to create `createScrubAudio` (as `video-bar.js` does) and, during a timeline drag, call `scrubHear(id, t)` for one lane (the top or active layer) and `scrubSilence()` when the drag ends, reading `host.store.video.scrubAudio`. It would also need a sound control for that lane, since compare has no video bar. Coreline's store already provides `video.scrubAudio`, so compare would get the sound once Sight adds this.
- **CLI.** No new command. `coreline files show ID` shows the URL and the format. `coreline files regenerate ID... | --project P | --before DATE` makes the sound for videos uploaded earlier.

## Consequences

- Checked in headless Chromium against a local server and worker (10 s 720p clip with a tone), at 1440 × 900 and on an iPhone 13 profile, with the scrub sound turned on. When the video was ready, Sight made one ranged read (`bytes=0-1535999`, answered 206 with the whole 320 KB file). A 60-step drag then filled 21 slices of 0.4 s at 16 kHz in a running `AudioContext`. When muted, the PCM was still read but no slice was played. A regenerate of a file without the rendition made it.
- Storage: about 1.9 MB a minute per video with sound. Worker time: one audio decode per video (well under a second for short clips).
- Videos processed before this change have no scrub sound until they are regenerated. Their status is `failed`, which Sight treats like silence (no message).
- When a regenerate fails to make the sound, an earlier `scrub_audio` rendition of the same source stays and is still used. Its `scrubAudioError` says the last attempt failed.

## Amendment (2026-12-29): compare has the sound (Sight 0.196.0)

Sight 0.196.0 added the compare path described above: `compare.js` imports `viewers/scrub-audio.js` (vendored already) and plays one clip's PCM, the clip whose 🔈 is picked in the layers panel (at first the file the compare was opened from), in playback and while a drag scrubs the timeline or the picture. Its sound button sits left of the timeline's loop button: a tap mutes, a drag up or down sets the volume, a right-click or long press turns sound while scrubbing on or off, with the video bar's setting (`sight.vsnd`). Coreline's compare store is the review store with `loadRows` swapped for `peekRows`, so it already passes `video.scrubAudio` for each layer's file (the layer's asset id is the review's). Nothing changed on Coreline's side but the strings (`sight.compare.tl.sound`, `…soundNone`, `…pct|on|off|mute|unmute`, `sight.compare.msg.scrubOn|scrubOff` in `ru.json`; English comes from Sight's labels). Checked in headless Chromium with two takes with sound, at 1280 px and on an iPhone 13 profile: the button's title names the take, a tap mutes and unmutes, a right-click turns scrub sound on (Sight's toast), and Sight then read the take's PCM with one ranged request.
