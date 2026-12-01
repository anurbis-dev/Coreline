// The 3D viewer (viewers/viewer.js has the interface; docs/PLAN-coreline.md R0c): a model or a Gaussian splat in a
// WebGL canvas — loading (glTF / GLB with DRACO / meshopt, OBJ, FBX, STL, PLY, USD / USDA / USDC / USDZ, splats),
// the RAM cache of parsed models, splat sniffing, the lighting / floor / environment rig with soft and sky shadows,
// shading, explode, animation, the fly camera with saved views, quarter turns, and the binding to the annotator.
// The shared pieces (turns, framing, explode, environments, splats, USD parsing) are ../model3d-core.js, also used
// by the phone app. Sight's lightbox (index.html) is the frame; the model inspector and the thumbnails stay Sight's.
//
// Imports are relative or bare: "three", "three/addons/…" and "@sparkjsdev/spark" come from the host page's import
// map (Sight: /static/vendor/…). The DRACO decoder is found through the same map.
//
// createModel3d(host) → the viewer's functions (mountModel3d, boot3d, dispose3d, the loaders, turns, …).
// host (the frame; Sight's lightbox in index.html), every member read at call time:
//   store            the store (sight-store.js): mediaUrl(aid) (the model file, a companion texture), and `model`:
//                    resUrl(aid, url) (a URL a loader asks for → the sibling resource), nameUrl(aid, name),
//                    glbUrl(aid) (the optional GLB conversion of a .usdz; null: none, the file is read here with
//                    three's USDLoader and no request is made), companions(aid), turns(aid) /
//                    setTurns(aid, n), cam(aid, slot) / setCam(aid, slot, cam)
//   annot            the lightbox annotator (bind, isOn, explodeChanged)
//   ctl()            the frame's state object (Sight: `light`, null once closed): rotated, explodeSlider, id
//   v3d() / saveV3D() the live 3D settings object (lights, floor, shading, explode, camera, splat look) and its save
//   theme()          the zoom settings (viewer-input.js)
//   uiK()            the interface scale (a small preview is CSS-zoomed by it)
//   camKeys          the Set of fly keys held (the frame tracks keydown / keyup)
//   assetById(aid) / cacheLimitBytes()   the asset (its mtime keys the model cache) / the RAM budget
//   toast(text), showShade(splat), showExplode(has), setSceneInfo(info), paintAnimBar(), renderLightInfo(),
//   syncUvPane(), setInspectSel(sel, reveal), makeInspector(THREE, renderer, scene, obj, origMats, aid),
//   thumbSrc(a)      the frame's chrome around the canvas
//   clearLight3d()   the lightbox's own 3D state is dropped (dispose3d("light3d"))
//   v3dCam, v3dInspect, v3dAnim, onV3DRotate, onV3DEnvPresetChange, onV3DEnvFile   read / written properties: the
//                    live rig's camera, inspector, animation and the panel's callbacks
//   t(key, vars)     optional UI strings (labels.js `m3d.*`), else English
import { frameObject3d, buildExplodeRig, applyExplode, applyTurns as applyModelTurns, buildEnvTexture,
  dropDeadTextures, stlMesh, plyMesh, plyHeaderIsSplat, parseUsd, SPLAT_EXT as SPLAT_EXT_LIST, SPLAT_FILE_TYPE_BY_EXT, turnSplat, splatHome, splatCountHint, splatLodFor, splatSource, splatBox, tintGrid, FBX_TEXTURE_WAIT_MS, ENV_PRESETS, applyBaseMaterial, applyXray,
  setWireOverlay, createAnimator } from "../model3d-core.js";
import { FINE, dragButtons, pinchTracker, wheelDelta, zoomFactorDrag, zoomFactorWheel } from "../viewer-input.js";
import { setCursor, zoomCursor } from "../cursors.js";
import { viewerT, escHtml as esc } from "./viewer.js";

// The DRACO decoder's folder, through the page's import map ("three/addons/" → Sight's /static/vendor/jsm/).
function dracoPath(){
  try { return import.meta.resolve("three/addons/libs/draco/gltf/"); }
  catch { return new URL("../vendor/jsm/libs/draco/gltf/", import.meta.url).href; }
}

// renderer.dispose() only frees three.js's own bookkeeping — the canvas keeps its WebGL context
// until the garbage collector gets to it. Browsers cap live contexts (~16) and, past that, silently
// kill the *oldest* ones, so opening/closing 3D previews in quick succession could take the context
// out from under a viewer that was still on screen (it just goes black). Release it explicitly.
function releaseRenderer(renderer){
  try { renderer.dispose(); } catch {}
  try { renderer.forceContextLoss(); } catch {}
}


const MODEL_EXT_LOADERS = new Set([".glb", ".gltf", ".obj", ".fbx", ".stl", ".ply", ".usdz", ".usd", ".usda", ".usdc", ".splat", ".spz", ".ksplat", ".sog"]);
// Formats that are unambiguously Gaussian splats. .ply is NOT here — it's also the standard mesh
// PLY extension, so splat .ply files are told apart by sniffing the header (see isSplatAsset()).
const SPLAT_EXT = new Set(SPLAT_EXT_LIST);
// (Our file URLs carry no extension: Spark is told the file type — SPLAT_FILE_TYPE_BY_EXT, model3d-core.js.)

// Shared by the interactive viewer (boot3d) and the offscreen thumbnailer (ensureModelThumb) —
// dispatches by extension, returns an Object3D, or null for a format three.js has no loader for
// (the caller shows an honest "not supported" placeholder instead of faking a shape).
let _gltfDraco = null, _gltfMeshopt = null;
// Some glTF exporters (e.g. Tripo3D) compress geometry with EXT_meshopt_compression or
// Draco; without wiring a decoder, GLTFLoader throws instead of just skipping the extension.
async function gltfLoaderWithDecoders(manager){
  const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
  const loader = new GLTFLoader(manager);
  if (!_gltfDraco){
    const { DRACOLoader } = await import("three/addons/loaders/DRACOLoader.js");
    _gltfDraco = new DRACOLoader();
    _gltfDraco.setDecoderPath(dracoPath());
  }
  if (!_gltfMeshopt){
    const mod = await import("three/addons/libs/meshopt_decoder.module.js");
    _gltfMeshopt = mod.MeshoptDecoder;
  }
  loader.setDRACOLoader(_gltfDraco);
  loader.setMeshoptDecoder(_gltfMeshopt);
  return loader;
}

// fetch() with byte-count progress, for the responses no three.js loader is in charge of.
async function fetchBufferWithProgress(url, onProgress){
  const res = await fetch(url);
  if (!res.ok){
    // The server says why in its 404 detail (e.g. the USD library is not installed): the viewer shows it.
    let why = "";
    try { why = (await res.json()).detail || ""; } catch {}
    const err = new Error(why || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const total = Number(res.headers.get("Content-Length")) || 0;
  if (!res.body || !total || !onProgress) return await res.arrayBuffer();
  const reader = res.body.getReader();
  const buf = new Uint8Array(total);
  let loaded = 0;
  for (;;){
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > total) return await (await fetch(url)).arrayBuffer(); // length lied
    buf.set(value, loaded);
    loaded += value.length;
    onProgress({ lengthComputable: true, loaded, total });
  }
  return buf.buffer;
}

// A file's first `n` bytes and its size (a Range request; a server that sends the whole file is read only that far).
async function fetchHead(url, n = 65536){
  const res = await fetch(url, { headers: { Range: `bytes=0-${n - 1}` } });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const cr = res.headers.get("Content-Range"), size = Number(cr ? cr.split("/")[1] : res.headers.get("Content-Length")) || 0;
  const r = res.body.getReader(), parts = [];
  let got = 0;
  try {
    while (got < n){ const { done, value } = await r.read(); if (done) break; parts.push(value); got += value.length; }
  } finally { r.cancel().catch(() => {}); }
  const head = new Uint8Array(Math.min(got, n));
  let o = 0;
  for (const p of parts){ if (o >= head.length) break; head.set(p.subarray(0, head.length - o), o); o += p.length; }
  return { head, size };
}

function estimateObjBytes(obj){
  const seen = new Set();
  let n = 0;
  obj.traverse((c) => {
    const g = c.geometry;
    if (g && !seen.has(g)){
      seen.add(g);
      for (const at of Object.values(g.attributes)) n += at.array ? at.array.byteLength : 0;
      if (g.index && g.index.array) n += g.index.array.byteLength;
    }
    const mats = Array.isArray(c.material) ? c.material : (c.material ? [c.material] : []);
    for (const m of mats){
      for (const k in m){
        const t = m[k];
        if (!t || !t.isTexture || seen.has(t)) continue;
        seen.add(t);
        const im = t.image;
        if (im && im.width && im.height) n += im.width * im.height * 4 * 1.33; // RGBA + mip chain
      }
    }
  });
  return n;
}

async function cloneModel(obj){
  const { clone } = await import("three/addons/utils/SkeletonUtils.js");
  const c = clone(obj); // also rebinds skinned meshes to the cloned skeleton
  // One clone per material, not per mesh: meshes that shared a material must keep sharing it
  // (the info overlay counts materials by identity, and N copies also cost N shader programs).
  const copies = new Map();
  const dup = (x) => { let y = copies.get(x); if (!y){ y = x.clone(); copies.set(x, y); } return y; };
  c.traverse((m) => {
    if (m.material) m.material = Array.isArray(m.material) ? m.material.map(dup) : dup(m.material);
    // A USD stage's one skeleton sits on its root, for the mixer to find bones before same-named prims
    // (model3d-core.js usdAsSight); a clone does not copy it — the cloned meshes' skeleton is that one.
    if (obj.skeleton && !c.skeleton && m.isSkinnedMesh) c.skeleton = m.skeleton;
  });
  return c;
}

// A splat .ply's header carries per-splat opacity + spherical-harmonic/scale/rotation properties
// that a mesh PLY never has — sniff just the header (a Range request) instead of guessing from
// the extension alone, since .ply is shared between the two file families.
// true / false from the header; null when the header could not be read (a non-ok answer, a network error), so the
// caller does not remember that as "not a splat".
const PLY_SNIFF_BYTES = 8192;
async function sniffPlyIsSplat(url){
  try {
    const res = await fetch(url, { headers: { Range: `bytes=0-${PLY_SNIFF_BYTES - 1}` } });
    if (!res.ok || !res.body) return null;
    // Read only the first PLY_SNIFF_BYTES off the stream and stop — a mesh PLY can be small, but
    // a splat PLY is routinely hundreds of MB, and not every static file server honors Range
    // (in which case res.body still starts with the same header bytes; reading .arrayBuffer()
    // instead would pull the whole file into memory just to look at its header).
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < PLY_SNIFF_BYTES){
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    reader.cancel().catch(() => {});
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks){ buf.set(c, off); off += c.length; }
    return plyHeaderIsSplat(new TextDecoder("ascii").decode(buf));
  } catch {
    return null;
  }
}

