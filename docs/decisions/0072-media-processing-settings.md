# ADR-0072: Media processing settings as data, with new defaults

- Status: accepted
- Date: 2026-12-21

## Context

The worker's video renditions (ADR-0013) were fixed in code: x264 `veryfast`, CRF 21, High profile, up to 1920 px wide, AAC 160 kbit/s, no peak bitrate, x264's default keyframe interval (250 frames), no colour tags; a poster at 10 % of the duration, 1280 px wide; a scrub sprite (filmstrip) of up to 60 frames, 10 per row, 240 px each.

Three problems came out of that:

- **Nothing can be tuned** without a release: a studio reviewing 4K plates, or one on a slow VPN, gets the same file.
- **Busy shots have no ceiling.** Grain, rain or crowds at CRF 21 go far above what streams well (29 Mbit/s on the crowd clip below).
- **Colours shift.** Nothing was tagged, and swscale's default matrix is BT.601:
  - an RGB source (ProRes 4444, PNG or QuickTime Animation in a `.mov`) was converted to YUV with BT.601 and played back as BT.709 by browsers (HD, untagged). A flat (192, 32, 32) red came back as (207, 46, 31);
  - posters and filmstrips (JPEG, read as BT.601) were made from BT.709 video without converting. The same red became (178, 15, 34).

Server settings already live in the `settings` table with defaults in code, checks, an admin form and a journal event per change (ADR-0015).

## Options considered

1. **One JSON setting `media.video`** holding every value. Pros: one key. Cons: the admin form (amounts with units, choices) and `coreline settings set` work per key; a JSON blob needs its own form and its own checks.
2. **Flat keys in the existing settings table.** Pros: the admin form, the CLI, validation, the journal and `GET /api/settings` defaults work as they are; no migration. Cons: ten more rows in the settings page.
3. **A settings table per project.** Not needed now: renditions are made once per file, and nobody asked for per-project encodes. It can be added later as overrides on top of these keys.

## Decision

Option 2. New keys (defaults in `apps/server/src/settings.ts`, turned into ffmpeg numbers by `apps/server/src/files/media-settings.ts`):

| Key | Default | Range |
|---|---|---|
| `media.videoSize` | `1080p` | `720p`, `1080p`, `1440p`, `2160p` (4K is opt-in) |
| `media.videoQuality` | 20 (CRF) | 10–35 |
| `media.videoPreset` | `faster` | `veryfast`, `faster`, `fast`, `medium`, `slow` |
| `media.videoMaxBitrate` | 0 = the size's cap: 8 / 16 / 25 / 40 Mbit/s | 0–200,000 kbit/s |
| `media.videoKeyframeSeconds` | 1 | 1–10 |
| `media.audioBitrate` | 128 kbit/s | 32–512 |
| `media.posterPosition` | 10 % | 0–100 |
| `media.posterWidth` | 1280 px | 160–3840 |
| `media.filmstripFrames` | 60 | 1–200 |
| `media.filmstripTileWidth` | 240 px | 80–480 |

How the worker uses them:

- **Size.** The size caps the long and the short side, whichever the orientation: 1080p fits 1920 × 1080 landscape and 1080 × 1920 portrait. Nothing is upscaled. Before, only the width was capped, so a portrait clip stayed 1080 × 1920 and a 2.39:1 scope clip was 1920 × 804. Both are still the same.
- **Bitrate.** H.264 High at the chosen CRF, capped with `-maxrate` and `-bufsize` (twice the peak). Simple scenes stay at their CRF size; only busy ones hit the cap.
- **Keyframes.** `-g` and `-keyint_min` are the frame rate × the keyframe interval (24 at 23.976 fps): seeking and frame stepping in the player decode at most one second. Scene cuts still add keyframes.
- **Colour.** The source matrix is read from ffprobe. An untagged source is read as players read it: BT.709 for HD (1280 px wide or more, or taller than 576 lines), BT.601 below.
  - The web version is converted to BT.709 limited range and tagged `bt709` (matrix, primaries, transfer, range).
  - Posters and filmstrips are converted to BT.601 full range, which is what JPEG viewers read.
- **Poster time.** The poster and the filmstrip use the picture's own length, not the container's: audio can run on longer. A seek past the last frame writes nothing and still succeeds, so the worker then takes the first frame.
- **Audio.** AAC, down-mixed to stereo: a browser plays 5.1 AAC badly or not at all, and review needs stereo.
- **Layout.** Filmstrip tiles stay 10 per row. The layout is stored with the sprite (ADR-0013 amendment), so any frame count works with the existing client.

Changed values apply to files processed afterwards. Existing renditions are made again only on request (the regenerate action, next PR).

### Measured comparison

Setup:

