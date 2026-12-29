# ADR-0118: Posters and thumbnails for Gaussian splats, drawn by the media worker

- Status: accepted
- Date: 2026-12-28

## Context

ADR-0112 gave 3D models a `poster` (1280 × 720) and a `thumb` (480 × 270), drawn on the CPU by the media worker (`render3d.ts`, `raster.ts`). Gaussian splats were left out: `.splat`, `.spz`, `.ksplat`, `.sog`, and a `.ply` whose header is a splat's (`plyHeaderIsSplat`) kept a generic icon. Sight draws them with Spark (`spark.module.js`, ADR-0040), which runs only in a browser. Its decoders live in a WebAssembly module inside a Web Worker blob and write into GPU textures, so they cannot be reused in plain Node.

The constraints are ADR-0112's: no new heavy dependency, the worker image does not grow, a separate process with time and heap limits, no network, honest failure, and the same `renditions` path that every screen already reads.

## Options considered

1. **Headless Chromium running Spark.** Rejected in ADR-0112 for models: roughly 350 MB more image, software WebGL, high memory use per page, and a large attack surface. Splats are the heaviest WebGL load Sight has.
2. **Spark's decoders in Node.** They need `Worker`, `Blob` URLs, WebAssembly glue written for a browser, and three.js textures for output. That means a lot of shimming of vendored code we never edit (ADR-0037), for decoding alone. Drawing would still be missing.
3. **Our own decoders and a CPU splat rasteriser in the worker.** The formats are small and documented: PLY (3DGS attributes), `.splat` (32 bytes per splat), SPZ (gzip or Zstandard over columns), KSPLAT (sections of buckets), SOG (a zip of lossless WebP pictures, which ffmpeg already decodes). A still needs only centre, scale, rotation, opacity and base colour. Drawing is standard EWA splatting: project each Gaussian to 2D, sort by depth, blend. It is about 900 lines of TypeScript, has no dependency, and is deterministic and testable.
4. **Dots at the splat centres** (point-cloud style). Cheap, but ADR-0112 already rejected it: it misrepresents a splat. Holes, no soft edges, no size.

## Decision

Option 3.

### Reading (`apps/worker/src/splat.ts`)