// A few built-in procedural "sky" presets (no bundled HDRI, so nothing to fetch) plus support
// for loading any image from disk as an equirectangular environment map.
// ENV_PRESETS (the environment gradients) come from model3d-core.js, shared with the phone app.
// buildEnvTexture (model3d-core.js) bakes one of them into the env map of the lightbox 3D panel's
// "Environment light" (null on failure: the env toggle becomes a no-op).
// "Load any [image] from disk" — a regular equirectangular photo/render works fine through
// PMREMGenerator's fromEquirectangular; no .hdr-specific loader needed.
async function buildEnvTextureFromImage(THREE, renderer, url){
  try {
    const loader = new THREE.TextureLoader();
    const tex = await new Promise((resolve, reject) => loader.load(url, resolve, undefined, reject));
    tex.mapping = THREE.EquirectangularReflectionMapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    const pmrem = new THREE.PMREMGenerator(renderer);
    const rt = pmrem.fromEquirectangular(tex);
    pmrem.dispose();
    tex.dispose();
    return rt.texture;
  } catch (err) {
    console.warn("environment image load failed", err);
    return null;
  }
}

// Base shading (applyBaseMaterial), x-ray (applyXray) and the wireframe overlay (setWireOverlay) live in
// model3d-core.js, shared with the phone app.
// ---- Soft shadows for the lightbox 3D viewer ----------------------------------------------------
// three's own filters blur by a fixed number of shadow-map texels, so a low-res map shows stair
// steps and there is no notion of a light's size. The viewer runs BasicShadowMap (raw depth) and
// this replaces that mode's getShadow() with PCSS: a blocker search finds the average occluder
// depth, the penumbra grows with the receiver-to-blocker distance (contact-hardening), and a
// rotated Vogel disk filters it. A minimum radius of 1.5 texels anti-aliases even a point light.
// light.shadow.radius carries the penumbra radius in shadow-map UV per unit of shadow depth
// (see pcssRadius). A receiver-plane depth bias keeps wide kernels from self-shadowing slopes.
const PCSS_GLSL = `
		float sightIGN( vec2 p ) { return fract( 52.9829189 * fract( dot( p, vec2( 0.06711056, 0.00583715 ) ) ) ); }
		vec2 sightVogel( int i, int n, float phi ) {
			float r = sqrt( ( float( i ) + 0.5 ) / float( n ) );
			float t = float( i ) * 2.399963229728653 + phi;
			return vec2( cos( t ), sin( t ) ) * r;
		}
		float getShadow( sampler2D shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {
			float shadow = 1.0;
			shadowCoord.xyz /= shadowCoord.w;
			shadowCoord.z += shadowBias;
			vec3 ddx = dFdx( shadowCoord.xyz ), ddy = dFdy( shadowCoord.xyz );
			float det = ddx.x * ddy.y - ddx.y * ddy.x;
			vec2 dzduv = abs( det ) > 1e-12 ? vec2( ddy.y * ddx.z - ddx.y * ddy.z, ddx.x * ddy.z - ddy.x * ddx.z ) / det : vec2( 0.0 );
			dzduv = clamp( dzduv, vec2( -2.0 ), vec2( 2.0 ) );
			bool inFrustum = shadowCoord.x >= 0.0 && shadowCoord.x <= 1.0 && shadowCoord.y >= 0.0 && shadowCoord.y <= 1.0;
			if ( inFrustum && shadowCoord.z <= 1.0 ) {
				float texel = 1.0 / shadowMapSize.x;
				float phi = sightIGN( gl_FragCoord.xy ) * PI2;
				float searchR = clamp( shadowRadius * shadowCoord.z, 3.0 * texel, 0.2 );
				float zSum = 0.0, nBlk = 0.0;
				for ( int i = 0; i < 16; i ++ ) {
					vec2 o = sightVogel( i, 16, phi ) * searchR;
					float d = texture2D( shadowMap, shadowCoord.xy + o ).r;
					if ( d < shadowCoord.z + dot( dzduv, o ) - texel * 0.5 ) { zSum += d; nBlk += 1.0; }
				}
				if ( nBlk > 0.0 ) {
					float pen = clamp( shadowRadius * ( shadowCoord.z - zSum / nBlk ), 1.5 * texel, 0.2 );
					float lit = 0.0;
					for ( int i = 0; i < 32; i ++ ) {
						vec2 o = sightVogel( i, 32, phi ) * pen;
						lit += step( shadowCoord.z + dot( dzduv, o ) - texel * 0.5, texture2D( shadowMap, shadowCoord.xy + o ).r );
					}
					shadow = lit / 32.0;
				}
			}
			return mix( 1.0, shadow, shadowIntensity );
		}`;
let softShadowsPatched = null;
function patchSoftShadows(THREE){
  if (softShadowsPatched !== null) return softShadowsPatched;
  softShadowsPatched = false;
  const src = THREE.ShaderChunk.shadowmap_pars_fragment;
  const start = src.indexOf("#else\n\t\tfloat getShadow( sampler2D shadowMap");
  const end = start < 0 ? -1 : src.indexOf("\n\t#endif\n\t#if NUM_POINT_LIGHT_SHADOWS > 0", start);
  if (start < 0 || end < 0){ console.warn("soft shadows: three.js shadow chunk changed, using PCF"); return false; }
  THREE.ShaderChunk.shadowmap_pars_fragment = src.slice(0, start) + "#else" + PCSS_GLSL + src.slice(end);
  return (softShadowsPatched = true);
}
// Penumbra radius (shadow UV per unit shadow depth) for a directional light of angular diameter
// `deg`: a receiver Δ behind its blocker sits in a penumbra of radius Δ·tan(deg/2).
function pcssRadius(cam, deg){
  return (cam.far - cam.near) * Math.tan(Math.max(0, deg) * Math.PI / 360) / Math.max(1e-6, cam.right - cam.left);
}

// Sky brightness (linear luminance) seen along a world direction — what the floor's environment
// shadow is weighted by. Presets mirror buildEnvTexture's gradient; a custom image is read back
// at low resolution in the equirect layout three uses (u = atan2(z, x), v = asin(y)).
function skyLumFromPreset(THREE, colors){
  const top = new THREE.Color(colors.top), hor = new THREE.Color(colors.horizon), bot = new THREE.Color(colors.bottom);
  const tmp = new THREE.Color();
  return (d) => {
    tmp.copy(hor).lerp(d.y >= 0 ? top : bot, Math.min(1, Math.abs(d.y) * 1.6));
    return 0.2126 * tmp.r + 0.7152 * tmp.g + 0.0722 * tmp.b;
  };
}
async function skyLumFromImage(file){
  const W = 128, H = 64;
  const bmp = await createImageBitmap(file);
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const cx = cv.getContext("2d");
  cx.drawImage(bmp, 0, 0, W, H);
  bmp.close?.();
  const px = cx.getImageData(0, 0, W, H).data;
  const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const lum = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) lum[i] = 0.2126 * lin(px[i * 4]) + 0.7152 * lin(px[i * 4 + 1]) + 0.0722 * lin(px[i * 4 + 2]);
  return (d) => {
    const u = Math.atan2(d.z, d.x) / (2 * Math.PI) + 0.5;
    const v = Math.asin(Math.max(-1, Math.min(1, d.y))) / Math.PI + 0.5;
    const col = Math.min(W - 1, Math.max(0, Math.floor(u * W)));
    const row = Math.min(H - 1, Math.max(0, Math.floor((1 - v) * H)));
    return lum[row * W + col];
  };
}

