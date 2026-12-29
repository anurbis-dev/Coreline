# ADR-0112: Posters and thumbnails for 3D files, drawn by the media worker

- Status: accepted
- Date: 2026-12-28

## Context

3D files (GLB / glTF, FBX, OBJ, STL, PLY, USD / USDA / USDC / USDZ, Gaussian splats, and model archives) open on the review screen and the client site in Sight's 3D viewer (ADR-0040, ADR-0102). The media worker made nothing of them, so grids, cards, the record page, playlists, the screening room and the client site showed a generic file icon. ADR-0040 left "a thumbnail for 3D files and archives (the agent's Blender or a browser render)" open.

Constraints:

- Pictures already reach every screen through one path: the `renditions` table, `FileService.pictures` (thumb, then poster, then web; the large picture: web, then poster) and signed media URLs (ADR-0013, ADR-0028, ADR-0078). Anything that lands there is shown everywhere with the permissions every picture has.
- The review screen reads the model from `urls.web ?? urls.original` (`mediaUrl` in `review-store.js`). A 3D file must never get a `web` rendition, or the viewer would load a picture as the model.
- The worker's Docker image is `node:22-slim` with ffmpeg. It already holds the web client's sources (`apps/web/src`), and so the vendored three.js r185 and its loaders (ADR-0040, 5.8 MB).
- Upload limits and processing ceilings (ADR-0015) and the honest-state rules (`docs/ui-states.md`) apply.

## Options considered

1. **Headless Chromium in the worker, running Sight's viewer.** The exact look of the viewer. But Chromium adds roughly 300–400 MB to the worker image (Playwright's build or Debian's `chromium` with its libraries), needs software WebGL (SwiftShader) on a GPU-less server, costs 150–300 MB of memory per page, and a page is a large attack surface to point at uploaded files. Licences would be fine (BSD, Apache-2.0); the size and the moving parts are not.
2. **A client-side render uploaded back by the first viewer who opens the file.** No server cost. But the server cannot check that the uploaded picture is a render of the file: any viewer could set any picture as everyone's thumbnail, so it would need an edit right on the field, and files nobody with that right opens would never get one. Grids and the client site would wait for a person. Rejected for the automatic path; a person can already set a record's thumbnail by hand (ADR-0028).
3. **The agent's Blender.** The best renders, but the agent runs on artists' machines, is not always present, and Blender is not always installed. A server feature cannot depend on it.
4. **A software renderer in the worker, reading the model with the same vendored three.js loaders.** three.js parses every format the viewer opens in plain Node (geometry, materials, scene graph); only drawing needs WebGL. A small rasteriser (triangles with a depth buffer, per-vertex light, per-pixel base-colour texture) draws the still on the CPU, and ffmpeg (already there) decodes the textures and encodes WebP. No new dependency, nothing added to the image, the same parser as the viewer (USD patches included), deterministic and testable.

## Decision

Option 4, with honest fallbacks.

### Renderer

- **Process.** `apps/worker/src/render3d.ts` runs as its own Node process per file (`renderModel` in `media.ts`): low CPU priority, a 3 GB heap limit and a 180 s time limit, then it is killed. A parser that loops or explodes on a hostile file cannot take the worker down.
- **Reading.** The vendored loaders, resolved through the page's import map names (a `module.registerHooks` resolve hook, as `vendor-sight.test.js` does), and Sight's own helpers from `model3d-core.js`: `parseUsd` / `usdAsSight` for USD, `stlMesh` and `plyMesh` for STL and PLY. GLB / glTF with meshopt compression (GLTFLoader + `meshopt_decoder`), FBX, OBJ, STL, PLY (a face-less PLY is drawn as a point cloud), USD / USDA / USDC / USDZ.
- **Archives.** The worker reads the archive with the server's reader (`files/zip.ts`, same limits and zip-slip rules, ADR-0040), picks the main model as the review screen does (`pickMainModel`, now also in `apps/server/src/files/model3d.ts`; a test compares the lists with the web client's), and answers the model's relative resources (buffers, textures) from the archive with the same name matching (`findMember`). A path from the artist's machine is asked for by its file name.
- **No network.** In the renderer process `fetch` answers only `data:` and `blob:` URLs and the archive's members; anything else fails. A `.gltf` naming `http://…` gets no poster instead of making the worker fetch it.
- **Textures.** Base-colour maps only. Pictures are decoded by ffmpeg into 512 × 512 RGBA (at most 64 per model; KTX2 / Basis and anything ffmpeg cannot read are skipped and the surface keeps its material colour). UVs go through the texture's transform and flip, sampled perspective-correct, with alpha cut-outs (`alphaTest`, or 0.5 for transparent materials). An emissive colour is left out when it has a map, which would mask it.
- **Framing.** Sight's opening direction (`frameObject3d`: up and to the side, `(0.7, 0.45, 0.7)`), Y up as loaded: the poster shows the model the way the viewer opens it. The camera's distance and target are fitted in four passes to the projected bounds of the model's vertices, so the model fills 84 % of the frame along its tighter axis, centred, whatever its size and units. A 30° field of view keeps perspective mild.
- **Light.** Neutral and fixed: ambient, a sky term, a key from the upper left, a fill from the right and a faint rim, all relative to the camera. Both sides of a surface are lit (broken normals and open meshes still read). Metalness, roughness and normal maps are not evaluated: the poster is a well-lit diffuse picture of the model's colours, not a beauty render.
- **Picture.** Drawn at 2560 × 1440 on a neutral grey gradient (it reads in the light and the dark theme), scaled down by ffmpeg with area filtering (2× supersampling): `poster` 1280 × 720 and `thumb` 480 × 270, both WebP. The thumb carries its dominant colour (ADR-0078). A model above 12 million triangles is refused.
- **Splats.** `.splat`, `.spz`, `.ksplat`, `.sog`, and a `.ply` whose header is a splat's, get no poster and keep their icon. Drawing splats needs Spark's sorting and Gaussian blending; a point-dot approximation would misrepresent them. An archive without a model is the same. *Superseded by ADR-0118: splats are drawn by a CPU splat rasteriser in the same renderer process.*

