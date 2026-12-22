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