// Floor shadow from the environment and ambient light. three.js lights meshes with them but never
// shadows them, so the floor's share is integrated here: N directions over the upper hemisphere
// (cosine-distributed), each weighted by the sky's radiance there, each rendered as one soft
// shadow map onto a floor-sized texture and summed over a few frames. The result is camera
// independent — it only restarts when the model, explode, sky or its strength changes.
// `vis.texture` holds visibility in .r (1 = open sky): the solid floor uses it as its aoMap
// (which scales exactly the ambient + environment part of its lighting); `overlay` draws it as a
// darkening layer for the shadow-only floor.
// Layers: three picks shadow casters by the *rendering* camera's layers, so each sample is two
// renders — `castCam` (layers LAYER + CASTER_LAYER, an empty frustum so nothing is drawn) only
// refreshes the sample light's shadow map from the casters marked by markCasters(); `cam` (LAYER
// only) then draws the receiver plane with that map. The rig lights sit on layer 0, so neither
// pass re-renders their shadow maps.
function makeSkyOcclusion(THREE, renderer, scene){
  const LAYER = 5, CASTER_LAYER = 6, N = 64, PER_FRAME = 8, RES = 512;
  const accum = new THREE.WebGLRenderTarget(RES, RES, { type: THREE.HalfFloatType, depthBuffer: false });
  const vis = new THREE.WebGLRenderTarget(RES, RES, { depthBuffer: false });
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
  cam.layers.set(LAYER);
  const castCam = new THREE.OrthographicCamera(-1, -1 + 1e-6, 1, 1 - 1e-6, 1e9, 1e9 + 1);
  castCam.layers.set(LAYER);
  castCam.layers.enable(CASTER_LAYER);
  const dummy = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
  cam.up.set(0, 0, -1); // image top = world −Z, matching PlaneGeometry's uv after rotation.x = −π/2
  const light = new THREE.DirectionalLight(0xffffff, 1);
  light.layers.set(LAYER); // only the occlusion passes see it (lights are layer-filtered like meshes)
  light.castShadow = true;
  light.shadow.mapSize.set(1024, 1024);
  scene.add(light, light.target);
  const recvMat = new THREE.ShadowMaterial({
    color: 0xffffff, premultipliedAlpha: true, transparent: true, depthTest: false, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
  });
  const recv = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), recvMat);
  recv.rotation.x = -Math.PI / 2;
  recv.receiveShadow = true;
  recv.layers.set(LAYER);
  scene.add(recv);
  // accum.r = Σ wᵢ·occludedᵢ  →  vis.r = 1 − accum.r / Σ wᵢ (so a partial pass is already a fair estimate)
  const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const resolveMat = new THREE.ShaderMaterial({
    uniforms: { tAcc: { value: accum.texture }, uInv: { value: 0 } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: "uniform sampler2D tAcc; uniform float uInv; varying vec2 vUv; void main(){ gl_FragColor = vec4(vec3(1.0 - clamp(texture2D(tAcc, vUv).r * uInv, 0.0, 1.0)), 1.0); }",
    depthTest: false, depthWrite: false,
  });
  const resolveScene = new THREE.Scene();
  resolveScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), resolveMat));
  const overlayMat = new THREE.ShaderMaterial({
    uniforms: { tVis: { value: vis.texture }, uAlpha: { value: 0 } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: "uniform sampler2D tVis; uniform float uAlpha; varying vec2 vUv; void main(){ gl_FragColor = vec4(0.0, 0.0, 0.0, (1.0 - texture2D(tVis, vUv).r) * uAlpha); }",
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const overlay = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), overlayMat);
  overlay.rotation.x = -Math.PI / 2;
  overlay.visible = false;
  scene.add(overlay);
  // Cosine-distributed directions, visited in a strided order so every partial batch already
  // covers the whole sky. Near-horizon directions are lifted to 6° (their shadows run off the floor).
  const dirs = [];
  for (let k = 0; k < N; k++){
    const i = (k * 23) % N, u = (i + 0.5) / N, phi = i * 2.399963229728653;
    const r = Math.sqrt(u), y = Math.max(Math.sqrt(1 - u), Math.sin(6 * Math.PI / 180));
    dirs.push(new THREE.Vector3(r * Math.cos(phi), y, r * Math.sin(phi)).normalize());
  }
  // Each direction stands for a patch of sky ~sqrt(2π/N) rad wide — rendering it as a light of
  // that size blends the discrete shadows into one smooth one.
  const sampleDeg = Math.sqrt(2 * Math.PI / N) * 180 / Math.PI;
  const weights = new Float32Array(N);
  const center = new THREE.Vector3(), tmpDir = new THREE.Vector3(), prevClear = new THREE.Color();
  let radius = 1, floorY = 0, floorSize = 1, done = N, wDone = 0, wAll = 0;

  function clearVis(){
    const prev = renderer.getRenderTarget();
    renderer.getClearColor(prevClear);
    const prevAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(vis);
    renderer.setClearColor(0xffffff, 1);
    renderer.clear(true, false, false);
    renderer.setRenderTarget(prev);
    renderer.setClearColor(prevClear, prevAlpha);
  }
  clearVis();
  return {
    texture: vis.texture,
    overlay,
    markCasters(root){ root.traverse((c) => c.layers.enable(CASTER_LAYER)); },
    // Model bounds (sphere) and the floor square the texture maps onto.
    fit(c, r, fy, fsize, fx, fz){
      center.copy(c); radius = Math.max(r, 1e-4); floorY = fy; floorSize = fsize;
      recv.position.set(fx, fy, fz); recv.scale.set(fsize, fsize, 1);
      overlay.position.set(fx, fy, fz); overlay.scale.set(fsize, fsize, 1);
      const h = radius * 4 + 1;
      cam.position.set(fx, fy + h, fz);
      cam.lookAt(fx, fy, fz);
      cam.left = -fsize / 2; cam.right = fsize / 2; cam.top = fsize / 2; cam.bottom = -fsize / 2;
      cam.near = h * 0.5; cam.far = h * 1.5;
      cam.updateProjectionMatrix();
    },
    // skyL(dir) = radiance weight of that direction (ambient/π + env). All ~0 → nothing to shadow.
    restart(skyL){
      wAll = 0;
      for (let i = 0; i < N; i++){ weights[i] = Math.max(0, skyL(dirs[i])); wAll += weights[i]; }
      done = 0; wDone = 0;
      if (wAll <= 1e-6){ done = N; clearVis(); }
      return wAll / N; // mean radiance weight → the caller's sky irradiance estimate (× π)
    },
    busy(){ return done < N; },
    step(){
      if (done >= N) return;
      const prevTarget = renderer.getRenderTarget(), prevAuto = renderer.autoClear, prevBg = scene.background;
      renderer.getClearColor(prevClear);
      const prevAlpha = renderer.getClearAlpha();
      const prevShadowAuto = renderer.shadowMap.autoUpdate;
      scene.background = null;
      renderer.autoClear = false;
      if (done === 0){
        renderer.setRenderTarget(accum);
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, false, false);
      }
      const dist = radius * 3;
      const sc = light.shadow.camera;
      sc.left = -radius; sc.right = radius; sc.top = radius; sc.bottom = -radius;
      sc.near = dist - radius; sc.far = dist + radius + floorSize * 2;
      sc.updateProjectionMatrix();
      light.shadow.radius = softShadowsPatched ? pcssRadius(sc, sampleDeg) : 4;
      light.shadow.bias = -0.0005;
      light.shadow.normalBias = 0;
      for (let n = 0; n < PER_FRAME && done < N; n++, done++){
        const w = weights[done];
        if (w <= 0) continue;
        tmpDir.copy(dirs[done]);
        light.position.copy(center).addScaledVector(tmpDir, dist);
        light.target.position.copy(center);
        light.updateMatrixWorld(); light.target.updateMatrixWorld();
        recvMat.opacity = w;
        renderer.shadowMap.autoUpdate = true;
        renderer.setRenderTarget(dummy);
        renderer.render(scene, castCam);
        renderer.shadowMap.autoUpdate = false;
        renderer.shadowMap.needsUpdate = false;
        renderer.setRenderTarget(accum);
        renderer.render(scene, cam);
        wDone += w;
      }
      renderer.shadowMap.autoUpdate = prevShadowAuto;
      resolveMat.uniforms.uInv.value = wDone > 0 ? 1 / wDone : 0;
      renderer.setRenderTarget(vis);
      renderer.render(resolveScene, quadCam);
      renderer.setRenderTarget(prevTarget);
      renderer.autoClear = prevAuto;
      renderer.setClearColor(prevClear, prevAlpha);
      scene.background = prevBg;
    },
    dispose(){
      accum.dispose(); vis.dispose(); dummy.dispose(); recvMat.dispose(); resolveMat.dispose(); overlayMat.dispose();
      recv.geometry.dispose(); overlay.geometry.dispose(); light.shadow.map?.dispose();
    },
  };
}