- **Formats.** All of them decode to the same arrays, in the file's own frame: centre, linear scale (one sigma), rotation (w, x, y, z), base colour (SH degree 0: `0.5 + C0 · f_dc`, or the stored 8-bit colour) and opacity. Higher SH bands are skipped, so the poster shows the view-independent colour.
  - **PLY**, binary little- and big-endian, any scalar property types; elements before `vertex` are skipped. Opacity goes through a sigmoid and scales through `exp`. A PLY without `f_dc_*` falls back to `red/green/blue`.
  - **`.splat`** (antimatter15): 32-byte records.
  - **SPZ** v2 and v3 (gzip; v3 packs rotations as smallest-three). Only the columns up to the rotations are decompressed, never the SH. SPZ v4: a stream table with one Zstandard stream per column (Node's `zlib.zstdDecompressSync`, Node 22.15 and later).
  - **KSPLAT** v0.1 and later, compression levels 0 (floats), 1 and 2 (u16 centres relative to their bucket, f16 scales and rotations).
  - **SOG** meta versions 1, 2 and 3. The archive is read with the server's zip reader (`files/zip.ts`: the same limits). The pictures are decoded by ffmpeg to exact RGBA (SOG writes lossless WebP). Centres are 16-bit log-encoded across two pictures. Scales and colours use codebooks (v2, v3) or min/max (v1). Rotations are smallest-three (v1, v2) or an exponential map (v3). Opacity in v3 is `(byte / 204)²`.
  - The layouts follow the formats' published readers: Niantic's SPZ, mkkellogg's GaussianSplats3D, Spark, and the PlayCanvas splat-transform reference (MIT). In tests, splat-transform also read back every fixture to the written values, and splat-transform's own SPZ v3/v4 and SOG v2/v3 output rendered correctly here.
- **Not read: the icon stays, with no failure.** A file that reads fine but has nothing to show (one splat, every splat at one point, splats too faint or small to cover a pixel). ASCII PLY splats, SPZ v1 (float16 centres; splat-transform does not read it either), KSPLAT v0.0, an SOG meta version above 3, and SPZ v4 on a Node without Zstandard. These are rare or old variants. The renderer answers `{ drawn: false, reason }`, so the file is `ready` with no previews, as before. A PlayCanvas "compressed PLY" has no `opacity` property, so neither Sight nor the worker treats it as a splat.
- **Huge files.** Only about `SPLAT_BUDGET` = 3,000,000 splats are read. A larger file is read with a stride, keeping every k-th splat. PLY, `.splat` and KSPLAT are read from disk in 8 MB chunks, and chunks that hold no kept splat are not read at all. A 6-million-splat scan therefore costs the memory of 3 million. More than 200 million splats in a file is refused. An SPZ has to be decompressed column by column, so its splat count is checked before anything is decompressed: at most 1 GiB of columns (about 40 million splats), and at most 64 times the file's size. Real columns barely compress, so a larger ratio is a decompression bomb, and it is a final failure rather than a renderer killed for memory and retried.

### Drawing (`apps/worker/src/splat-render.ts`)

- **Projection.** For each splat the 3D covariance `R S Sᵀ Rᵀ` goes through the camera and the perspective Jacobian at its centre, and 0.3 px² is added (3DGS's low-pass filter, so no splat is thinner than a pixel). Each splat reaches as far as its alpha stays above 1/255, and its pixels are visited row by row inside that ellipse. A splat whose reach is more than half the frame (a floater at the lens) is skipped.
- **Order and blending.** A counting sort on log depth (65,536 buckets), then front-to-back blending in display space, as 3DGS trains: `C += T · α · c`, `T *= 1 − α`, `α = min(0.99, opacity · e^(−½ dᵀ Σ⁻¹ d))`. A pixel stops taking splats once less than 1/255 of the light passes. The result is laid over ADR-0112's neutral grey gradient.
- **Strided reads** draw each kept splat larger by the cube root of the stride. On a real scan thinned 9 ×, this kept the surface closed. Square root blurred visibly, and no growth left holes.
- **Orientation.** The scene is turned as Sight turns a splat (`SPLAT_QUATERNION`, a half turn about X: 3DGS exports are Y down). The flip is folded into the camera, so splats are never transformed.
- **Framing.** Sight's opening direction (`splatHome` uses the same `(0.7, 0.45, 0.7)` as models) and ADR-0112's `frame` fit, applied to robust bounds: the centres of splats with opacity ≥ 0.1, cut per axis at the 0.5th and 99.5th percentiles. A few far floaters (under 0.5 %) and faint haze do not shrink the subject. A wider cut (2 %) clipped thin real parts, such as a pedestal's foot.
- **Size.** A splat is drawn at the poster's size (1280 × 720), not twice it as models are. Gaussians are already smooth, so supersampling would only cost four times the pixels. The renderer reports the size it wrote, and the worker scales from that to `poster` and `thumb` WebP. The thumb carries its dominant colour (ADR-0078).
- **Measured** on one core: a 247,000-splat scan in 0.6 s of drawing (1.1 s for the whole process, PLY read included); 3 million splats in 3 s with 380 MB resident. These are far inside ADR-0112's 180 s and 3 GB process limits.

### In the pipeline

Nothing else changes. Splat files were already routed to the renderer process by name (`isModelFile`) with ADR-0112's limits, renditions, failure rules (a broken file is a final "3D preview: …" failure, and a timeout or kill may be retried) and size ceiling. A splat inside a model archive is drawn too. `coreline files regenerate` and `POST /api/files/regenerate` already take 3D files by name, so existing splats get posters with `coreline files regenerate --before <today>`. No new command (ADR-0012) and no migration. Grids, cards, the record page, playlists, the screening room and the client site show the pictures through `FileService.pictures` with no client change. Splats still never get a `web` rendition.

## Consequences

- Every splat a person can open in Sight now has a picture within a second or two of upload, with no browser or GPU.
- The poster shows the base colour only. View-dependent shine (higher SH bands) and Spark's exact antialiasing are not reproduced, and the opening view is from outside the bounds even for a scan of a room. A camera saved per file would fix that (ADR-0112's open item).
- Formats move: SPZ v4 and SOG v3 appeared in 2025–2026. A new variant first lands as "keeps its icon" (`SplatUnsupported`), never as a failed file. `splat.test.ts` writes tiny fixtures in every supported format and checks the decoded values, the drawn colours, the orientation, the strided path and the failures.
- To watch: render time on very large scans whose splats each cover many pixels (big splats near the camera), against the process time limit.
