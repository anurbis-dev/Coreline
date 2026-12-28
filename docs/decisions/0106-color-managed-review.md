# ADR-0106: Colour-managed previews of linear and log media

- Status: accepted
- Date: 2026-12-28

## Context

The media worker (ADR-0013, ADR-0072) makes previews with ffmpeg: web and thumbnail versions of images, and a web video, a poster and a scrub sprite of videos. It treats every source as display-referred. An EXR holds scene-linear light, so its previews showed the linear values as code values. Middle grey (0.18) came out as code value 46 instead of 118, and everything above 1.0 was clipped. Reviewers saw a dark, contrasty picture. Camera log footage (LogC, ACEScct) came out flat for the same reason.

ShotGrid and RV solve this with OpenColorIO (OCIO): an input colour space per file and a display/view transform. We need the same result in previews, with these constraints:

- **Engine.** One media engine stays in the worker image. Today that is ffmpeg from Debian bookworm (5.1, in `node:22-slim`).
- **Licences.** Every component must allow closed-source commercial use.
- **Image size.** The worker image should stay small.
- **Schema is data.** The input space is a setting with a studio default, a project override and a per-file override. The view and display are configurable.
- **Agent.** The desktop agent uploads originals and converts nothing (`apps/agent` has no media code). Nothing changes there except that it can name a file's colour space at upload.

## Options considered

1. **ffmpeg `zscale` (libzimg) transfer and primaries conversion.** Already in the image, BSD-licensed (WTFPL for zimg).
   - Pros: no new files.
   - Cons:
     - zimg knows broadcast primaries (709, 2020, P3), not ACES AP0 or AP1, and has no log curves.
     - It has no view transform: highlights are clipped hard.
     - EXR's own `apply_trc` decoder option has the same limits.
2. **OpenImageIO `oiiotool` with an OCIO config.** Apache-2.0 / BSD-3.
   - Pros: the reference implementation, and any studio config works.
   - Cons:
     - bookworm's `openimageio-tools` pulls in OpenImageIO's whole dependency tree (Qt-free, but well over 100 MB installed) to process stills.
     - It does not handle video, so videos would still need ffmpeg plus a baked LUT.
     - bookworm's OCIO is 2.1, which has no built-in ACES configs.
3. **`ociobakelut` (OCIO tools) to bake a LUT, applied by ffmpeg.** Every configuration works, and video too.
   - Cons:
     - bookworm's `opencolorio-tools` depends on OpenImageIO and GL libraries for its other tools, so the cost is about the same as option 2.
     - The pip wheel needs Python in the image.
     - The ACES config would have to be bundled (OCIO-Config-ACES, BSD-3, about 100 KB).
4. **Compute the LUT ourselves and let ffmpeg apply it.** A small TypeScript module turns an input space, a view and a display into a cinespace (`.csp`) LUT: a 1D shaper per channel, then a 33³ cube. ffmpeg's `lut3d` reads it. On float pixels (`gbrpf32le`) values above 1 are kept for the view, and the shaper puts most of the cube in the darks. `lut3d` with a shaper and float input has been in ffmpeg since 4.4. bookworm ships 5.1, and this container has 6.1.
   - Pros:
     - No new dependency.
     - The same filter chain serves images and videos.
     - The maths comes from public standards, so there is no licence question.
     - A LUT from `ociobakelut` (cinespace format) drops into the same slot later.
   - Cons:
     - We maintain the colour maths.
     - The filmic view is an approximation, not the ACES reference output transform.
     - Studio OCIO configs are not read yet.

## Decision

**Option 4.** It fixes the problem for the spaces review actually meets (scene-linear Rec.709, ACEScg, ACES2065-1, Rec.2020, ACEScct, ARRI LogC3). The worker image and its licences stay as they are. Running a studio's own OCIO config through `ociobakelut` is a follow-up that reuses the same LUT slot. Its cost (Python or the OIIO tree in the image) is only worth paying once a studio asks.

