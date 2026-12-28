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

## Amendment (2026-11-30): model archives

The owner asked for textures with .gltf, FBX and OBJ: "they often carry textures with them". A file field holds one file, so a model with its textures and buffers is uploaded as one `.zip`.

- **Embedded textures need no archive.** A GLB's textures, an FBX's embedded media and a self-contained `.gltf` (data: buffers and images) load from the one file. `connect-src` allows `blob:` and `data:` (see above).
- **The server reads the archive in place** (`apps/server/src/files/zip.ts`). It range-reads the central directory and the asked member's bytes from the storage. Nothing is unpacked to disk and nothing is executed. Member names are only keys into the directory.
  - Supported: stored and deflated members, and ZIP64.
  - Refused: encrypted members and other compression methods (415).
  - Directories, paths that climb out (`..`) and absolute paths (`C:/…`, `/…` normalized away) are left out of the index, so a zip-slip path never names anything.
  - Limits: at most 20,000 entries, an 8 MiB directory, and 1 KiB names (longer ones are left out). A member may unpack to at most 512 MiB (413), and a deflated member above 1 MiB to at most 1,000 times its packed size (415).
  - A member unpacks to exactly its declared size or the stream fails, so a zip bomb cannot outgrow the directory and a response is never shorter than its `Content-Length`.
  - An entry that points past the end of the archive is left out, and a stored member's two sizes must agree.
  - **Range reads.** The S3 and Google Drive adapters cut a ranged read down to the range when the service answers 200 with the whole object (`rangeBody`), so a reader never gets wrong bytes or the whole object in memory.
  - The last 64 directories read are kept in memory, keyed by file and stored key.
- **Members by signed URL, with the signature in the path.**
  - URL: `GET /api/media/:id/zip/:exp/:sig/<member path>`, signed for the kind `zip`. A file describes it as `urls.zip` when its name or type is a zip and its original is kept.
  - Because the signature is in the path, a URL a loader resolves relative to the model (`textures/a.png` next to `scene.gltf`) is still signed. No URL rewriting is needed.
  - Rights are those of the signed URL, as for other media: only someone who may read the file field gets it.
  - The empty path lists the members.
- **Finding a member** works as Sight's model-res does: the exact path, else the same path in any letter case, else the only member with that file name anywhere. A model that names its textures by another folder or by a path from the artist's machine still finds them. An ambiguous file name finds nothing.
- **Served safely.**
  - Pictures (`png`, `jpg`, `webp`, `gif`, `avif`, `ktx2`) and glTF are served by their type. Everything else (HTML, SVG, scripts, text) is served as `application/octet-stream` and `attachment`.
  - Every member response carries `nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`, so a member can never run as a page on Coreline's origin.
- **The review screen.**
  - A `.zip` in a file field opens in the 3D viewer. The screen reads the member list and opens the main model, chosen by format (GLB, glTF, FBX, USD, OBJ, STL, PLY, splats), then the shallowest path, then the one named like the archive, then by name. `__MACOSX` and dot folders are skipped.
  - An archive with no model says so.
  - The store's `model` hooks answer from the archive:
    - `resUrl`: a URL inside the archive passes; another same-origin URL is asked for by its file name.
    - `nameUrl` (USD textures by name): the member of that name.
    - `companions` (an OBJ, whose loader reads no `.mtl`): the textures its `.mtl` names (`map_Kd`, `norm`, `map_Bump` / `bump`, `map_d`, `map_Ke`), from the `.mtl` with the OBJ's name, else the only one.
  - When there are several models, the screen does not ask the user for now. A picker is possible later.
- **CLI**: `coreline files members ID`.
- **Media worker**: no thumbnail for an archive yet.
- Checked in Chromium:
  - a `.gltf` + `.bin` + texture with the texture's folder and letter case differing;
  - an OBJ + MTL whose `map_Kd` is a Windows path;
  - an FBX naming its texture by an absolute Windows path;
  - an archive with no model.

### Open

- Several models in one archive: a picker on the review screen, if the automatic choice is not enough in practice.
- A thumbnail for 3D files and archives (the agent's Blender or a browser render). Done in ADR-0112: the media worker draws a poster and a thumbnail with the vendored loaders and a software rasteriser.

## Consequences

- Coreline's 3D view is the same code and the same three.js build as Sight's. A view (camera, hidden meshes, explode, turns) means the same in both.
- A three.js or Spark upgrade arrives with a Sight pin move and passes the same tests: the module load in Node, the import-map check, and `--check`.
- The page's `script-src` now carries `'wasm-unsafe-eval'` and one hash. Inline scripts other than the import map are still refused.
- To check in use: model load time and memory on a phone for a typical GLB, and Spark's frame rate on a phone.
