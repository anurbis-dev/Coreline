// The 3D frame of the review screen (ADR-0040, R2b of Sight's docs/PLAN-coreline.md): the hooks Sight's 3D viewer
// (vendor/sight/viewers/model3d.js, createModel3d(host)) reads from its frame, the store's `model` namespace, the
// shading / turn / explode toolbar and the 3D keys. Sight's lightbox keeps these in its index.html; this is
// Coreline's version of that frame, kept small: no settings panel, UV pane or full mesh inspector.

import { t } from "../i18n/index.js";
import { h } from "./dom.js";
import { readPersonal, writePersonal } from "./personal-storage.js";

/**
 * The 3D look on this device (Sight's DEFAULT_V3D): lights, floor, shading, explode, camera. Personal, never a view's.
 * A view keeps only its camera, hidden meshes, explode and pose (FORMAT.md 3D ctx).
 */
export const DEFAULT_V3D = Object.freeze({
  bg: "#0a0a0b",
  l1on: true, l1i: 1.0, l1az: -50, l1el: 55, l1color: "#ffffff", l1size: 4,
  l2on: true, l2i: 0.4, l2az: 130, l2el: 25, l2color: "#ffffff", l2size: 12,
  l3on: false, l3i: 0.5, l3az: 20, l3el: -30, l3color: "#ffffff", l3size: 8,
  ambient: 0.35,
  anchor: "world",
  lightYaw: 0,
  floor: false, grid: false, shadowOnly: false, shadowStrength: 0.6,
  env: false, envStrength: 1, envPreset: "studio",
  shadeBase: "textured",
  wireOn: false, xrayOn: false,
  explode: 0,
  solidColor: "#b7bdc7", solidMetal: 0.05, solidRough: 0.85,
  camFov: 50,
  camSpeed: 1,
  splatR: 1, splatG: 1, splatB: 1, splatOpacity: 1,
});

const V3D_KEY = "coreline-review-v3d";
const MODELS_KEY = "coreline-review-3d";
/** Turns and saved views are kept for this many files, the most recently changed. */
export const MAX_MODELS = 300;
const SHADE_BASES = ["solid", "vertex", "textured", "normal"];
const CAM_MOVE_KEYS = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE"]);

/**
 * The 3D look stored for this user, over the defaults; a stored value of the wrong type is dropped.
 * @param {string | null} text
 * @returns {Record<string, any>}
 */
export function parseV3d(text) {
  /** @type {Record<string, any>} */
  const out = { ...DEFAULT_V3D };
  try {
    const v = JSON.parse(text ?? "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k, def] of Object.entries(DEFAULT_V3D)) if (typeof v[k] === typeof def) out[k] = v[k];
    }
  } catch {}
  if (!SHADE_BASES.includes(out.shadeBase)) out.shadeBase = DEFAULT_V3D.shadeBase;
  out.explode = Math.min(1, Math.max(0, Number(out.explode) || 0));
  return out;
}

/**
 * Turns and saved camera views per model file, as Sight's store keeps them (sight.v3dRot, sight.v3dCams): one personal
 * value, `{ [file key]: { turns, cams: { [slot]: cam } } }`, at most MAX_MODELS files.
 * @param {{ read: () => string | null, write: (text: string) => void }} io
 */
export function createModelPrefs(io) {
  /** @returns {Record<string, { turns?: number, cams?: Record<string, any> }>} */
  const all = () => {
    try {
      const v = JSON.parse(io.read() ?? "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  };
  /** @param {string} key @param {(e: { turns?: number, cams?: Record<string, any> }) => void} change */
  const update = (key, change) => {
    const v = all();
    const e = v[key] ?? {};
    delete v[key];
    change(e);
    if (e.turns || (e.cams && Object.keys(e.cams).length)) v[key] = e; // last: the most recently changed
    const keys = Object.keys(v);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_MODELS))) delete v[k];
    io.write(JSON.stringify(v));
  };
  return {
    /** @param {string} key */
    turns: (key) => (Number(all()[key]?.turns) || 0) & 3,
    /** @param {string} key @param {number} n */
    setTurns: (key, n) => update(key, (e) => void (e.turns = (Number(n) || 0) & 3)),
    /** @param {string} key @param {string | number} slot */
    cam: (key, slot) => all()[key]?.cams?.[String(slot)] ?? null,
    /** @param {string} key @param {string | number} slot @param {any} cam */
    setCam: (key, slot, cam) =>
      update(key, (e) => {
        e.cams = { ...(e.cams ?? {}) };
        if (cam) e.cams[String(slot)] = cam;
        else delete e.cams[String(slot)];
      }),
  };
}