- three Xiph test clips, the first 151 frames of each (1080p; `media.xiph.org/video/derf`);
- this cloud container: 4 vCPU, ffmpeg 6.1.1;
- wall-clock time of the web version's encode;
- quality against the source frames. libvmaf is not in this ffmpeg build (`ffmpeg -filters` lists `ssim` and `psnr` only), so the quality columns are SSIM (Y) and PSNR.

"New" is the default above: `faster`, CRF 20, peak 16 Mbit/s with a 32 Mbit/s buffer, GOP = 1 s.

| Clip | Encode | Time | Size | Bitrate | SSIM Y | PSNR |
|---|---|---|---|---|---|---|
| crowd_run (50 fps, very busy) | old | 2.45 s | 10,769 KB | 29.2 Mbit/s | 0.926 | 34.40 dB |
| | new | 4.03 s | 7,462 KB | 20.2 Mbit/s | 0.906 | 33.04 dB |
| pedestrian_area (25 fps, ordinary) | old | 2.27 s | 4,499 KB | 6.1 Mbit/s | 0.958 | 41.85 dB |
| | new | 4.49 s | 6,862 KB | 9.3 Mbit/s | 0.962 | 42.70 dB |
| sintel_trailer (24 fps, CG, fades) | old | 1.85 s | 1,568 KB | 2.0 Mbit/s | 0.9956 | 52.23 dB |
| | new | 4.35 s | 2,160 KB | 2.8 Mbit/s | 0.9962 | 53.10 dB |

The clips are 6 s long, so the bitrate includes the VBV buffer's first fill: the crowd clip averages 20 Mbit/s under a 16 Mbit/s cap. Over a longer shot it settles at the cap.

Where the difference comes from (pedestrian_area, `faster` preset):

| Change | Bitrate |
|---|---|
| CRF 20, whole clip as one GOP | 7.8 Mbit/s |
| CRF 21, 1 s GOP | 7.7 Mbit/s |
| CRF 20, 2 s GOP | 8.5 Mbit/s |
| CRF 20, 1 s GOP | 9.3 Mbit/s |

So for ordinary footage, the cost is the 1 s keyframe interval (+19 %) together with CRF 20 (+21 %). Simple footage gets slightly better, and larger.

Presets at CRF 20 with the cap:

| Preset | crowd_run | pedestrian_area | sintel_trailer |
|---|---|---|---|
| veryfast | 2.25 s, SSIM 0.872 | 2.60 s, 0.961 | 2.73 s, 0.9961 |
| faster | 3.99 s, 0.884 | 4.49 s, 0.962 | 4.35 s, 0.9962 |
| medium | 6.62 s, 0.886 | 7.32 s, 0.961 | 5.64 s, 0.9960 |

`faster` gets almost all of `medium`'s gain over `veryfast` (+0.6 dB on the busy clip) in 60 % of its time, so it is the default. A peak of 12 Mbit/s cost the crowd clip 0.05 SSIM against the uncapped encode; 20 Mbit/s cost 0.01. 16 Mbit/s is the middle.

4K (`2160p`): a 6 s 25 fps clip took 24.5 s with the defaults and a 40 Mbit/s cap (level 5.1), about four times the 1080p time. The admin form says so.

Colour, flat (192, 32, 32) red:

| Path | Old | New |
|---|---|---|
| RGB `.mov` source → web version, played as BT.709 | (207, 46, 31) | (193, 31, 32) |
| BT.709 video → poster JPEG | (178, 15, 34) | (191, 31, 31) |

Posters and filmstrips: the old defaults and the new ones are the same (10 %, 1280 px; 60 frames × 240 px). Only the colour conversion changed.

## Consequences

- **Files.** Ordinary footage makes web versions about 40–50 % larger than before, and busy footage smaller. An administrator who prefers small files sets CRF 21–23 or a 2 s keyframe interval.
- **Encode time.** About 1.7× the old `veryfast` time. `veryfast` stays available.
- **Colour.** RGB sources and every poster and filmstrip now show the right colours. Earlier renditions keep the shift until they are made again.
- **HDR.** Sources with BT.2020 primaries or a PQ or HLG transfer are not converted. They keep their own matrix and tags, as they did before, so browsers that understand HDR show them right. Their JPEG posters and filmstrips still look flat. Tone mapping to SDR (zscale with tonemap) is a later option.
- **CLI.** `coreline settings set media.videoSize=2160p media.videoQuality=18` works through the existing settings command. `coreline settings reset media.videoSize` goes back to the default.
- **Measurements.** The numbers above come from 6 s clips on a 4-vCPU container. They give ratios, not absolute times on the studio's server.

## Amendment (2026-12-22): regenerating renditions

New settings apply only to files processed afterwards. This amendment adds the way to apply them to existing files.

### Who asks for what