### In the pipeline

- **Which files.** A file whose name has a 3D extension (`isModelFile`, the review screen's `MODEL3D_EXT`) skips ffprobe and goes to the renderer. A `.zip` does only when it holds a model (`archiveHasModel`: the server's reader and `pickMainModel`); any other archive, or one the reader refuses, stays a plain file with no previews, no size ceiling and no failure state, as before. A model's `kind` stays `other`: originals of 3D files are never deleted in the "delete originals" mode (ADR-0015), because the original is what the viewer opens. No migration.
- **Renditions.** `poster` and `thumb`, through the same `renditions` rows, keys, replacement and trash rules as other media (ADR-0072 amendment). Never `web`.
- **Ceilings.** `media.maxProcessSize` applies to 3D files too (`skipped: too_large`, no poster).
- **Failure is visible, and final when it is the model's.** A model the renderer cannot read or draw (broken, Draco-compressed — Draco needs a Web Worker, which Node lacks — or above the triangle limit) ends the renderer with its reason, and the worker throws a `FinalError`: it marks the file `failed` with "3D preview: …", does not retry (trying again would fail the same way), closes its regenerate item as failed, and moves the file off the staging disk as a processed one, because the file itself is fine and opens in the viewer. A timeout or a kill by signal (the memory limit, an OOM killer while other renders run) may pass, so it is an ordinary failure that pg-boss retries; after the last try the file stays failed with the reason. The record page shows "Previews failed: 3D preview: …" with Regenerate; grids show the icon, not a spinner. Other files are not affected.
- **Regenerate.** `coreline files regenerate` and `POST /api/files/regenerate` (ADR-0072) now take 3D files by name, whatever kind an earlier run recorded, so existing 3D files get posters with `coreline files regenerate --before <today>` (administrators) or per project. No new command (ADR-0012: the capability is reached by the existing one). The record page's Regenerate shows for 3D files.
- **Where it shows.** Automatically wherever pictures show: grids, cards, the record page header, playlists and the screening room strip, and the client site. The 3D viewer's loading backdrop prefers the poster.

### Licences and size

Nothing new: three.js (MIT), meshoptimizer (MIT), fflate (MIT) are already vendored (ADR-0040); ffmpeg is already in the worker image. The worker image does not grow.

## Consequences

- Every 3D file gets a picture within a second or two of upload (measured: a 15,000-triangle textured GLB in 0.7 s, a 4,000-triangle one in 0.5 s, on one core), with no browser, GPU or agent.
- The poster shows colours and base textures but not PBR shading, normal maps or Draco-compressed meshes. If artists find that too plain, the next step is the agent's Blender as an optional better renderer that replaces the poster, not a browser in the worker.
- A three.js upgrade (a Sight pin move, ADR-0040) changes the parser here too; `model3d.test.ts` renders generated GLB, OBJ, STL and archive fixtures and checks the pictures are there, sized, not empty and not one colour.
- To watch: render time and memory on very heavy scenes (millions of triangles); the 180 s / 3 GB limits make such a file fail honestly (after pg-boss's retries) rather than stall the queue.
- Open: splat posters (Spark is browser-only; done in ADR-0118); a poster from a person's saved camera view (needs a per-file view, which is per user today); a picture per model when an archive holds several.