### Colour model (`apps/server/src/files/color.ts`)

- **Input spaces.** The keys are stored in settings and on files, and are never renamed. Each is listed with the ACES studio config name that means the same:

  | Key | Meaning | OCIO name |
  |---|---|---|
  | `lin_rec709` | scene-linear, Rec.709 / sRGB primaries | Linear Rec.709 (sRGB) |
  | `acescg` | scene-linear, AP1 | ACEScg |
  | `aces2065` | scene-linear, AP0 | ACES2065-1 |
  | `lin_rec2020` | scene-linear, Rec.2020 primaries | Linear Rec.2020 |
  | `acescct` | log, AP1 | ACEScct |
  | `logc3` | ARRI LogC3 EI 800, ALEXA Wide Gamut 3 | ARRI LogC3 (EI800) |
  | `srgb` | display-referred: shown as it is | sRGB Encoded Rec.709 (sRGB) |
  | `rec709` | display-referred video: shown as it is | Gamma 2.4 Encoded Rec.709 |

- **Gamut.** Primaries go to linear Rec.709 through XYZ. AP0 and AP1 use a Bradford adaptation from the ACES white to D65, as the ACES OCIO configs do. The test checks the matrices against the config's to 2·10⁻⁵.
- **Views.**
  - `standard` clips light above display white (OCIO's "Un-tone-mapped").
  - `filmic` applies, per channel, a curve fitted to the tone scale of the ACES 1.0 sRGB output transform (Narkowicz 2016, a published formula). Middle grey lands at 105 instead of 118, and highlights roll off instead of clipping.
- **Displays.** `srgb` (IEC 61966-2-1 piecewise) or `rec709` (gamma 2.4, BT.1886). Both use Rec.709 primaries.
- **The LUT.**
  - Linear inputs get a log shaper over 0–64, about 8.5 stops over middle grey; brighter values are clipped there.
  - Log inputs, already 0–1, get an identity shaper.
  - The 33³ cube is read with tetrahedral interpolation. Making it takes about 0.1 s and 1 MB in a temporary folder, per processed file.

### Which space a file is in

1. `files.color_space`: the file's own space. It is given at upload (`colorSpace` on `POST /api/uploads/:id/complete`, `coreline upload --color-space`) or later (`PUT /api/files/:id/color-space`, `coreline files color-space`). Setting it is allowed to whoever may regenerate the file. It writes a `_file` / `update` journal event in the same transaction, then regenerates the file.
2. Otherwise, a **scene-linear source** gets the project's linear space, else the studio's. A scene-linear source is an EXR or a Radiance HDR file, or anything ffprobe tags with a `linear` transfer.
3. Every other source (JPEG, PNG, H.264, ProRes) is display-referred and **unchanged**. A log video is converted only when its file says so: a container rarely tags log, and guessing would break ordinary footage.

The project is that of a live record holding the file, else the upload's `project` hint (`files.project_id`, unchecked: it only picks colour overrides for the uploader's own file). It is looked up only when some project has overrides.

- **Cost.** Like `heldFiles` (ADR-0072 amendment), the lookup scans each project-scoped table's file fields. There is no index on JSON file references, but next to an ffmpeg encode the scan is small. The worker caches the schema for a minute.
- **Change while processing.** A file whose space changes while the worker processes it is processed once more at the end: the regenerate asked meanwhile was skipped as "processing".

Why a per-file override and not a version field:

- A version can hold several files (a plate EXR and a graded MOV) in different spaces.
- The uploader (agent, CLI, publish) knows the space when it uploads.
- A schema field would have to be named in configuration and watched for changes to re-run the worker. The file override is one column, and setting it already regenerates.

### Settings (ADR-0015 / ADR-0072 settings table, journaled)