export function createModel3d(host){
  const store = () => host.store;
  const V = () => host.v3d();
  const T = viewerT(host);   // UI strings (labels.js): the frame's host.t, else English
  // Keyed by elId ("v3d" | "light3d") — the inspector's small preview and the lightbox each run
  // their own independent 3D viewer and can be alive at the same time (the lightbox opens with the
  // inspector still showing the same selection behind it). A single shared controller here used to
  // mean whichever one booted second would dispose() the other's still-loading WebGL context out from
  // under it; for a splat mid-decode that left the lightbox stuck on "Loading model…" forever, since its
  // render loop had already been stopped before it ever got to call mesh.initialized.
  const threeCtls = new Map();

  // With `defer`, the render loop stops now but the GL context is kept alive and a release function
  // is returned for the caller to run later — closeLight() uses it so the canvas isn't torn down
  // while it's still visible during the fade-out.
  function dispose3d(elId, defer){
    // host.onV3DEnvPresetChange/host.onV3DEnvFile are lightbox-only (the settings panel's environment
    // picker) — only clear them when it's the lightbox's own viewer being torn down, not the
    // inspector's, or closing the inspector preview would break the still-open lightbox's picker.
    if (elId === "light3d") host.clearLight3d();
    const ctl = threeCtls.get(elId);
    if (!ctl) return null;
    try { ctl.stop(); } catch {}
    threeCtls.delete(elId);
    if (defer) return () => releaseRenderer(ctl.renderer);
    releaseRenderer(ctl.renderer);
    return null;
  }

  // Relative files a model asks for (an FBX's textures, a .gltf's .bin) resolve against the model's own
  // URL; the store reroutes them to its sibling resources (Sight: /api/model-res, which looks beside the
  // model, in the usual texture folders and among the indexed images). `idle` settles once every
  // sub-resource the loaders kicked off has loaded or failed.
  function makeModelManager(THREE, aid){
    const manager = new THREE.LoadingManager();
    const modify = (u) => store().model.resUrl(aid, u);
    manager.setURLModifier(modify);
    const idle = new Promise((resolve) => { manager.onLoad = resolve; });
    return { manager, idle, modify };
  }

  // A USD file read in the browser (model3d-core.js parseUsd — the phone app's reading, so views agree): a
  // .usd / .usda / .usdc, or a .usdz the server did not convert. A standalone layer's textures are asked for by
  // base name; the manager sends those to the store's sibling resources (Sight: /api/model-res).
  async function loadUsd(THREE, url, aid, onProgress){
    const { USDLoader } = await import("three/addons/loaders/USDLoader.js");
    const { manager, idle, modify } = makeModelManager(THREE, aid);
    manager.setURLModifier((u) => (/^(?:blob:|data:|https?:|\/)/i.test(u) ? modify(u) : store().model.nameUrl(aid, u)));
    let started = false;
    manager.onStart = () => { started = true; };
    const buf = await fetchBufferWithProgress(url, onProgress);
    return await parseUsd(THREE, USDLoader, buf, manager,
      () => (started ? Promise.race([idle, new Promise((r) => setTimeout(r, FBX_TEXTURE_WAIT_MS))]) : null));
  }

  async function loadModel(THREE, url, ext, onProgress, aid){
    const low = (ext || "").toLowerCase();
    if (low === ".glb" || low === ".gltf"){
      const { manager } = makeModelManager(THREE, aid);
      const loader = await gltfLoaderWithDecoders(manager);
      const g = await loader.loadAsync(url, onProgress);
      g.scene.animations = g.animations || [];  // the clips go with the model (cache clones keep them)
      return g.scene;
    }
    if (low === ".usdz"){
      // The server converts a .usdz once (via the optional `pxr` USD library, app/usdz_convert.py) into a plain
      // .glb, which GLTFLoader renders like any glTF. It does not when usd-core is missing, the file does not
      // convert, or the stage is animated (the conversion keeps no animation; HTTP 409) — then the file is read
      // here with three's USDLoader, as the phone app reads it (loadUsd). Its error wins only when both fail.
      // A store with no conversion answers glbUrl null: straight to USDLoader, no request, its own error.
      const glbUrl = store().model.glbUrl?.(aid) ?? null;
      if (glbUrl == null) return await loadUsd(THREE, url, aid, onProgress);
      let why = null;
      try {
        const data = await fetchBufferWithProgress(glbUrl, onProgress);
        const loader = await gltfLoaderWithDecoders();
        const g = await loader.parseAsync(data, "");
        g.scene.animations = g.animations || [];
        return g.scene;
      } catch (e){ why = e; }
      try { return await loadUsd(THREE, url, aid, onProgress); }
      // (409: animated, read here on purpose — this read's own error says what went wrong)
      catch (e){ console.warn("USD", e); throw why && why.status !== 409 ? why : e; }
    }
    if (low === ".usd" || low === ".usda" || low === ".usdc") return await loadUsd(THREE, url, aid, onProgress);
    if (low === ".obj"){
      const { OBJLoader } = await import("three/addons/loaders/OBJLoader.js");
      return await new OBJLoader().loadAsync(url, onProgress);
    }
    if (low === ".fbx"){
      const { FBXLoader } = await import("three/addons/loaders/FBXLoader.js");
      const { manager, idle } = makeModelManager(THREE, aid);
      const obj = await new FBXLoader(manager).loadAsync(url, onProgress);
      // Textures load after the mesh parses; wait for them (bounded) so a thumbnail — or the first
      // frame — isn't taken untextured, then discard the ones that never arrived.
      await Promise.race([idle, new Promise((r) => setTimeout(r, FBX_TEXTURE_WAIT_MS))]);
      dropDeadTextures(obj);
      return obj;
    }
    if (low === ".stl"){
      const { STLLoader } = await import("three/addons/loaders/STLLoader.js");
      return stlMesh(THREE, await new STLLoader().loadAsync(url, onProgress));
    }
    if (low === ".ply"){
      const { PLYLoader } = await import("three/addons/loaders/PLYLoader.js");
      return plyMesh(THREE, await new PLYLoader().loadAsync(url, onProgress));
    }
    return null;
  }

  // ---- In-memory cache of parsed models -------------------------------------------------------------
  // Re-opening the same model (Space, close, Space …) used to re-download and re-parse it every time.
  // Parsed models are kept here up to the same RAM budget as the video cache (Settings → RAM cache; 0 = Auto),
  // least recently used out first. The cache keeps a pristine copy that no viewer ever touches; each
  // viewer gets a clone that shares geometry and textures (the heavy parts) but owns its materials,
  // because the shading / x-ray modes mutate materials in place. Splats are not cached (Spark owns them).
  const modelCache = new Map(); // key -> { obj, bytes }; Map order is recency, oldest first
  const modelPending = new Map(); // key -> Promise<Object3D|null>, so concurrent opens share one load
  let modelCacheBytes = 0;

  function trimModelCache(){
    const limit = host.cacheLimitBytes();
    for (const [k, e] of modelCache){
      if (modelCacheBytes <= limit) break;
      modelCache.delete(k);
      modelCacheBytes -= e.bytes;
    }
  }

  // loadModel() + applyCompanions() through the cache — for the interactive viewer. (Thumbnail
  // rendering stays uncached: it sweeps many models once and would only evict the ones being viewed.)
  function modelCacheKey(aid){
    const a = host.assetById(aid);
    return aid + ":" + (a ? a.mtime : "");
  }

  async function loadModelCached(THREE, url, ext, onProgress, aid){
    const prefix = aid + ":", key = modelCacheKey(aid);
    const hit = modelCache.get(key);
    if (hit){
      modelCache.delete(key);
      modelCache.set(key, hit); // most recently used
      return await cloneModel(hit.obj);
    }
    let p = modelPending.get(key);
    if (!p){
      p = (async () => {
        const obj = await loadModel(THREE, url, ext, onProgress, aid);
        if (!obj) return null;
        await applyCompanions(THREE, obj, aid);
        const bytes = estimateObjBytes(obj);
        if (bytes <= host.cacheLimitBytes()){
          for (const [k, e] of modelCache){ // drop an older version of the same file
            if (k.startsWith(prefix)){ modelCache.delete(k); modelCacheBytes -= e.bytes; }
          }
          modelCache.set(key, { obj, bytes });
          modelCacheBytes += bytes;
          trimModelCache();
        }
        return obj;
      })().finally(() => modelPending.delete(key));
      modelPending.set(key, p);
    }
    const obj = await p;
    return obj ? await cloneModel(obj) : null;
  }

  // asset id -> Promise<boolean>: a header that was read is sniffed at most once per session. A failed read (a non-ok
  // answer, a network error) counts as "not a splat" for that call only and is dropped, so a later call sniffs again
  // (with the store's URL of then); calls while one is in flight share it.
  const _plySplatCache = new Map();
  async function isSplatAsset(aid, ext){
    const low = (ext || "").toLowerCase();
    if (SPLAT_EXT.has(low)) return true;
    if (low !== ".ply") return false;
    let p = _plySplatCache.get(aid);
    if (!p){
      p = sniffPlyIsSplat(store().mediaUrl(aid)).then((r) => {
        if (r === null && _plySplatCache.get(aid) === p) _plySplatCache.delete(aid);
        return r === true;
      });
      _plySplatCache.set(aid, p);
    }
    return await p;
  }

  // Manual "which way is up" for formats that don't say (STL/OBJ/FBX from Z-up tools lie on their
  // side): each click turns the model a quarter turn about X (first click = Z-up -> Y-up). Remembered
  // per asset; thumbnails follow it too (see flushRotatedThumb). USDZ declares its up axis and is
  // already corrected server-side, so this is just the fallback there. Kept by the store (Sight: sight.v3dRot).
  function getModelTurns(aid){ return store().model.turns(aid); }
  function setModelTurns(aid, n){ store().model.setTurns(aid, n); }

  // Saved camera views, per model: { [assetId]: { "1": { p, t, turns }, … } } — Alt+1…9 stores the
  // current view under that digit (overwriting), plain 1…9 recalls it. `p`/`t` are the camera
  // position and orbit target; `turns` is the model's manual 90° turn count at save time, since a
  // turn re-frames the model and a view saved before it would otherwise point at the wrong place.
  // Kept by the store (Sight: sight.v3dCams).
  function getModelCam(aid, slot){ return store().model.cam(aid, slot); }
  function setModelCam(aid, slot, cam){ store().model.setCam(aid, slot, cam); }

  // Camera behaviour that's the same for meshes and splats in the lightbox: fly (WASD on the view
  // axes, Q down / E up on world Y — moves the camera and the orbit target together, so orbiting
  // keeps working from the new spot), frame-all (F) back to the framing the model opened with, and
  // the Alt+1…9 / 1…9 saved views. The caller calls setHome() after every (re)framing and step()
  // once per frame. `turns` is only passed by the mesh viewer, which can be turned in 90° steps.
  function makeCameraRig(THREE, camera, controls, aid, turns){
    const home = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
    const fwd = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    const wish = new THREE.Vector3(), vel = new THREE.Vector3();
    let extent = 1, last = 0;
    const FLY_TAU = 0.18; // seconds; velocity eases toward the wish and back to 0
    // A jump (frame, recall, restore) drops the glide, or the view would immediately slide off.
    const view = (pos, target) => { vel.set(0, 0, 0); camera.position.copy(pos); controls.target.copy(target); controls.update(); };
    // Same notion of "typing" as the 3D key handler: a focused slider or colour well must not stop a fly.
    const flyTyping = () => {
      const el = document.activeElement, tag = el && el.tagName;
      if (tag === "TEXTAREA" || tag === "SELECT") return true;
      return tag === "INPUT" && !["checkbox", "radio", "range", "color", "button"].includes(el.type);
    };
    return {
      setHome(size){
        extent = size || 1;
        vel.set(0, 0, 0); // a reframe (open, turn) is a jump too
        home.pos.copy(camera.position);
        home.target.copy(controls.target);
      },
      frame(){ view(home.pos, home.target); host.toast(T("m3d.frameAll")); },
      // Fit a world-space box (the inspector's selection) keeping the current viewing direction.
      frameBox(box, label){
        const sphere = box.getBoundingSphere(new THREE.Sphere());
        const r = Math.max(sphere.radius, 1e-4);
        // (by the narrower of the two fields of view: a portrait frame's horizontal one; landscape / square: the
        //  vertical, the old expression verbatim so the numbers stay the same)
        const half = camera.aspect > 0 && camera.aspect < 1
          ? Math.atan(Math.tan(camera.fov * Math.PI / 360) * camera.aspect) : camera.fov * Math.PI / 360;
        const dist = r / Math.sin(half) * 1.1;
        const dir = camera.position.clone().sub(controls.target);
        if (dir.lengthSq() < 1e-12) dir.set(0.7, 0.45, 0.7);
        view(sphere.center.clone().addScaledVector(dir.normalize(), dist), sphere.center);
        host.toast(label);
      },
      step(now){
        // Field of view is live from the Camera settings (mesh and splat viewers both call step()).
        const fov = Number(V().camFov) || 50;
        if (camera.fov !== fov){ camera.fov = fov; camera.updateProjectionMatrix(); }
        const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
        last = now;
        // Keep integrating through the glide after the keys come up. Skip only once it has stopped
        // and nothing is held — a released key must not cut the velocity to zero.
        if (!dt || (vel.lengthSq() < 1e-8 * extent * extent && !host.camKeys.size)) return;
        const mods = document.body.classList;
        const go = !host.annot.isOn() && !mods.contains("k-alt") && !mods.contains("k-ctrl") && !flyTyping();
        let f = 0, r = 0, u = 0;
        if (go){
          if (host.camKeys.has("KeyW")) f++;
          if (host.camKeys.has("KeyS")) f--;
          if (host.camKeys.has("KeyD")) r++;
          if (host.camKeys.has("KeyA")) r--;
          if (host.camKeys.has("KeyE")) u++; // world up, not the camera's local up
          if (host.camKeys.has("KeyQ")) u--;
        }
        wish.set(0, 0, 0);
        if (f || r || u){
          camera.getWorldDirection(fwd);
          right.setFromMatrixColumn(camera.matrixWorld, 0);
          wish.copy(fwd).multiplyScalar(f).addScaledVector(right, r).addScaledVector(up, u);
          const len = wish.length();
          if (len > 1e-8) wish.multiplyScalar(1 / len);
        }
        // One factor on the whole wish (Shift uses the same FINE as pan / zoom) so letting go of
        // Shift eases back to full speed instead of stepping.
        wish.multiplyScalar(extent * 0.6 * V().camSpeed * (mods.contains("k-shift") ? FINE : 1));
        vel.lerp(wish, 1 - Math.exp(-dt / FLY_TAU));
        if (vel.lengthSq() < 1e-8 * extent * extent && !(f || r || u)){ vel.set(0, 0, 0); return; }
        camera.position.addScaledVector(vel, dt);
        controls.target.addScaledVector(vel, dt);
      },
      // dispose3d drops the rig while the canvas is still on screen; a leftover velocity would
      // carry the next step if the loop has not stopped yet.
      halt(){ vel.set(0, 0, 0); },
      // Annotations: the camera as plain data, and back (damping is cut so the restored view holds).
      getView(){
        return { p: camera.position.toArray(), t: controls.target.toArray(), fov: camera.fov, turns: turns ? turns.get() : 0 };
      },
      setView(v){
        if (turns && (v.turns || 0) !== turns.get()) turns.set(v.turns || 0);
        if (v.fov && Number(V().camFov) !== v.fov){ V().camFov = v.fov; camera.fov = v.fov; camera.updateProjectionMatrix(); }
        const damp = controls.enableDamping;
        controls.enableDamping = false;
        controls.update();
        view(new THREE.Vector3().fromArray(v.p), new THREE.Vector3().fromArray(v.t));
        controls.enableDamping = damp;
      },
      save(slot){
        const t = turns ? turns.get() : 0;
        setModelCam(aid, slot, { p: camera.position.toArray(), t: controls.target.toArray(), turns: t });
        host.toast(T("m3d.viewSaved", { n: slot }));
      },
      recall(slot){
        const cam = getModelCam(aid, slot);
        if (!cam){ host.toast(T("m3d.viewEmpty", { n: slot })); return; }
        if (turns && (cam.turns || 0) !== turns.get()) turns.set(cam.turns || 0); // re-frames → resets `home` too
        view(new THREE.Vector3().fromArray(cam.p), new THREE.Vector3().fromArray(cam.t));
        host.toast(T("m3d.view", { n: slot }));
      },
    };
  }

  // Applies filename-heuristic companion textures (§4) to materials that loaded without a map —
  // mainly OBJ/FBX files that reference external textures three.js can't resolve on its own here.
  async function applyCompanions(THREE, obj, aid){
    let list = [];
    try { list = await store().model.companions(aid); } catch { return; }
    if (!list.length) return;
    const loader = new THREE.TextureLoader();
    // Awaited (bounded), so a thumbnail rendered right after isn't taken before these arrive.
    const pending = [];
    obj.traverse((child) => {
      const mats = Array.isArray(child.material) ? child.material : (child.material ? [child.material] : []);
      for (const mat of mats){
        for (const c of list){
          if (mat[c.slot]) continue;
          pending.push(loader.loadAsync(store().mediaUrl(c.id)).then((tex) => {
            if (c.slot === "map" || c.slot === "emissiveMap") tex.colorSpace = THREE.SRGBColorSpace;
            mat[c.slot] = tex;
            mat.needsUpdate = true;
          }, () => {}));
        }
      }
    });
    if (pending.length) await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, 15000))]);
  }

  async function boot3d(elId, aid, url, ext, thumbUrl, hostEl){
    dispose3d(elId);
    const el = hostEl || document.getElementById(elId);
    if (!el) return;
    let explodeMap = null; // the model's explode rig once it loads; read by the annotator's stills (renderStill)
    // Paint the loading state — the asset's existing 2D thumbnail as a backdrop, a loading plate
    // on top — and yield a real frame *before* touching THREE/the model parser. Large models
    // parse synchronously on the main thread; without this yield the lightbox's own fade-in and
    // this placeholder both stay queued behind that parse instead of appearing first (the freeze
    // reported in feedback: the whole window hangs, then the lightbox pops in already loaded).
    el.replaceChildren();
    // A model already parsed in the RAM cache (see loadModelCached) has nothing to download, so it
    // gets the thumbnail backdrop without the progress plate. The backdrop itself stays: cloning,
    // shader compilation and texture upload of a mid-size or large model still take a visible moment.
    const cached = modelCache.has(modelCacheKey(aid));
    const loadingEl = document.createElement("div");
    loadingEl.className = "model-loading" + (elId === "light3d" ? " in-bar" : "");
    // Lightbox: the toolbar/gear stay hidden (CSS, .v3d-loading) until endLoading() — see showInLight.
    const lightEl = elId === "light3d" ? el.closest(".light") : null;
    // Cross-fades to the live canvas underneath instead of cutting to it.
    const endLoading = () => {
      lightEl?.classList.remove("v3d-loading");
      loadingEl.classList.add("done");
      setTimeout(() => loadingEl.remove(), 250);
    };
    // The thumbnail is rendered on a transparent background; paint the viewer's own background
    // behind it so the backdrop matches what the canvas will show once the model is up.
    loadingEl.style.backgroundColor = elId === "light3d" ? V().bg : "#0a0a0b";
    if (thumbUrl) loadingEl.style.backgroundImage = `url("${thumbUrl}")`;
    if (!cached) loadingEl.innerHTML = `<div class="plate"><div class="mprog-label ld">${esc(T("m3d.loading"))}</div><div class="mprog indeterminate"><i></i></div></div>`;
    el.appendChild(loadingEl);
    // Real download progress where the loader reports it (byte counts — our own /api/file/ always
    // sends Content-Length, so this is almost always computable) instead of a plate that just sits
    // there with no way to tell "still working" from "hung" on a large model or a slow disk.
    function onModelProgress(evt){
      if (!el.isConnected || !el.contains(loadingEl)) return; // stage moved on
      const bar = loadingEl.querySelector(".mprog"), fill = bar && bar.querySelector("i");
      const lbl = loadingEl.querySelector(".mprog-label");
      if (!bar || !fill) return;
      if (evt && evt.lengthComputable && evt.total){
        bar.classList.remove("indeterminate");
        const pct = Math.round(Math.min(1, evt.loaded / evt.total) * 100);
        fill.style.width = pct + "%";
        if (lbl) lbl.textContent = T("m3d.loadingPct", { n: pct });
      } else {
        bar.classList.add("indeterminate");
        if (lbl) lbl.textContent = T("m3d.loading");
      }
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    if (!el.isConnected || !el.contains(loadingEl)) return; // stage moved on while we yielded
    const isLightbox = elId === "light3d"; // the inspector's small preview keeps the old fixed lighting
    try {
      const THREE = await import("three");
      const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
      const scene = new THREE.Scene();
      const bgColor = new THREE.Color(isLightbox ? V().bg : 0x0a0a0b);
      scene.background = bgColor;
      const w = Math.max(el.clientWidth, 16), h = Math.max(el.clientHeight, 16);
      const camera = new THREE.PerspectiveCamera(50, w / h, 0.01, 2000);
      camera.position.set(2, 1.4, 2.2);
      const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
      // (a preview in the inspector is CSS-zoomed by the interface scale: its own px are drawn ×uiK on screen)
      renderer.setPixelRatio(Math.min(devicePixelRatio * (isLightbox ? 1 : host.uiK()), 3));
      renderer.setSize(w, h);
      // The viewport can change under a live viewer (window resize, a lightbox mask/aspect change) —
      // both render loops call this each frame; it only does work when the host's size actually changed.
      let sizeW = w, sizeH = h;
      const syncSize = () => {
        const cw = el.clientWidth, ch = el.clientHeight;
        if (cw < 16 || ch < 16 || (cw === sizeW && ch === sizeH)) return;
        sizeW = cw; sizeH = ch;
        renderer.setSize(cw, ch);
        camera.aspect = cw / ch;
        camera.updateProjectionMatrix();
      };
      // The frame's aspect for a (re)framing: the size synced first; undefined while the frame is collapsed (a side
      // under 16 px: the camera's aspect is a clamp then, and a home pushed back by it would stay after a resize).
      const frameAspect = () => { syncSize(); return el.clientWidth >= 16 && el.clientHeight >= 16 ? camera.aspect : undefined; };
      el.insertBefore(renderer.domElement, loadingEl);
      renderer.domElement.addEventListener("contextmenu", (e) => e.preventDefault());

      const low = (ext || "").toLowerCase();
      const splat = MODEL_EXT_LOADERS.has(low) ? await isSplatAsset(aid, low) : false;
      if (!el.isConnected || !el.contains(loadingEl)){ // stage moved on during the (possible) header sniff
        releaseRenderer(renderer); // not registered in threeCtls yet, so dispose3d() can't reach it
        return;
      }
      // The Shade toolbar (wireframe/x-ray/base-material/explode) only makes sense for lit
      // meshes — splats are pre-lit, baked spherical-harmonic color with no such controls. The
      // gear/settings panel stays available for both, with different content (see renderV3DPanel).
      if (isLightbox){
        // (a splat keeps only the turn button: .splat hides the rest — splats arrive upside down / Z-up too)
        host.showShade(splat); // (also corrects showInLight()'s extension-only guess for .ply)
      }
      if (splat){
        const controls = new OrbitControls(camera, renderer.domElement); controls.enableDamping = true;
        controls.zoomToCursor = true;
        bind3dZoom(renderer.domElement, controls, THREE);
        let live = true, mesh = null, spark = null, camRig = null;
        const loop = () => {
          if (!live) return;
          requestAnimationFrame(loop);
          syncSize();
          camRig?.step(performance.now());
          controls.update();
          // Live-applied from the Splat settings panel (tint/opacity are shader uniforms — free to
          // update every frame) — lightbox only, same convention the mesh rig uses for V().
          if (mesh && isLightbox){
            const v = V();
            bgColor.set(v.bg);
            mesh.recolor.r = v.splatR; mesh.recolor.g = v.splatG; mesh.recolor.b = v.splatB;
            mesh.opacity = v.splatOpacity;
          }
          renderer.render(scene, camera);
        };
        loop();
        // Spark's workers (sort, LoD — with a copy of an LoD tree) and the splats live until disposed.
        const freeSplat = () => { try { mesh?.dispose(); } catch {} try { if (spark){ clearTimeout(spark.updateTimeoutId); spark.updateTimeoutId = -1; spark.dispose(); } } catch {} mesh = null; spark = null; };
        threeCtls.set(elId, { renderer, stop(){ live = false; freeSplat(); } });
        const { SparkRenderer, SplatMesh } = await import("@sparkjsdev/spark");
        if (!live) return;
        spark = new SparkRenderer({ renderer });
        scene.add(spark);
        // A file over Spark's per-device budget (2.5M splats on a desktop) gets an LoD tree (splatLodFor): at most
        // that many drawn, picked for the camera; a file likely under it gets no LoD options (loads as before).
        const budget = spark.lodSplatCount ?? spark.defaultSplatTarget();
        const hint = await fetchHead(url).then((h) => splatCountHint(low, h.head, h.size)).catch(() => null);
        if (!live) return;
        const m = mesh = new SplatMesh({ url, fileType: SPLAT_FILE_TYPE_BY_EXT[low], onProgress: onModelProgress, ...splatLodFor(hint, budget) });
        scene.add(m);
        try { await m.initialized; } catch (e){ if (live && mesh === m) throw e; return; }
        if (!live || mesh !== m) return; // viewer was torn down (asset switched / lightbox closed) mid-load
        // Most splat exporters (COLMAP/3DGS convention) use a Y-down, Z-forward frame — flip to
        // three.js's Y-up (SPLAT_QUATERNION, shared with the phone app so a view means the same there), then the
        // manual quarter turns about X (as a mesh: turnSplat, getModelTurns), framed from the turned bounds.
        const place = (n) => {
          turnSplat(THREE, m, n);
          const box = splatBox(THREE, m), home = splatHome(THREE, box, frameAspect());
          controls.target.copy(home.t);
          camera.position.copy(home.p);
          camera.near = home.near; camera.far = home.far; camera.updateProjectionMatrix();
          return { box, size: home.size };
        };
        const { box, size } = place(getModelTurns(aid));
        if (isLightbox){
          const info = (b) => {
            const dims = b.getSize(new THREE.Vector3());
            const f = (x) => Number(x.toPrecision(4)).toString();
            host.setSceneInfo({ id: aid, title: T("m3d.scene"), rows: [
              // (a big file: its LoD tree's count — the originals plus the merged nodes)
              [T("m3d.splats"), m.packedSplats?.lodSplats && hint?.exact ? hint.n.toLocaleString("en-US")
                : (splatSource(m)?.numSplats ?? m.numSplats ?? 0).toLocaleString("en-US") + (m.packedSplats?.lodSplats ? " " + T("m3d.lodTree") : "")],
              [T("m3d.bounds"), `${f(dims.x)} × ${f(dims.y)} × ${f(dims.z)}`],
            ] });
          };
          // A turn re-frames the splat (as a mesh's turnTo): the rig's "frame all" home moves with it, and the card's
          // thumbnail is made again (light.rotated, flushRotatedThumb).
          const turnTo = (n) => {
            const L = host.ctl();
            if (!live || !L || mesh !== m) return;
            setModelTurns(aid, n);
            L.rotated = aid;
            const r = place(n);
            camRig.setHome(r.size);
            info(r.box);
          };
          camRig = makeCameraRig(THREE, camera, controls, aid, { get: () => getModelTurns(aid), set: turnTo });
          camRig.setHome(size);
          host.v3dCam = camRig;
          bindAnnot3d(el, aid, camRig, controls, (ex) => renderStill(renderer, scene, camera, explodeMap, ex, onExplodeMoved));
          host.onV3DRotate = () => turnTo((getModelTurns(aid) + 1) & 3);
          info(box);
        }
        endLoading();
        return;
      }

      // --- lighting / floor / environment rig (lightbox only — driven live by V(),
      // see syncRig() below and the settings panel in renderV3DPanel()) -------------------
      let ambientLight, rigLights = [], floor = null, grid = null, floorMatSolid, floorMatShadow, envTex = null;
      let skyOcc = null, skyLum = null, envVersion = 0; // floor shadow from ambient + environment (makeSkyOcclusion)
      let lightDrag = null; // Shift+right-drag on the canvas — rotates all lights + the env map (see below)
      if (isLightbox){
        renderer.shadowMap.enabled = true;
        // Basic = raw depth, filtered by our PCSS getShadow (patchSoftShadows); PCF if the patch can't apply.
        renderer.shadowMap.type = patchSoftShadows(THREE) ? THREE.BasicShadowMap : THREE.PCFShadowMap;
        ambientLight = new THREE.AmbientLight(0xffffff, V().ambient);
        scene.add(ambientLight);
        for (let i = 0; i < 3; i++){
          const l = new THREE.DirectionalLight(0xffffff, 1);
          l.castShadow = true;
          l.shadow.mapSize.set(2048, 2048);
          scene.add(l, l.target);
          rigLights.push(l);
        }
        // transparent: the floor fades out while explode pushes parts below it (see syncRig)
        floorMatSolid = new THREE.MeshStandardMaterial({ color: 0x17171b, roughness: 1, transparent: true });
        floorMatShadow = new THREE.ShadowMaterial({ opacity: V().shadowStrength });
        floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), floorMatSolid);
        floor.rotation.x = -Math.PI / 2;
        floor.receiveShadow = true;
        floor.visible = false;
        scene.add(floor);
        grid = new THREE.GridHelper(1, 20, 0x4a4a54, 0x26262c);
        grid.visible = false;
        scene.add(grid);
        envTex = buildEnvTexture(THREE, renderer, ENV_PRESETS[V().envPreset] || ENV_PRESETS.studio);
        skyLum = skyLumFromPreset(THREE, ENV_PRESETS[V().envPreset] || ENV_PRESETS.studio);
        skyOcc = makeSkyOcclusion(THREE, renderer, scene);
        floorMatSolid.aoMap = skyOcc.texture; // scales only the floor's ambient + environment light
        // The settings panel's environment picker (renderV3DPanel) calls through these — it has
        // no direct access to the renderer/scene living in this closure.
        host.onV3DEnvPresetChange = (name) => {
          if (!live) return;
          const tex = buildEnvTexture(THREE, renderer, ENV_PRESETS[name] || ENV_PRESETS.studio);
          if (envTex) envTex.dispose();
          envTex = tex;
          skyLum = skyLumFromPreset(THREE, ENV_PRESETS[name] || ENV_PRESETS.studio);
          envVersion++;
        };
        host.onV3DEnvFile = async (file) => {
          const url = URL.createObjectURL(file);
          try {
            const tex = await buildEnvTextureFromImage(THREE, renderer, url);
            if (!live || !tex) return;
            if (envTex) envTex.dispose();
            envTex = tex;
            try { skyLum = await skyLumFromImage(file); } catch { skyLum = () => 0.5; }
            envVersion++;
          } finally {
            URL.revokeObjectURL(url);
          }
        };
        // Shift+right-click-drag rotates all lights + the environment map around the vertical axis (across) or
        // raises / lowers all lights (up / down, whichever axis the drag starts along: lightPitch, added to each light's elevation; the environment
        // map only turns, a tilted horizon would look wrong). Registered before OrbitControls binds its own
        // pointerdown below, so on the shared
        // canvas element this handler runs first and can stopImmediatePropagation() to keep
        // OrbitControls from also starting a dolly drag for the same gesture.
        renderer.domElement.addEventListener("pointerdown", (e) => {
          if (e.button !== 2 || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          lightDrag = { x: e.clientX, y: e.clientY, yaw0: V().lightYaw, pitch0: V().lightPitch ?? 0, axis: null };
          renderer.domElement.setPointerCapture(e.pointerId);
          setCursor(renderer.domElement, "gesture", "rotate");
        });
        renderer.domElement.addEventListener("pointermove", (e) => {
          if (!lightDrag) return;
          // The drag keeps the axis it starts along (past 6 px), so a turn does not tilt the lights by its wobble
          // and a raise does not turn them; a new press for the other axis.
          const ddx = e.clientX - lightDrag.x, ddy = e.clientY - lightDrag.y;
          if (!lightDrag.axis){
            if (Math.hypot(ddx, ddy) < 6) return;
            lightDrag.axis = Math.abs(ddx) >= Math.abs(ddy) ? "x" : "y";
          }
          if (lightDrag.axis === "y"){
            V().lightPitch = Math.min(90, Math.max(-90, lightDrag.pitch0 - ddy * 0.5));
            host.saveV3D();
            return;
          }
          let yaw = (lightDrag.yaw0 + ddx * 0.5) % 360;
          if (yaw > 180) yaw -= 360; else if (yaw < -180) yaw += 360;
          V().lightYaw = yaw;
          host.saveV3D();
        });
        const endLightDrag = () => { if (lightDrag) setCursor(renderer.domElement, "gesture", null); lightDrag = null; };
        renderer.domElement.addEventListener("pointerup", endLightDrag);
        renderer.domElement.addEventListener("pointercancel", endLightDrag);
      } else {
        scene.add(new THREE.AmbientLight(0xffffff, 0.7));
        const dir = new THREE.DirectionalLight(0xffffff, 0.9); dir.position.set(3,5,2); scene.add(dir);
      }

      // Ctrl+right-drag drives the explode amount (right / up = further apart, 400 px = full range)
      // instead of dollying. Bound before OrbitControls so stopImmediatePropagation() keeps it from
      // starting its own right-button drag for the same gesture.
      let explodeDrag = null;
      renderer.domElement.addEventListener("pointerdown", (e) => {
        if (e.button !== 2 || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!explodeMap) return;
        explodeDrag = { x: e.clientX, y: e.clientY, v0: V().explode };
        renderer.domElement.setPointerCapture(e.pointerId);
      });
      renderer.domElement.addEventListener("pointermove", (e) => {
        if (!explodeDrag) return;
        const d = (e.clientX - explodeDrag.x) - (e.clientY - explodeDrag.y);
        const val = Math.min(1, Math.max(0, explodeDrag.v0 + d / 400));
        if (val === V().explode) return;
        V().explode = val;
        host.saveV3D();
        host.annot.explodeChanged(val);
        host.ctl()?.explodeSlider?.set(val);
        host.toast(T("m3d.explode", { n: Math.round(val * 100) }));
      });
      const endExplodeDrag = () => { explodeDrag = null; };
      renderer.domElement.addEventListener("pointerup", endExplodeDrag);
      renderer.domElement.addEventListener("pointercancel", endExplodeDrag);

      const controls = new OrbitControls(camera, renderer.domElement); controls.enableDamping = true;
      // Match the pan/zoom convention every other viewer here uses (middle-drag pan, right-drag + wheel zoom,
      // or swapped by the theme's zoomButton: bind3dZoom sets the buttons) — left stays orbit/rotate since 2D
      // viewers have no equivalent for that.
      controls.zoomToCursor = true; // zoom toward the pointer, not the orbit target
      bind3dZoom(renderer.domElement, controls, THREE);
      // Click picking (a left click that didn't move — a drag is an orbit / pan): Ctrl+click selects
      // the mesh under the cursor (same selection as the info panel's Meshes list, Ctrl+click it
      // again to deselect); a click on empty space clears whatever is selected (mesh, material or
      // texture). A plain click on the model does nothing.
      let pickDown = null;
      renderer.domElement.addEventListener("pointerdown", (e) => {
        pickDown = e.button === 0 && !e.altKey ? { x: e.clientX, y: e.clientY } : null;
      });
      renderer.domElement.addEventListener("pointerup", (e) => {
        const d = pickDown;
        pickDown = null;
        if (!d || e.button !== 0 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
        pickMeshAt(e.clientX, e.clientY, (e.ctrlKey || e.metaKey) && !e.shiftKey); // exact modifiers (Alt is excluded above)
      });
      // Also the annotator's: with its select tool a Ctrl-press is its box-select, so a Ctrl-click that did
      // not become a box on empty drawing space is handed back here (bindAnnot3d pickMesh).
      function pickMeshAt(cx, cy, ctrl){
        const ins = host.v3dInspect, L = host.ctl();
        if (!ins || !L || ins.aid !== L.id) return;
        if (!ctrl && !ins.sel) return;
        const r = renderer.domElement.getBoundingClientRect();
        const ray = new THREE.Raycaster();
        ray.setFromCamera(new THREE.Vector2((cx - r.left) / r.width * 2 - 1, -((cy - r.top) / r.height) * 2 + 1), camera);
        const hit = ray.intersectObjects(ins.meshes.map((m) => m.c).filter((c) => c.visible), false)[0];
        const i = hit ? ins.meshes.findIndex((m) => m.c === hit.object) : -1;
        if (i < 0) host.setInspectSel(null);
        else if (ctrl) host.setInspectSel(ins.sel && ins.sel.kind === "mesh" && ins.sel.i === i ? null : { kind: "mesh", i }, true);
      }

      let obj = null, origMats = null, rigRadius = 5;
      let shadeApplied = { base: null, wire: null, xray: null, explode: null, solid: null };
      const D2R = Math.PI / 180;
      // Shadow frusta hug the model's bounding sphere (the old ±diagonal box wasted half the map's
      // texels, which showed as stair steps) and are refitted when explode moves parts around.
      const rigCenter = new THREE.Vector3(), rigDir = new THREE.Vector3(), skyDir = new THREE.Vector3();
      let rigR = 1, rigDist = 5, floorSpan = 3, fitVersion = 0, occKey = "", eInd = 0;
      let floorFade = 1, fadeTarget = 1, fadeRange = 1, lastSync = performance.now();
      function fitShadows(box){
        const sphere = box.getBoundingSphere(new THREE.Sphere());
        rigCenter.copy(sphere.center);
        rigR = Math.max(sphere.radius, 1e-4);
        rigDist = Math.max(rigRadius, rigR * 3);
        rigLights.forEach((l) => {
          const sc = l.shadow.camera;
          sc.left = -rigR; sc.right = rigR; sc.top = rigR; sc.bottom = -rigR;
          // far reaches past the whole floor so long, low-light shadows are still inside the map
          sc.near = Math.max(1e-3, rigDist - rigR * 1.05); sc.far = rigDist + rigR + floorSpan * 1.5;
          sc.updateProjectionMatrix();
          l.shadow.bias = -0.0001;
          l.shadow.normalBias = rigR * 2 / l.shadow.mapSize.x * 1.5;
        });
        skyOcc.fit(sphere.center, rigR, floor.position.y, floorSpan, floor.position.x, floor.position.z);
        fitVersion++;
      }
      // Explode: parts pushed below the floor make its shadow meaningless — fade the floor (and grid,
      // shadows) out by how deep the lowest part has sunk, over ~15% of the model's size.
      function onExplodeMoved(){
        obj.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(obj);
        const below = floor.position.y - box.min.y;
        const t = Math.min(1, Math.max(0, below / fadeRange));
        fadeTarget = 1 - t * t * (3 - 2 * t);
        fitShadows(box);
      }
      function syncRig(){
        const v = V();
        const now = performance.now();
        floorFade += (fadeTarget - floorFade) * (1 - Math.exp(-(now - lastSync) / 120));
        if (Math.abs(fadeTarget - floorFade) < 0.002) floorFade = fadeTarget;
        lastSync = now;
        bgColor.set(v.bg);
        tintGrid(THREE, grid, v.bg);  // the grid's colours follow the backdrop (model3d-core.js gridColors)
        let eDir = 0; // direct irradiance on the (upward-facing) floor, for the shadow-only mix below
        for (let i = 0; i < 3; i++){
          const l = rigLights[i], n = i + 1;
          const on = v["l" + n + "on"];
          l.visible = on;
          if (!on) continue;
          l.intensity = v["l" + n + "i"];
          l.color.set(v["l" + n + "color"]);
          const az = (v["l" + n + "az"] + v.lightYaw) * D2R;
          const el2 = Math.min(90, Math.max(-90, v["l" + n + "el"] + (v.lightPitch ?? 0))) * D2R; // (Raise all: clamped at the poles)
          const dir = rigDir.set(Math.cos(el2) * Math.sin(az), Math.sin(el2), Math.cos(el2) * Math.cos(az));
          if (v.anchor === "camera") dir.applyQuaternion(camera.quaternion);
          // A directional light only has a direction — anchoring it on the model (not the orbit
          // target) keeps the model inside its shadow frustum however far the view is panned.
          l.position.copy(rigCenter).addScaledVector(dir, rigDist);
          l.target.position.copy(rigCenter);
          const sizeDeg = v["l" + n + "size"] ?? 0;
          l.shadow.radius = softShadowsPatched ? pcssRadius(l.shadow.camera, sizeDeg) : 1 + sizeDeg / 3;
          eDir += l.intensity * Math.max(0, dir.y);
        }
        ambientLight.intensity = v.ambient;
        const envOn = !!(v.env && envTex);
        const showFloor = v.floor && floorFade > 0.003;
        floor.visible = showFloor;
        grid.visible = v.grid && floorFade > 0.003;
        grid.material.opacity = floorFade;
        floorMatSolid.opacity = floorFade;
        const wantMat = v.shadowOnly ? floorMatShadow : floorMatSolid;
        if (floor.material !== wantMat) floor.material = wantMat;
        // Floor shadow from the sky (ambient + environment), restarted when anything it depends on
        // changes. A custom env image isn't symmetric around Y, so its yaw matters too.
        if (showFloor && obj){
          const yaw = v.lightYaw * D2R, cy = Math.cos(yaw), sy = Math.sin(yaw);
          const key = [envOn, envVersion, v.envStrength, v.ambient, v.envPreset === "custom" ? v.lightYaw : 0, fitVersion].join("|");
          if (key !== occKey){
            occKey = key;
            const ambL = v.ambient / Math.PI;
            // the env lookup direction is Ry(−yaw)·dir (three's envMapRotation for PMREM maps)
            eInd = Math.PI * skyOcc.restart((d) => ambL + (envOn ? v.envStrength * skyLum(skyDir.set(d.x * cy - d.z * sy, d.y, d.x * sy + d.z * cy)) : 0));
          }
          skyOcc.step();
        }
        // Shadow-only floor: its darkness is the light that fails to reach it — direct shadows weigh
        // by the direct lights' share, the sky shadow by the ambient + environment share.
        const directShare = eDir / Math.max(1e-6, eDir + eInd);
        floorMatShadow.opacity = v.shadowStrength * directShare * floorFade;
        skyOcc.overlay.visible = showFloor && v.shadowOnly;
        skyOcc.overlay.material.uniforms.uAlpha.value = v.shadowStrength * (1 - directShare) * floorFade;
        scene.environment = envOn ? envTex : null;
        scene.environmentIntensity = v.envStrength;
        scene.environmentRotation.y = v.lightYaw * D2R;
        if (obj){
          if (shadeApplied.base !== v.shadeBase){
            applyBaseMaterial(THREE, obj, origMats, v.shadeBase, { color: v.solidColor, rough: v.solidRough, metal: v.solidMetal });
            shadeApplied.base = v.shadeBase;
            shadeApplied.xray = null; // materials were just swapped — force xray to reapply onto them
            shadeApplied.solid = null;
          }
          // Solid material settings are live: retint the Solid materials in place when they change.
          const solidKey = v.shadeBase === "solid" ? v.solidColor + "|" + v.solidMetal + "|" + v.solidRough : null;
          if (solidKey && shadeApplied.solid !== solidKey){
            obj.traverse((c) => {
              // (an array: a multi-material mesh with a cut-out part has one Solid material per group)
              for (const m of [].concat((c.isMesh && c.material) || [])){
                if (!m || !m.userData._v3dSolid) continue;
                m.color.set(v.solidColor);
                m.metalness = v.solidMetal;
                m.roughness = v.solidRough;
              }
            });
            shadeApplied.solid = solidKey;
          }
          if (shadeApplied.xray !== v.xrayOn){
            applyXray(obj, v.xrayOn);
            shadeApplied.xray = v.xrayOn;
          }
          if (shadeApplied.wire !== v.wireOn){
            setWireOverlay(THREE, obj, v.wireOn);
            shadeApplied.wire = v.wireOn;
          }
          if (explodeMap && shadeApplied.explode !== v.explode){
            applyExplode(explodeMap, v.explode);
            shadeApplied.explode = v.explode;
            onExplodeMoved();
          }
        }
      }

      let live = true, camRig = null, lastT = performance.now();
      const loop = () => {
        if (!live) return;
        requestAnimationFrame(loop);
        syncSize();
        const now = performance.now(), dt = (now - lastT) / 1000;
        lastT = now;
        if (isLightbox && host.v3dAnim && host.v3dAnim.aid === aid && host.v3dAnim.a.tick(dt)) host.paintAnimBar();
        if (isLightbox) syncRig();
        camRig?.step(performance.now());
        controls.update();
        renderer.render(scene, camera);
      };
      loop();
      threeCtls.set(elId, { renderer, stop(){ live = false; } });
      if (!MODEL_EXT_LOADERS.has(low)){
        el.innerHTML = `<div class="ph">${esc(T("m3d.external", { ext: low.slice(1) || "3D" }))}</div>`;
        lightEl?.classList.remove("v3d-loading");
        return;
      }
      try {
        obj = await loadModelCached(THREE, url, ext, onModelProgress, aid);
      } catch (err){
        // Said on the plate: left alone, a failed load would keep the loading state for ever, with no reason.
        console.warn("3D viewer", err);
        live = false; // stops the render loop: a canvas that will not show a model needs no frames
        el.innerHTML = `<div class="ph">${esc(T("m3d.cannotOpen", { ext: low.slice(1) || "3D", why: String(err?.message || err) }))}</div>`;
        lightEl?.classList.remove("v3d-loading");
        return;
      }
      if (!live) return; // viewer was torn down (asset switched / lightbox closed) mid-load
      if (!obj){
        el.innerHTML = `<div class="ph">${esc(T("m3d.external", { ext: low.slice(1) || "3D" }))}</div>`;
        lightEl?.classList.remove("v3d-loading");
        return;
      }
      const basePose = { q: obj.quaternion.clone(), p: obj.position.clone() };
      const applyTurns = (n) => applyModelTurns(THREE, obj, basePose, n);
      applyTurns(getModelTurns(aid));
      // (the frame's aspect: a portrait frame is framed from further back so the model fits across)
      frameObject3d(THREE, obj, scene, camera, controls.target, frameAspect());
      // Floor / grid / shadow frustum all depend on the model's bounds, so a turn re-runs this.
      const fitRig = () => {
        // The floor sits under the assembled model: measure with explode undone, then put it back.
        if (explodeMap){ applyExplode(explodeMap, 0); obj.updateMatrixWorld(true); }
        const box = new THREE.Box3().setFromObject(obj);
        const size = box.getSize(new THREE.Vector3()).length() || 1;
        const c = box.getCenter(new THREE.Vector3());
        rigRadius = size * 1.6;
        floorSpan = size * 3;
        fadeRange = size * 0.15;
        floor.geometry.dispose();
        floor.geometry = new THREE.PlaneGeometry(floorSpan, floorSpan);
        floor.position.set(c.x, box.min.y, c.z);
        scene.remove(grid);
        grid.geometry.dispose();
        grid.material.dispose();
        grid = new THREE.GridHelper(floorSpan, 20, 0x4a4a54, 0x26262c);
        grid.material.transparent = true;
        grid.visible = V().grid;
        grid.position.set(c.x, box.min.y + Math.max(0.001, size * 0.002), c.z);
        scene.add(grid);
        if (explodeMap){ applyExplode(explodeMap, V().explode); onExplodeMoved(); }
        else fitShadows(box);
        return { box, size };
      };
      if (isLightbox){
        const { box, size } = fitRig();
        // A turn re-frames the model, so it also moves the camera rig's "frame all" home. Saved
        // views that were taken at a different turn call this to put the model back that way first.
        const turnTo = (n) => {
          const L = host.ctl();
          if (!live || !L) return;
          setModelTurns(aid, n);
          L.rotated = aid;
          applyTurns(n);
          camRig.setHome(frameObject3d(THREE, obj, scene, camera, controls.target, frameAspect()));
          fitRig();
        };
        camRig = makeCameraRig(THREE, camera, controls, aid, { get: () => getModelTurns(aid), set: turnTo });
        camRig.setHome(size);
        host.v3dCam = camRig;
        host.onV3DRotate = () => turnTo((getModelTurns(aid) + 1) & 3);
        obj.traverse((c) => { if (c.isMesh){ c.castShadow = true; c.receiveShadow = true; } });
        skyOcc.markCasters(obj);
        origMats = new Map();
        obj.traverse((c) => { if (c.isMesh) origMats.set(c, c.material); });
        // Explode rig (explosion graph per assembly level, see buildExplodeRig). Solved with the
        // model assembled; turns are applied above it, so they never invalidate it.
        explodeMap = buildExplodeRig(THREE, obj);
        // A single-mesh model has nothing to pull apart — hide the slider (and its separator) rather
        // than offer a control that does nothing.
        host.showExplode(!!explodeMap);
        // Animation clips (glTF / FBX): played by the shared animator, which keeps the explode rig on the pose.
        host.v3dAnim?.a.dispose();
        const anim = createAnimator(THREE, obj, { rig: () => explodeMap, explode: () => V().explode, onChange: () => host.paintAnimBar() });
        host.v3dAnim = anim ? { aid, a: anim } : null;
        host.paintAnimBar();
        shadeApplied = { base: null, wire: null, xray: null, explode: null, solid: null }; // force the next syncRig() to (re)apply everything
        syncRig();
        host.v3dInspect = host.makeInspector(THREE, renderer, scene, obj, origMats, aid);
        host.setSceneInfo(host.v3dInspect.summary);
        host.syncUvPane();
        // After explode / anim / the inspector: bind3d paints the note stills (hidden meshes, pose, explode).
        bindAnnot3d(el, aid, camRig, controls, (ex) => renderStill(renderer, scene, camera, explodeMap, ex, onExplodeMoved), pickMeshAt);
      }
      // Keep the thumbnail cover up until the model has actually been drawn. The first frame with the
      // model compiles its shaders and uploads its textures, which blocks the main thread; lifting the
      // cover before that showed an empty grey canvas for as long as it took. The render loop's rAF is
      // queued before ours, so it draws the model in the first of these frames, under the cover.
      // (Not renderer.compileAsync(): it never resolved here for a large model — the live loop swaps
      // material programs while it polls the old ones.)
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      if (!live) return;
      endLoading();
    } catch (err) {
      el.innerHTML = `<div class="ph">${esc(T("m3d.failed"))}</div>`;
      if (el.isConnected) lightEl?.classList.remove("v3d-loading");
      console.warn(err);
    }
  }

  // The lightbox 3D viewer hands its camera and a synchronous frame grab to the annotator.
  // Zoom in the 3D viewer follows the viewer-wide zoom settings (Speed, Zoom button, Invert) like the 2D viewers.
  // OrbitControls' own wheel / right-drag / pinch dolly is switched off (enableZoom); the wheel and a plain
  // right-drag call dollyOut with the same factor the 2D viewers compute (exp of the same delta), so one setting
  // changes every zoom. A two-finger pinch is handled here too (speed only: its direction is the finger gap).
  // The theme's zoomButton "middle" swaps the buttons: the middle drag zooms here and OrbitControls pans with the
  // right one. Its mouseButtons are set from the theme on every press, in the capture phase (OrbitControls'
  // own pointerdown is bound earlier, at its construction, so a bubble listener here would come too late).
  // The Ctrl / Shift right-drags are taken by their own handlers, which are bound before this one and stop the
  // event; any other right-drag (Alt included) zooms here, as OrbitControls' right-drag did (zoomButton "right").
  // Zoom toward the pointer for the splat viewer (controls.zoomToCursor), as OrbitControls did.
  // Cursors (cursors.js) for every 3D drag of both viewers: OrbitControls' own (left = rotate; middle, or a modified
  // left = pan) from its start / end events, and the right-drag zoom here (zoom-in / zoom-out by direction).
  function bind3dZoom(el, controls, THREE){
    controls.enableZoom = false;
    const zoomBtn = () => dragButtons(host.theme()).zoom;
    const syncButtons = () => {
      const mid = zoomBtn() === 1; // (DOLLY with enableZoom off: OrbitControls leaves that button to us)
      controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: mid ? THREE.MOUSE.DOLLY : THREE.MOUSE.PAN, RIGHT: mid ? THREE.MOUSE.PAN : THREE.MOUSE.DOLLY };
    };
    syncButtons();
    el.addEventListener("pointerdown", (e) => { if (e.pointerType !== "touch") syncButtons(); }, true);
    const ORBIT_CUR = { 0: "rotate", 2: "pan" }; // OrbitControls' _STATE: ROTATE 0, PAN 2 (touch states: no cursor)
    controls.addEventListener("start", () => setCursor(el, "gesture", ORBIT_CUR[controls.state] || null));
    controls.addEventListener("end", () => { if (!rdrag) setCursor(el, "gesture", null); });
    // The zoom factors and the finger tracking are viewer-input.js's, shared with the 2D viewers; the dolly stays
    // incremental (each move relative to the camera's distance then), which is the same as anchoring at the press.
    let rdrag = null;
    const touches = pinchTracker(); // two touch pointers are a pinch
    const dolly = (f) => controls.dollyOut(f); // f > 1 zooms in, as in the 2D viewers
    const anchor = (x, y) => { if (controls.zoomToCursor) controls._updateZoomParameters?.(x, y); };
    el.addEventListener("wheel", (e) => {
      e.preventDefault();
      anchor(e.clientX, e.clientY);
      dolly(zoomFactorWheel(wheelDelta(e), host.theme(), e.shiftKey)); // (Shift: slower)
    }, { passive: false });
    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch"){ touches.down(e); return; }
      if (e.button !== zoomBtn()) return;
      e.preventDefault();
      rdrag = { id: e.pointerId, x: e.clientX, y: e.clientY, zf: 1 };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch" && touches.has(e.pointerId)){
        const s = touches.move(e);
        // (3D keeps its pinch speed: the finger ratio raised to the theme's zoomSpeed)
        if (s && touches.size === 2){ anchor(s.x + s.dx, s.y + s.dy); dolly(s.factor ** (host.theme().zoomSpeed ?? 1)); }
        return;
      }
      if (!rdrag || e.pointerId !== rdrag.id) return;
      const dx = e.clientX - rdrag.x, dy = e.clientY - rdrag.y;
      rdrag.x = e.clientX; rdrag.y = e.clientY;
      anchor(e.clientX, e.clientY);
      // (Shift held mid-drag: slower. A Shift+right press on a mesh turns the lights instead and never gets here.)
      const f = zoomFactorDrag(dx, dy, host.theme(), e.shiftKey);
      rdrag.zf *= f; // (the cursor: which way the drag zooms in total since the press)
      if (rdrag.zf !== 1) setCursor(el, "gesture", zoomCursor(rdrag.zf));
      dolly(f);
    });
    const endPointer = (e) => {
      touches.up(e);
      if (rdrag && rdrag.id === e.pointerId){ rdrag = null; setCursor(el, "gesture", null); }
    };
    el.addEventListener("pointerup", endPointer);
    el.addEventListener("pointercancel", endPointer);
  }

  // The frame an annotator still is taken from. `ex` is a view's explode (null / undefined: the live amount).
  // When it differs, the parts are moved there and `refit` (the floor fade and shadow fit of boot3d) is run,
  // and both are put back in `finally`, so an exception cannot leave the viewer at the view's explode.
  function renderStill(renderer, scene, camera, rig, ex, refit){
    const live = V().explode;
    const alt = !!rig && ex != null && ex !== live;
    if (!alt){ renderer.render(scene, camera); return renderer.domElement; }
    try {
      applyExplode(rig, ex);
      refit?.();
      renderer.render(scene, camera);
    } finally {
      applyExplode(rig, live);
      refit?.();
    }
    return renderer.domElement;
  }

  function bindAnnot3d(el, aid, rig, controls, capture, pick){
    const damp = controls.enableDamping;
    // The 3D viewer as annotate.js binds it (viewers/viewer.js): its surface is the 3D host element.
    host.annot.bind({
      kind: "model3d", surface: el,
      aid, host: el, capture,
      getCam: () => rig.getView(),
      setCam: (v) => rig.setView(v),
      // The meshes hidden by H / Ctrl+H / Alt+H, as their indices in the inspector's list (null: no inspector
      // for this model). A view records them; setHidden shows a view's meshes again.
      getHidden: () => {
        if (!host.v3dInspect || host.v3dInspect.aid !== aid) return null;
        return host.v3dInspect.meshes.flatMap((m, i) => (m.c.visible ? [] : [i]));
      },
      setHidden: (list) => {
        if (!host.v3dInspect || host.v3dInspect.aid !== aid) return;
        host.v3dInspect.meshes.forEach((m, i) => { m.c.visible = !list.includes(i); });
        host.renderLightInfo();
      },
      // While annotating, orbit damping is off: the camera must stop exactly where the drawing was made.
      annotating: (on) => { controls.enableDamping = on ? false : damp; },
      // The viewer's click pick at a client point: (cx, cy, ctrl) — ctrl picks, otherwise only clears (absent for splats).
      pickMesh: pick || undefined,
      // The animation pose ({clip, t}; null: no clips) — a view keeps the one it was made at (FORMAT.md ctx.anim).
      getAnim: () => (host.v3dAnim && host.v3dAnim.aid === aid ? host.v3dAnim.a.state() : null),
      setAnim: (s) => { if (host.v3dAnim && host.v3dAnim.aid === aid) host.v3dAnim.a.set(s); },
      // fn() with the model at pose s, then the live pose back (playing again if it was).
      withAnim: (s, fn) => {
        const A = host.v3dAnim && host.v3dAnim.aid === aid ? host.v3dAnim.a : null;
        if (!A || !s) return fn();
        const keep = { clip: A.clip, t: A.time, playing: A.playing };
        A.set(s);
        try { return fn(); } finally { A.set(keep); if (keep.playing) A.play(); }
      },
      getAnimState: () => { const A = host.v3dAnim && host.v3dAnim.aid === aid ? host.v3dAnim.a : null; return A ? { clip: A.clip, t: A.time, playing: A.playing } : null; },
      pauseAnim: () => { if (host.v3dAnim && host.v3dAnim.aid === aid) host.v3dAnim.a.pause(); },
      setAnimState: (k) => { const A = host.v3dAnim && host.v3dAnim.aid === aid ? host.v3dAnim.a : null; if (A && k){ A.set(k); if (k.playing) A.play(); } },
    });
  }


  // The viewer interface's mount (viewers/viewer.js): the stage gets the 3D host element and the model loads into
  // it (boot3d, async). The annotator is bound once the model is up (bindAnnot3d → host.annot.bind).
  function mountModel3d(stage, a){
    stage.innerHTML = `<div class="view3d" id="light3d"></div>`;
    const el = stage.firstElementChild;
    boot3d("light3d", a.id, store().mediaUrl(a.id), a.ext, host.thumbSrc(a), el);
    return { kind: "model3d", asset: a, surface: el, destroy: () => dispose3d("light3d") };
  }

  return {
    mountModel3d, boot3d, dispose3d, loadModel, loadModelCached, applyCompanions, isSplatAsset, trimModelCache,
    getModelTurns, setModelTurns, getModelCam, setModelCam, makeCameraRig, bind3dZoom, renderStill,
  };
}

export { MODEL_EXT_LOADERS, SPLAT_EXT };
