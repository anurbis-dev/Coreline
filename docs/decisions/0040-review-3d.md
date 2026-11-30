# ADR-0040: 3D models on the review screen (three.js, Spark, the import map)

- Status: accepted
- Date: 2026-11-30

## Context

Stage R2b of Sight's `docs/PLAN-coreline.md` puts 3D models on Coreline's review screen (`ct-review`, ADR-0038). It uses Sight's 3D viewer and annotator, with Sight's desktop look and the phone layout.

Sight's 3D viewer is `app/static/viewers/model3d.js` (Sight R0c). It uses `../model3d-core.js`, `../viewer-input.js`, `../cursors.js` and `./viewer.js`, which the sync already follows. It also imports bare module names, and Sight's page resolves them with an import map:

- `three` and `three/addons/…`: GLTFLoader with DRACO and meshopt, SkeletonUtils, USDLoader, OBJLoader, FBXLoader, STLLoader, PLYLoader, OrbitControls.
- `@sparkjsdev/spark`, for Gaussian splats. Spark itself imports `three/addons/postprocessing/Pass.js`.

The DRACO decoder is not imported. DRACOLoader fetches it from a folder that the viewer finds with `import.meta.resolve("three/addons/libs/draco/gltf/")`, then runs it as WebAssembly in a worker made from a blob: URL. Spark compiles its own WebAssembly and also runs blob: workers.

All of these imports are dynamic: three.js loads only when a model opens. The libraries need versions that Sight has tested. Sight vendors three.js r185 in `app/static/vendor/`, with small patches to the USD parsers (marked "Sight"; Sight `docs/ARCHITECTURE.md`, phone 3D), and Spark beside it.

Coreline's page has a strict CSP: `script-src 'self'`, `connect-src 'self'`, and no inline scripts (ADR-0025). Nothing may come from a CDN at runtime.

## Options considered

1. **Vendor three.js, its addons and Spark from npm into Coreline at pinned versions.**
   - Pro: independent of Sight's folder.
   - Con: a second copy that can drift from the one Sight tests against. It would also lack Sight's USD patches, so a USD file could show differently in Sight and in Coreline: different meshes, a different hidden list, a different explode.
2. **Take Sight's own `app/static/vendor/` files through the existing sync (ADR-0037).**
   - Pro: the exact bytes Sight runs, patches included. They move with the pin and are checked by the same SHA-256 list, and the pin moves only through a green CI.
   - Con: three.js upgrades happen in Sight, not here. That is where the 3D code is maintained anyway.
3. **Rewrite the bare names in the vendored files when serving them.**
   - Con: the served code would differ from the checked copy, and the server would gain a transform for one library. No.