| Key | Default | Values |
|---|---|---|
| `media.linearColorSpace` | `lin_rec709` | any input space; `srgb` turns the conversion off |
| `media.colorView` | `standard` | `standard`, `filmic` |
| `media.colorDisplay` | `srgb` | `srgb`, `rec709` |
| `media.projectColor` | `{}` | `{ "<project id>": { linearColorSpace?, colorView?, colorDisplay? } }` |

- **Where they are edited.**
  - The first three are in Admin → Settings under "Preview colours".
  - A project's overrides are in Admin → Projects → a project → "Preview colours", where each one is "Studio default" or a value.
  - `coreline settings set` works for all four.
- **Defaults.**
  - `lin_rec709` is what Nuke, Blender (Linear Rec.709) and most renderers write unless a pipeline says ACEScg.
  - `standard` and `srgb` are what RV shows a linear EXR with by default.
  - A studio on ACES sets `acescg` and `filmic` once.

### Worker (`apps/worker/src/media.ts`)

- **Filter chain.** A converted source is scaled first, in linear light. Then it becomes `gbrpf32le`, goes through `lut3d`, and is converted to the output's YUV or RGB. This applies to the image web and thumbnail versions, the video's web version, the scrub copy (ADR-0107), the poster and the scrub sprite. Still images with alpha (an RGBA render) use `gbrapf32le`, so their WebP versions keep transparency.
- **Video tags.** A converted video is Rec.709 afterwards, so it is tagged BT.709 even if its source carried wide-gamut tags.
- **Record.** `files.color` records what was applied (`{ space, view, display }`), or null when nothing was converted.
- **Graceful fallback.**
  - The worker checks that its ffmpeg can apply a cinespace LUT to float pixels. A success is kept for the process. A failure is asked again after ten minutes, since it may have had a passing cause (load, a full disk).
  - Each file's conversion is tried on its first frame before the encode.
  - If either fails, the previews are made unconverted. A failure of the full encode later is the file's own and fails as before: it is not run a second time.
  - The reason is stored in `files.color.warning` and logged.
  - The record page shows "Colours not converted" next to the file, with the reason on hover, instead of passing off wrong colours as right.

### Measured (this container, ffmpeg 6.1.1)

- **Pixel values.** A generated float EXR with patches 0.01, 0.18, 0.5, 1, 4 gives sRGB WebP values 25, 118, 188, 255, 255 (±6 for WebP). The same file unconverted gives 46 for 0.18. A pure AP1 red (0.18, 0, 0) read as ACEScg gives (150, 0, 0).
- **Video.** An ACEScct FFV1 clip at code value 105 gives 117 in the poster, the sprite and the H.264 web version (±4).
- **Cost.** A 3840 × 2160 EXR to a 2048 px WebP took 0.47 s with the conversion and 0.41 s without.

## Consequences

- EXR previews are right by default. Files processed earlier keep their dark previews until they are regenerated (ADR-0072 amendment). Admin → Settings → "Regenerate previews" with a date does it for the whole studio.
- JPEG, PNG and ordinary video are processed exactly as before (`files.color` stays null), so their previews do not change.
- Migration 0048 adds three nullable columns to `files`: `color_space`, `project_id` and `color`. It is additive, with no backfill.
- No new system dependency: the Dockerfile is unchanged. A worker on an ffmpeg older than 4.4 makes unconverted previews and says why.
- The filmic view is an approximation. Review that must match a grading suite exactly needs the ACES reference output transform. That is the follow-up below.
- **Follow-ups:**
  - a studio OCIO config (`media.ocioConfig`) baked through `ociobakelut` when the tool is present, with this module as the fallback;
  - the web uploader passing its project and a colour space choice;
  - the agent and DCC publish passing the scene's colour space (Blender's view transform, Nuke's working space);
  - Sony S-Log3 and other camera log curves;
  - HDR (PQ, HLG) tone mapping to SDR for posters (ADR-0072 consequences).