- **One file, or a selection.** "Regenerate previews" next to a media file on the record page, and in the grid's batch bar for the selected records (up to 5,000, the bulk limit). The request names records (`records: { type, ids, field? }`): the server takes the file fields of those records.
- **A project, or a date.** In Admin → Settings, under the media sections: every file held by a record of a project, every file processed before a date, or both. Administrators only.
- **CLI.** `coreline files regenerate ID... | --project P | --before DATE [--dry-run]` and `coreline files jobs [ID]`, through `POST /api/files/regenerate`, `GET /api/files/jobs` and `GET /api/files/jobs/:id`.

### Permissions (server)

- A file may be regenerated by someone who may **edit the file field of a live record that holds it**: the field is visible and editable for them, and the record passes their view and edit row conditions. These are the same checks a write of that field makes (`apps/server/src/data/write.ts`).
- A file in no record (a review's shot, a file still unattached) can be regenerated by an administrator only.
- File ids the person may not regenerate refuse the whole request (403, with the ids). In a selection, records they may not change are left out and counted (`skipped.notAllowed`), as the bulk edit does.

### What is made again

- A video or an image whose original is still stored.
- Left out, and counted in the answer:
  - `processing`: a file being processed already, or with a regenerate item still queued (between retries it shows `failed`). The running job keeps the settings it started with, and nothing is queued twice.
  - `noOriginal`: the original was deleted after processing (ADR-0015).
  - `notMedia`: neither a video nor an image.
- `dryRun: true` gives the same counts and changes nothing. The confirmation dialog uses it to say how many files, what is left out and why, and that the work runs in the background.

### Jobs and progress

- Migration 0029 adds `file_jobs` (scope, project, author, total, `finished_at`) and `file_job_items` (job, file, `queued` / `done` / `failed`, error).
- One transaction does four things:
  - marks the files `processing`, only those still not processing at that moment;
  - writes the job and its items;
  - writes one journal event `_file_job` / `create` with the scope and the total.
- Then the files are queued: pg-boss `media.process` with `{ fileId, jobId }`, inserted in batches of 1,000.
- Priority −1: uploads get 0 to 1,000, so a studio-wide job never holds up new work.
- Files go to the queue 1,000 at a time. If the queue refuses a batch, that batch and the rest are marked `failed` with the reason; batches already queued still run, and the answer is 202 with `failed` and `error` beside `queued` (the dialog shows it as an error with both counts). If nothing was queued, the answer is 503. No file is left "processing" for ever.
- Queue jobs of a regenerate are kept 90 days (pg-boss's default is 14), as a studio-wide job can wait long.
- The worker's ten-minute sweep closes items whose queue job is gone: dropped after its keep time, or expired on its last try without the error path running. Such items and their files are marked `failed` ("the media queue dropped this file's job"), and the job finishes. An encode that ran on after its queue job expired still counts as done when it ends. The sweep's notifications follow the same 5,000-file limit as the request's.
- The worker reports each item:
  - `done` after `processFile`;
  - `failed` with ffmpeg's reason only after the last retry. Before that the file shows `failed` and the item stays `queued`, as files did before.
- A job is finished when no item is queued.
- Progress is read from the items: done, failed, queued, and the first five failures with their reasons. Administrators see every job, others their own.

### Renditions are replaced, not overwritten

- A rendition made again goes under a new key (`media/<file>/<kind>.<time>.<ext>`). The row moves to it once the bytes are stored. A poster or a web version being read meanwhile is never rewritten in place.
- The old object goes to `storage_trash` (migration 0029) and is removed by the worker's sweep after six hours, the longest a signed link lasts, so a player still reading it (directly or through an object storage's signed redirect) keeps working. An object that cannot be removed then is tried again a day later.
- A storage move (ADR-0024) skips files with a queued regenerate item, and switches a file only if its rendition keys are still the ones it copied; otherwise it drops its copies and the file stays where it is, whole.
- After processing, the worker moves a file to the default storage only if it is still on the staging disk. A file an administrator moved elsewhere (ADR-0024) stays there when it is regenerated.
- The originals sweep (ADR-0015) re-checks `status = 'ready'` under its row lock, so it never deletes the original of a file a regenerate has just marked.

### What people see

- **Record page.** "Making previews…" while the file is processed, "Previews updated" when it ends, "Previews failed: reason" when it fails. The page reads the file's state once, and every 3 s while it is processing.
- **Thumbnails.** The thumbnail column keeps the old picture while a file is processed again. It is marked `processing` (a moving bar along its bottom edge), and its scrub sprite is not offered, as before.
- **Admin.** Admin → Settings lists recent jobs with a progress bar and their failures. The list is read every 3 s while a job runs and the page is open (docs/ui-states.md rule 4).
- **Announcements.** Jobs of up to 5,000 files tell open views at once (pg_notify `files`, ADR-0061). A larger job is not announced file by file: the realtime hub would look up the holders of every file in one pass (0.33 s for 100k files, see below), and that would hold up other deliveries. Views show those marks on their next read. Each file's end is announced by the worker, as always.

### Versioned media URLs (ADR-0013 amendment)

- Renditions made again keep their storage keys (`media/<file>/<kind>`), and thumbnail URLs stay the same for an hour, so browsers kept the old picture.
- Rendition URLs now end in `&v=<processed_at in base 36>`. The original's URL has none: it never changes.
- `v` is not covered by the signature. It only picks a version of what the signature already allows.
- When processing ends, the next read of the thumbnail column (on the views' "columns_stale" notice) gets new URLs. The browser fetches the new poster, sprite and web version.

### Measured

`docs/benchmarks/2026-12-22-regenerate.md` (`npm run regenerate -w @coreline/bench`): 100,000 files held by 100,000 versions, in this container, server code only.

| Case | Files | p95 |
|---|---|---|
| Count for one version, a person with a row condition | 1 | 1.3 ms |
| Count for 5,000 selected versions, row condition | 5,000 | 54.5 ms |
| Count for 5,000 file ids, row condition | 5,000 | 81.8 ms |
| Count for files processed before a date (admin) | 50,000 | 96.0 ms |
| Count for a project (admin) | 60,000 | 206.6 ms |

- The project count is over the 150 ms read budget. It is an administrator's confirmation, not a view, and it reads every record of the project once.
- Queueing that project for real took 2.6 s for 60,000 files (marking, job rows, journal event, pg-boss inserts). The dialog's button stays pressed meanwhile.

## Amendment (2026-12-22): cancel

- **What cancelling does.** `POST /api/files/jobs/:id/cancel` (the job's author or an administrator; others get 404, as for reading it) cancels every item the worker has not taken: its queue job, waiting or waiting for a retry, is cancelled, the item becomes `cancelled`, and its file goes back to the state it had before the job (`ready`, or `failed` with its old reason). Its renditions were never touched: a regenerate replaces them only when a file is processed. Items the worker holds now finish as usual, and the job finishes with the last of them. 409 when nothing is left to cancel.
- **One transaction.** The queue rows, the items, the files, the job's `cancelled_at` / `cancelled_by` and one `_file_job` / `update` journal event (`{ cancel: [null, { cancelled, processing, failed }] }`) are written together. Open views are told the files changed (up to the same 5,000-file limit as a regenerate).
- **Not pg-boss's `cancel()`.** It also cancels active jobs, which are being processed and must finish. The cancel updates pg-boss's table directly, only rows in `created` or `retry` for this job, inside the transaction: the rows are locked by the update, so the worker's fetch (`SKIP LOCKED`) cannot take one meanwhile, and after the commit they are cancelled. The worker's sweep already reads the same table.
- **A file waiting for a retry** has been tried once and may have part of its renditions made again: its queue job is cancelled, but it stays `failed` with the worker's reason and its item ends `failed`, instead of claiming the old previews are back.
- **Races.** A job cancelled while the request is still inserting its queue jobs stops inserting at the next batch; items not yet in the queue are cancelled with the others, and the worker skips a queue job whose item is `cancelled` (`itemCancelled`). A worker that took a job just before the cancel keeps it: that item stays queued and finishes; if that try fails, the item fails at once and the job is not tried again (`jobCancelled`). The job is checked for its end again after the cancel commits, since a report that ended meanwhile waited on the job's row and could not yet see the cancelled items.
- **Saved state.** Migration 0031 adds `file_job_items.prev_status` and `prev_error` (filled when a regenerate marks the files, from the row it locks), the `cancelled` item state, and `file_jobs.cancelled_at` / `cancelled_by`. Items made before it have no saved state and go back to `ready`.
- **What people see.** Admin → Settings → Regenerate previews: a running job has a Cancel button; pressed, it reads "Cancelling…" until the server answers, then "Cancelling… N files are still being processed" while those finish, then "Cancelled (N done, M cancelled)". A refused cancel is shown under its job. CLI: `coreline files jobs cancel ID`.
- **Record pages follow a regenerate from anywhere on the client.** `requestRegenerate` announces a queued job (`regenerateQueued`), and every open record page or inspector reads the files it names again and follows them while they are processed, so the grid's inspector follows a file regenerated from the batch bar. A file that comes back `ready` with the same `processedAt` (a cancelled regenerate) shows no "Previews updated".
- **Measured** (this container, real pg-boss, every file waiting): cancelling 5,000 files takes 123 ms, 60,000 files 1.4 s (one update of the queue's `media.process` rows of the job, without an index on the job id, then the items and files by key). An administrator's action, like queueing the same 60,000 files (2.6 s); the button reads "Cancelling…" meanwhile. Nothing on a read path changes.