For resolving the bare names: an import map in `index.html` (Sight's own approach), or a build step. Coreline has no build step (ADR-0025), so it uses the import map.

## Decision

Option 2, with an import map.

- **Sync.** `tools/dev/sync-sight.mjs` knows Sight's import map as `IMPORT_MAP`:
  - `three` → `vendor/three.module.js`
  - `three/addons/` → `vendor/jsm/`
  - `@sparkjsdev/spark` → `vendor/spark.module.js`

  These paths are under `app/static/`. The sync follows bare imports through this map just as it follows relative ones, dynamic `import()` included. So `FILES` lists only `viewers/model3d.js`, and three.js, the loaders, the parsers they import and Spark come along by themselves. It also lists the DRACO decoder's two runtime files (`draco_wasm_wrapper.js`, `draco_decoder.wasm`), because no import names them.
  - A bare name that the map does not know fails both the sync and `--check`. Comment lines are skipped, so three's documented examples (`@three_import`) are not followed.
  - `.gitattributes` marks everything under `vendor/sight/` as `-text`, so a Windows checkout keeps the exact bytes.
  - Everything lands in `apps/web/src/vendor/sight/vendor/`, Sight's own layout. So the viewer's fallback DRACO path (`../vendor/jsm/libs/draco/gltf/`) also points at the right folder.
  - The copy is about 5.8 MB. It loads only when a 3D file opens, so the first page load is unchanged.
- **Import map.** `index.html` has one inline `<script type="importmap">` with the same names, mapped to `/vendor/sight/vendor/…`. `vendor-sight.test.js` checks that this map equals `IMPORT_MAP` under `/vendor/sight/`, and that every bare name in every vendored module (dynamic imports too) resolves to a file that exists.
- **CSP.**
  - **Import map hash.** The server allows the inline import map by its hash. `importMapHashes` reads the page and puts a `'sha256-…'` source into `script-src`. Line ends are normalized to LF first, as the browser does before hashing, so a CRLF checkout still matches. The hash is computed again when the page changes (by its etag), so editing the map needs no second edit. Other inline scripts stay blocked.
  - **`'wasm-unsafe-eval'`** in `script-src`. It allows WebAssembly compilation only, not `eval`, and DRACO and Spark need it.
  - **`worker-src 'self' blob:`**, for the DRACO and Spark workers.
  - **`connect-src` lists the object storages' origins.** The loaders `fetch` the model file. On an object storage (ADR-0024), `/api/media/…` redirects to a presigned URL on the storage's own host. Storages are set at startup, so the server adds each one's origin (`StorageAdapter.directOrigin`) to `connect-src`, and nothing wider. `connect-src` also allows `blob:` and `data:`. GLTFLoader fetches a GLB's embedded textures from blob: URLs, and a self-contained `.gltf`'s buffers and images from data: URLs. Both hold the page's own bytes and cannot reach a server, so they add no way out. An FBX's embedded media becomes data: (ASCII) or blob: (binary) images, which `img-src` already allows. `https:` would let any script on the page post data to any host, and the page runs third-party code that moves with the pin. The bucket's CORS must allow GET (and `Range`, for splat sniffing) from Coreline's origin. `docs/storage.md` says so.
  - The server serves `.wasm` as `application/wasm`.
- **Node test.** `vendor-sight.test.js` still loads every vendored module in Node. It registers a resolve hook (`module.registerHooks`) that maps bare names through `index.html`'s import map, as the browser does. So a static bare import in a future Sight file also loads in the test. The DRACO worker script is a classic script, not a module, so it is the one file the test does not import.
- **Licenses.** `apps/web/src/vendor/THIRD-PARTY-NOTICES.txt` holds the license texts and ships with the web client in the Docker image. All allow closed-source commercial use:
  - three.js r185: MIT
  - Spark (World Labs): MIT. Its version is not recorded in Sight, and the vendored file has no header. Sight will add notices for its vendor folder.
  - fflate: MIT
  - meshoptimizer: MIT
  - the Draco decoder: Apache-2.0

### The viewer on the review screen

- **Hooks.** `createModel3d(host)` gets its frame hooks from `ct-review`, like the video bar (ADR-0038). Its server ties go through the store's `model` namespace:
  - `resUrl` and `nameUrl`: sibling files. See the open question below.
  - `glbUrl`: a server conversion of a `.usdz`. Coreline has none. The hook answers an empty blob, so the viewer goes straight on to three's USDLoader, as Sight does without usd-core. There is no request and no CSP refusal.
  - `nameUrl`: `data:,`, an empty image, until sibling files have a home.
  - `companions`: none.
  - `turns` and `cam`: per user, in personal storage (ADR-0034), like a picture's turn.
- **Model URL.** The model loads from the record's signed file URL (`GET /api/records/:type/:id/files/:field`, through the review's own read). It is read again before it expires. When a load fails, a one-byte Range request asks whether the link is refused (403, expired). If so, the URLs are read again and the model loads once more. Any other failure (a broken or unsupported file) stays as the viewer reports it.
- **Formats** (`MODEL3D_EXT` in `review-store.js`; a test checks that each one is in Sight's `MODEL_EXT_LOADERS`).
  1. GLB first.
  2. Then the single-file formats that Sight's `loadModel` reads in the browser: STL, PLY, OBJ and FBX without external textures, USD / USDA / USDC, USDZ through USDLoader, and splats (`.splat`, `.spz`, `.ksplat`, `.sog`, and a splat `.ply`).
  3. `.gltf` opens when it is self-contained (data: buffers and images). One that names sibling files waits for step 4 (the archive below).

  Checked in Chromium with OBJ, STL, PLY, USDA, USDZ, a `.splat` and GLB, plain and textured. Also checked: an ASCII FBX with an embedded texture, and a `.gltf` with data: buffers and images. FBX and binary USDC go through the same loaders but were not tried with real files.
- **Renditions.** Coreline's media worker makes no 3D renditions, and this stage adds no poster. The viewer shows the file's thumbnail as its loading backdrop when one exists, and otherwise a plain background. A 3D poster (a still rendered in the browser, or by the agent's Blender) is possible later.
- **Permissions.** The per-role review capabilities (ADR-0039) apply through `host.can`, as for 2D.

### Open

- **Sibling files**, for a `.gltf` with external buffers, and for OBJ + MTL or FBX with textures. A file field holds one file. Possible answers:
  - a folder or archive upload, with `resUrl` answering from inside it;
  - a "companions" file-list field;
  - a server lookup beside the original on disk, as Sight's `/api/model-res` does.

  This is a product decision for the owner. Until then, such a file shows without its textures, or fails to load and the viewer says so.

## Consequences

- Coreline's 3D view is the same code and the same three.js build as Sight's. A view (camera, hidden meshes, explode, turns) means the same in both.
- A three.js or Spark upgrade arrives with a Sight pin move and passes the same tests: the module load in Node, the import-map check, and `--check`.
- The page's `script-src` now carries `'wasm-unsafe-eval'` and one hash. Inline scripts other than the import map are still refused.
- To check in use: model load time and memory on a phone for a typical GLB, and Spark's frame rate on a phone.