/** The lower-case extension of a file name or path (".gltf"), or "". @param {string} name */
function extOf(name) {
  const m = /\.[a-z0-9]+$/i.exec(String(name ?? ""));
  return m ? m[0].toLowerCase() : "";
}

/** The file name at the end of a URL or path, decoded. @param {string} url */
function baseName(url) {
  const path = String(url).split(/[?#]/)[0] ?? "";
  const last = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** @param {string} url */
function sameOrigin(url) {
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

/** Model formats in an archive, in the order the main model is chosen by (a scene before a single mesh). */
export const ARCHIVE_MODEL_EXT = [".glb", ".gltf", ".fbx", ".usdz", ".usd", ".usdc", ".usda", ".obj", ".stl", ".ply", ".splat", ".spz", ".ksplat", ".sog"];

/**
 * The model an archive opens with: the best format, then the shallowest path, then the one named like the archive,
 * then by name. Null when the archive holds no model.
 * @param {{ path: string }[]} members
 * @param {string} archiveName
 */
export function pickMainModel(members, archiveName) {
  const want = String(archiveName).replace(/\.zip$/i, "").toLowerCase();
  const stem = (/** @type {string} */ p) => p.slice(p.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "").toLowerCase();
  const ranked = members
    .map((m) => ({ path: m.path, rank: ARCHIVE_MODEL_EXT.indexOf(extOf(m.path)) }))
    .filter((m) => m.rank >= 0 && !/(^|\/)(__MACOSX|\.)/.test(m.path))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.path.split("/").length - b.path.split("/").length ||
        Number(stem(b.path) === want) - Number(stem(a.path) === want) ||
        (a.path < b.path ? -1 : 1),
    );
  return ranked[0]?.path ?? null;
}

/**
 * The .mtl of an OBJ in an archive: the one with the OBJ's name, else the only one. @param {{ path: string }[]} members
 * @param {string} obj
 */
export function pickMtl(members, obj) {
  const mtls = members.filter((m) => extOf(m.path) === ".mtl").map((m) => m.path);
  const same = obj.replace(/\.obj$/i, ".mtl").toLowerCase();
  return mtls.find((p) => p.toLowerCase() === same) ?? (mtls.length === 1 ? mtls[0] : null) ?? null;
}

/**
 * The texture maps an .mtl names, as Sight's companion slots (the first of each kind; options such as `-bm 1` skipped).
 * @param {string} text
 * @returns {{ slot: string, file: string }[]}
 */
export function mtlTextures(text) {
  /** @type {Record<string, string>} */
  const SLOTS = { map_kd: "map", norm: "normalMap", map_bump: "bumpMap", bump: "bumpMap", map_d: "alphaMap", map_ke: "emissiveMap" };
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\w+)\s+(.+?)\s*$/.exec(line);
    const slot = m && SLOTS[/** @type {string} */ (m[1]).toLowerCase()];
    if (!m || !slot || out.has(slot)) continue;
    // Options come first (`-bm 0.5`, `-s 1 1 1`); the file name is what is left after them.
    const words = /** @type {string} */ (m[2]).split(/\s+/);
    let i = 0;
    while (i < words.length - 1 && /^-[a-z]/i.test(/** @type {string} */ (words[i]))) {
      const opt = /** @type {string} */ (words[i++]).toLowerCase();
      // One word after -blendu / -clamp / -imfchan / -type / -bm …; up to three numbers after -o / -s / -t.
      const max = opt === "-o" || opt === "-s" || opt === "-t" ? 3 : opt === "-mm" ? 2 : 1;
      for (let n = 0; n < max && i < words.length - 1; n++) {
        if (max > 1 && n > 0 && !/^-?[\d.]+$/.test(/** @type {string} */ (words[i]))) break;
        i++;
      }
    }
    const file = words.slice(i).join(" ");
    // An absolute path from the artist's machine is asked for by its file name (the server finds it anywhere).
    const rel = file.replace(/\\/g, "/");
    if (rel) out.set(slot, /^([a-z]:)?\//i.test(rel) ? rel.slice(rel.lastIndexOf("/") + 1) : rel);
  }
  return [...out].map(([slot, file]) => ({ slot, file }));
}

/**
 * A URL under /api/media/ without a signature: a sibling file a loader derived from the model's URL. @param {string} url
 */
export function isUnsignedMedia(url) {
  try {
    const u = new URL(url, globalThis.location?.href ?? "http://localhost/");
    return u.pathname.startsWith("/api/media/") && !u.searchParams.has("sig");
  } catch {
    return false;
  }
}

/**
 * Coreline's model inspector: the meshes in the order a view's hidden list counts them (model3d-core.js meshOrder,
 * the order of Sight's inspector), so a view made in Sight hides the same meshes here. No selection or panels yet.
 * `modelBox()` is the world box of the visible meshes as they are now (explode, turns), for F.
 * @param {string} aid
 * @param {any[]} meshes
 * @param {{ Box3: new () => any }} THREE
 */
export function makeInspector(aid, meshes, THREE) {
  const list = meshes.map((c) => ({ c }));
  return {
    aid,
    meshes: list,
    sel: null,
    summary: null,
    modelBox() {
      const box = new THREE.Box3();
      for (const m of list) if (m.c.visible) box.expandByObject(m.c);
      return box.isEmpty() ? null : box;
    },
    dispose() {},
  };
}

/**
 * The RAM budget of parsed models, kept for the page's life: an eighth of the device's memory where the browser says
 * (64–512 MB), else 128 MB (Safari and iOS never say, and a phone tab that holds too much is killed).
 */
export function cacheLimitBytes() {
  const gb = Number(/** @type {any} */ (globalThis.navigator)?.deviceMemory);
  const mb = gb > 0 ? Math.min(512, Math.max(64, (gb * 1024) / 8)) : 128;
  return mb * 1024 * 1024;
}

/**
 * The page's one 3D frame: the host Sight's createModel3d reads, the toolbar under it and the 3D keys.
 * `prefs` keeps the 3D look and the per-model turns and views: the studio user's personal storage by default; the client
 * site passes its own, keyed by the client account (ADR-0102).
 * @param {{
 *   store: { mediaUrl: (aid: string) => string, file: (aid: string) => any },
 *   annot: any,
 *   t: (key: string, vars?: Record<string, unknown>) => string | undefined,
 *   createModel3d: (host: any) => any,
 *   meshOrder: (obj: any) => any[],
 *   prefs?: { read: (key: string) => string | null, write: (key: string, text: string) => void },
 * }} deps
 */
export function createReview3d(deps) {
  const io = deps.prefs ?? { read: readPersonal, write: (/** @type {string} */ key, /** @type {string} */ text) => writePersonal(key, text) };
  let v3d = parseV3d(io.read(V3D_KEY));
  const prefs = createModelPrefs({ read: () => io.read(MODELS_KEY), write: (text) => io.write(MODELS_KEY, text) });
  /**
   * The viewer as the annotator binds it once a model is up (model3d.js bindAnnot3d): its camera, hidden meshes, pose
   * and still capture. Kept here so a frame can read and set a 3D view (ADR-0102) without reaching into the annotator.
   * @type {any}
   */
  let bound = null;
  /** @type {{ aid: string, resolve: (b: any) => void }[]} */
  let waiting = [];
  // The annotator the viewer binds to: the frame's own, with the binding noted on the way through.
  const annot = Object.assign(Object.create(deps.annot), {
    bind: (/** @type {any} */ b) => {
      bound = b;
      const ready = waiting.filter((w) => w.aid === b?.aid);
      waiting = waiting.filter((w) => w.aid !== b?.aid);
      for (const w of ready) w.resolve(b);
      return deps.annot.bind(b);
    },
  });
  /** The file a turn or view belongs to: a new file in the field starts fresh. @param {string} aid */
  const fileKey = (aid) => `${aid}@${deps.store.file(aid)?.id ?? ""}`;
  /** @type {Record<string, any> | null} The open screen's frame state (Sight's `light`): id, el, explodeSlider, … */
  let ctl = null;
  /** @type {ReturnType<typeof toolbar> | null} */
  let bar = null;
  const camKeys = new Set();
  /** @type {string | undefined} The one empty blob behind `glbUrl` and missing siblings, kept for the page's life. */
  let noFile;
  const empty = () => (noFile ??= URL.createObjectURL(new Blob([])));
  /** @type {Map<string, { main: string, members: { path: string, size: number }[] }>} Reviews whose file is a model archive. */
  const archives = new Map();
  /** The signed base of a review's archive members (`/api/media/<id>/zip/<exp>/<sig>/`), current. @param {string} aid */
  const zipBase = (aid) => {
    deps.store.mediaUrl(aid); // near expiry, this reads the review's URLs again in the background
    return String(deps.store.file(aid)?.urls?.zip ?? "");
  };
  /** @param {string} aid @param {string} path */
  const memberUrl = (aid, path) =>
    zipBase(aid) +
    String(path)
      .split(/[\\/]/)
      .filter((p) => p && p !== "." && p !== "..") // never above the archive's signed base
      .map(encodeURIComponent)
      .join("/");
  /** @param {string} aid @param {string} url */
  const inArchive = (aid, url) => {
    const base = zipBase(aid);
    try {
      return !!base && new URL(url, location.href).pathname.startsWith(new URL(base, location.href).pathname);
    } catch {
      return false;
    }
  };

  const host = {
    store: {
      // A review's model, or (`<aid>#zip:<path>`) a member of its archive: a companion texture.
      mediaUrl: (/** @type {string} */ id) => {
        const at = id.indexOf("#zip:");
        if (at >= 0) return memberUrl(id.slice(0, at), id.slice(at + 5));
        const main = archives.get(id)?.main;
        return main ? memberUrl(id, main) : deps.store.mediaUrl(id);
      },
      model: {
        // Sibling files (ADR-0040): in an archive, a URL the loader made relative to the model's member URL keeps the
        // signature (it is in the path) and the server finds the member by path or file name. A URL outside the
        // archive (a root-relative or another folder's path) is asked for by its file name. A single file has no
        // siblings: a URL the loader made from its media URL (`/api/media/<id>/tex.png`, no signature) gets the
        // empty blob, so it fails at once instead of a 400 and the FBX texture wait.
        resUrl: (/** @type {string} */ aid, /** @type {string} */ url) => {
          // The page's own bytes (a GLB's embedded textures, a .gltf's data: buffers) pass as they are.
          if (/^(blob|data):/i.test(url)) return url;
          if (archives.has(aid)) return inArchive(aid, url) ? url : sameOrigin(url) ? memberUrl(aid, baseName(url)) : url;
          return isUnsignedMedia(url) ? empty() : url;
        },
        // A USD layer's textures, asked for by name.
        nameUrl: (/** @type {string} */ aid, /** @type {string} */ name) => (archives.has(aid) ? memberUrl(aid, name) : "data:,"),
        // No server conversion of a .usdz: an empty blob is not a GLB, so the viewer goes on to USDLoader at once,
        // with no request. Should USDLoader fail too, the viewer reports the GLB parse error.
        glbUrl: () => empty(),
        // An OBJ in an archive: the textures its .mtl names (OBJLoader reads no .mtl itself).
        companions: async (/** @type {string} */ aid) => {
          const a = archives.get(aid);
          if (!a || extOf(a.main) !== ".obj") return [];
          const mtl = pickMtl(a.members, a.main);
          if (!mtl) return [];
          const res = await fetch(memberUrl(aid, mtl));
          if (!res.ok) return [];
          const dir = mtl.includes("/") ? mtl.slice(0, mtl.lastIndexOf("/") + 1) : "";
          return mtlTextures(await res.text()).map((m) => ({ slot: m.slot, id: `${aid}#zip:${dir}${m.file}` }));
        },
        turns: (/** @type {string} */ aid) => prefs.turns(fileKey(aid)),
        setTurns: (/** @type {string} */ aid, /** @type {number} */ n) => prefs.setTurns(fileKey(aid), n),
        cam: (/** @type {string} */ aid, /** @type {number} */ slot) => prefs.cam(fileKey(aid), slot),
        setCam: (/** @type {string} */ aid, /** @type {number} */ slot, /** @type {any} */ cam) => prefs.setCam(fileKey(aid), slot, cam),
      },
    },
    annot,
    ctl: () => ctl,
    v3d: () => v3d,
    saveV3D: () => {
      io.write(V3D_KEY, JSON.stringify(v3d));
      bar?.paint();
    },
    theme: () => ({}),
    uiK: () => 1,
    camKeys,
    // The model cache's key: the file, so a new file in the field is loaded again.
    assetById: (/** @type {string} */ aid) => ({ mtime: String(deps.store.file(aid)?.id ?? "") }),
    cacheLimitBytes,
    // The loading backdrop: the worker's 3D poster (ADR-0112), else the thumbnail.
    thumbSrc: (/** @type {{ id: string }} */ a) => String(deps.store.file(a.id)?.urls?.poster ?? deps.store.file(a.id)?.urls?.thumb ?? ""),
    toast: (/** @type {string} */ text) => bar?.toast(text),
    showShade: (/** @type {boolean} */ splat) => bar?.show(splat),
    showExplode: (/** @type {boolean} */ has) => bar?.showExplode(has),
    setSceneInfo: () => {},
    paintAnimBar: () => bar?.paintAnim(),
    renderLightInfo: () => {},
    syncUvPane: () => {},
    setInspectSel: () => {},
    makeInspector: (/** @type {any} */ THREE, /** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ obj, /** @type {any} */ _m, /** @type {string} */ aid) =>
      makeInspector(aid, deps.meshOrder(obj), THREE),
    clearLight3d: () => {
      host.onV3DEnvPresetChange = null;
      host.onV3DEnvFile = null;
      host.onV3DRotate = null;
      host.v3dCam?.halt();
      host.v3dCam = null;
      camKeys.clear();
      host.v3dInspect?.dispose();
      host.v3dInspect = null;
      host.v3dAnim?.a.dispose();
      host.v3dAnim = null;
      bar?.paintAnim();
    },
    /** @type {any} */ v3dCam: null,
    /** @type {any} */ v3dInspect: null,
    /** @type {any} */ v3dAnim: null,
    /** @type {null | (() => void)} */ onV3DRotate: null,
    /** @type {any} */ onV3DEnvPresetChange: null,
    /** @type {any} */ onV3DEnvFile: null,
    t: deps.t,
  };
  // `let`: a retry after an expired link starts a fresh viewer, whose per-file memory (a .ply's splat sniff, read
  // from the refused link) is not the failed one's.
  let viewer = deps.createModel3d(host);

  /** The toolbar over the bottom of the stage (Sight's .v3d-shade and its animation row). */
  function toolbar() {
    const base = SHADE_BASES.map((b) => btn(`review.m3d.${b}`, { "data-base": b }, { solid: "●", vertex: "◍", textured: "▦", normal: "◈" }[b] ?? "", () => setBase(b)));
    const wire = btn("review.m3d.wire", { "data-toggle": "wireOn" }, "▤", () => toggle("wireOn"));
    const xray = btn("review.m3d.xray", { "data-toggle": "xrayOn" }, "◌", () => toggle("xrayOn"));
    const turn = btn("review.m3d.turn", {}, "↻", () => host.onV3DRotate?.());
    const frame = btn("review.m3d.frame", {}, "⤢", () => frameAll());
    const explode = /** @type {HTMLInputElement} */ (
      h("input", { type: "range", class: "ct-v3dbar__range", min: "0", max: "1", step: "0.01", title: t("review.m3d.explode"), "aria-label": t("review.m3d.explode") })
    );
    explode.addEventListener("input", () => setExplode(Number(explode.value)));
    const sep = () => h("span", { class: "ct-v3dbar__sep" });
    const explodeSep = sep();
    const shade = h("div", { class: "ct-v3dbar__group", "data-mesh": "" }, ...base, sep(), wire, xray, sep());
    const tools = h("div", { class: "ct-v3dbar", role: "toolbar", "aria-label": t("review.m3d.tools"), hidden: true }, shade, turn, frame, explodeSep, explode);
    const play = btn("review.play", {}, "▶", () => host.v3dAnim?.a.toggle());
    const time = /** @type {HTMLInputElement} */ (
      h("input", { type: "range", class: "ct-v3dbar__range ct-v3dbar__time", min: "0", max: "1", step: "0.001", title: t("review.m3d.animTime"), "aria-label": t("review.m3d.animTime") })
    );
    time.addEventListener("input", () => {
      const a = host.v3dAnim?.a;
      if (a) a.seek(Number(time.value) * a.duration);
    });
    const anim = h("div", { class: "ct-v3dbar ct-v3dbar--anim", hidden: true }, play, time);
    const note = h("div", { class: "ct-v3dtoast", role: "status", "aria-live": "polite" });
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let noteTimer;
    const el = h("div", { class: "ct-v3dbars" }, note, anim, tools);
    /** @param {HTMLElement} b @param {boolean} on */
    const state = (b, on) => {
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    };
    const paint = () => {
      for (const b of base) state(b, b.dataset.base === v3d.shadeBase);
      state(wire, !!v3d.wireOn);
      state(xray, !!v3d.xrayOn);
      if (document.activeElement !== explode) explode.value = String(v3d.explode);
    };
    paint();
    return {
      el,
      paint,
      /** @param {boolean} splat */
      show(splat) {
        tools.hidden = false;
        shade.hidden = splat;
        if (splat) explode.hidden = explodeSep.hidden = true;
      },
      /** @param {boolean} has */
      showExplode(has) {
        explode.hidden = explodeSep.hidden = !has;
      },
      paintAnim() {
        const a = host.v3dAnim?.a;
        anim.hidden = !a;
        if (!a) return;
        const label = t(a.playing ? "review.pause" : "review.play");
        play.textContent = a.playing ? "❚❚" : "▶";
        play.title = label;
        play.setAttribute("aria-label", label);
        if (document.activeElement !== time) time.value = String(a.duration ? a.time / a.duration : 0);
      },
      explodeSlider: { set: (/** @type {number} */ v) => void (explode.value = String(v)) },
      /** A short message over the model (Sight's .v3d-toast): a saved view, the explode amount. @param {string} text */
      toast(text) {
        note.textContent = text;
        note.classList.add("on");
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => note.classList.remove("on"), 1600);
      },
    };
  }

  /**
   * @param {string} key
   * @param {Record<string, string>} attrs
   * @param {string} icon
   * @param {() => void} onclick
   */
  function btn(key, attrs, icon, onclick) {
    return h("button", { type: "button", class: "ct-v3dbar__btn", title: t(key), "aria-label": t(key), ...attrs, onclick }, icon);
  }

  /** @param {string} b */
  function setBase(b) {
    v3d.shadeBase = b;
    host.saveV3D();
  }
  /** @param {"wireOn" | "xrayOn"} k */
  function toggle(k) {
    v3d[k] = !v3d[k];
    host.saveV3D();
  }
  /** @param {number} v */
  function setExplode(v) {
    v3d.explode = Math.min(1, Math.max(0, v));
    host.saveV3D();
    deps.annot.explodeChanged?.(v3d.explode);
  }
  /** F: the model as it is now (explode, hidden meshes), keeping the viewing direction, as Sight's F does. */
  function frameAll() {
    if (!host.v3dCam) return;
    const ins = host.v3dInspect && ctl && host.v3dInspect.aid === ctl.id ? host.v3dInspect : null;
    const box = ins?.modelBox();
    if (box) host.v3dCam.frameBox(box, t("review.m3d.frame"));
    else host.v3dCam.frame();
  }

  return {
    host,
    /**
     * Mounts the viewer for a review into `stage`, with the toolbar over it; returns its viewer and an unmount.
     * @param {HTMLElement} stage
     * @param {HTMLElement} frame the screen's frame (Sight's `.light`), where the annotator lives
     * @param {{ id: string, kind: string, name: string, ext: string }} asset
     */
    mount(stage, frame, asset) {
      v3d = parseV3d(io.read(V3D_KEY));
      bound = null;
      bar = toolbar();
      ctl = { id: asset.id, el: frame, asset, explodeSlider: bar.explodeSlider };
      const mounted = viewer.mountModel3d(stage, asset);
      stage.append(bar.el);
      return {
        viewer: mounted,
        unmount: () => {
          try {
            mounted.destroy();
          } finally {
            bar?.el.remove();
            bar = null;
            ctl = null;
            bound = null;
          }
        },
      };
    },
    /**
     * Marks a review's file as a model archive (ADR-0040): its model is the member `main`. Null: a single file.
     * @param {string} aid
     * @param {{ main: string, members: { path: string, size: number }[] } | null} archive
     */
    setArchive(aid, archive) {
      if (archive) archives.set(aid, archive);
      else archives.delete(aid);
    },
    /**
     * Resolves with the viewer's binding once the model of `aid` is up (at once when it is). A model that never comes
     * up (a failed load) leaves it waiting; the caller's own page token decides whether a late answer still counts.
     * @param {string} aid
     * @returns {Promise<any>}
     */
    whenReady(aid) {
      if (bound && bound.aid === aid) return Promise.resolve(bound);
      return new Promise((resolve) => waiting.push({ aid, resolve }));
    },
    /**
     * The view on screen now (Sight's 3D view context: camera, hidden meshes, explode, pose), or null before the model
     * is up. Absent parts are left out: no inspector means no hidden list, a model without clips has no pose.
     * @returns {{ cam: any, hidden?: number[], explode?: number, anim?: { clip: number, t: number } } | null}
     */
    view() {
      const cam = bound?.getCam?.();
      if (!cam) return null;
      /** @type {{ cam: any, hidden?: number[], explode?: number, anim?: { clip: number, t: number } }} */
      const out = { cam };
      const hidden = bound.getHidden?.();
      if (Array.isArray(hidden)) out.hidden = hidden;
      if (typeof v3d.explode === "number") out.explode = v3d.explode;
      const anim = bound.getAnim?.();
      if (anim && typeof anim === "object") out.anim = { clip: Number(anim.clip) | 0, t: Number(anim.t) || 0 };
      return out;
    },
    /**
     * Moves the model to a view: the explode amount and pose first, then the hidden meshes, then the camera (the camera
     * last, since a turn re-frames). The explode amount is shown, not saved as this device's look. False before the
     * model is up.
     * @param {{ cam: any, hidden?: number[] | null, explode?: number | null, anim?: { clip: number, t: number } | null }} view
     */
    goToView(view) {
      if (!bound || !view?.cam) return false;
      if (typeof view.explode === "number" && view.explode !== v3d.explode) {
        v3d.explode = Math.min(1, Math.max(0, view.explode));
        bar?.paint();
        deps.annot.explodeChanged?.(v3d.explode);
      }
      if (view.anim) bound.setAnim?.(view.anim);
      if (Array.isArray(view.hidden)) bound.setHidden?.(view.hidden);
      bound.setCam(view.cam);
      return true;
    },
    /**
     * The model as it is on screen now, rendered once into the viewer's canvas (read it before the next frame), or null
     * before the model is up.
     * @returns {HTMLCanvasElement | null}
     */
    capture() {
      return bound?.capture?.() ?? null;
    },
    /** A fresh viewer for the next mount: the old one's caches (parsed models, splat sniffs) are dropped. */
    renew() {
      viewer = deps.createModel3d(host);
    },
    /**
     * The 3D keys (Sight's lightbox): W A S D Q E fly, F frames the model, 1–9 go to a saved view, Alt+1–9 save one,
     * Shift+1–4 shading, Shift+5 wireframe, Shift+6 x-ray, Shift+7 turn, Shift+A enters annotation mode (A flies, as
     * the annotator's key help says). While annotating, the camera keys are held back: the drawings are on this view.
     * True when the key was taken.
     * @param {KeyboardEvent} e
     */
    onKey(e) {
      if (!ctl || e.ctrlKey || e.metaKey) return false;
      const annotating = !!deps.annot.isOn?.();
      if (e.code === "KeyA" && e.shiftKey && !e.altKey && !annotating) {
        e.preventDefault();
        if (!e.repeat) deps.annot.toggle?.();
        return true;
      }
      const digit = /^Digit([1-9])$/.exec(e.code);
      if (host.v3dCam && !annotating) {
        // The annotator's tools are W / A / S / D / E while it is on; Q is not, so it is held back here too.
        if (CAM_MOVE_KEYS.has(e.code) && !e.altKey) {
          e.preventDefault();
          camKeys.add(e.code);
          return true;
        }
        if (e.code === "KeyF" && !e.altKey && !e.shiftKey) {
          e.preventDefault();
          if (!e.repeat) frameAll();
          return true;
        }
        if (digit && !e.shiftKey) {
          e.preventDefault();
          if (e.repeat) return true;
          if (e.altKey) host.v3dCam.save(Number(digit[1]));
          else host.v3dCam.recall(Number(digit[1]));
          return true;
        }
      }
      if (digit && e.shiftKey && !e.altKey) {
        if (e.repeat && Number(digit[1]) <= 7) {
          e.preventDefault();
          return true;
        }
        const n = Number(digit[1]);
        if (n <= 4) setBase(/** @type {string} */ (SHADE_BASES[n - 1]));
        else if (n === 5) toggle("wireOn");
        else if (n === 6) toggle("xrayOn");
        else if (n === 7) host.onV3DRotate?.();
        else return false;
        e.preventDefault();
        return true;
      }
      return false;
    },
    /** @param {KeyboardEvent} e */
    onKeyUp(e) {
      camKeys.delete(e.code);
    },
    /** Every fly key up (the window lost focus: no keyup would arrive). */
    releaseKeys() {
      camKeys.clear();
    },
  };
}
