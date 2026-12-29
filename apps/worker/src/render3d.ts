// Renders a 3D file's poster (ADR-0112). Run by the media worker as its own process, with a time and memory limit:
//   node render3d.ts <input> <file name> <output.rgb> <width> <height>
// Reads the model with the same vendored three.js loaders the review screen uses (ADR-0040), frames it to its bounds
// from Sight's opening direction, shades it with neutral light (material colours, no textures) and writes raw RGB
// bytes (width × height × 3). Gaussian splats (ADR-0118) are read by splat.ts and drawn by splat-render.ts at half
// the asked size (Gaussians are smooth: supersampling buys nothing). Prints one JSON line:
// { drawn: true, triangles, points, splats?, coverage, width, height } (the size of what was written) or
// { drawn: false, reason } when there is nothing it draws (an archive without a model, a splat variant it does not
// read). Fails with a message on stderr and a non-zero exit when the file cannot be read or drawn.
//
// Nothing here reaches the network: fetch only answers data: and blob: URLs and an archive's own members.

import { spawn } from "node:child_process";
import { resolveObjectURL } from "node:buffer";
import { registerHooks } from "node:module";
import { open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buffer } from "node:stream/consumers";
import { Readable } from "node:stream";
import { createReadStream } from "node:fs";
import { extOf, pickMainModel, plyHeaderIsSplat } from "../../server/src/files/model3d.ts";
import { findMember, openMember, readZipIndex, type ZipMember } from "../../server/src/files/zip.ts";
import { createCanvas, drawPoint, drawTriangle, coverage, linearToSrgb8, type Canvas, type Rgb, type Texture } from "./raster.ts";
import { bufferSource, readSplats, splatFormatOf, SplatUnsupported, type ByteSource, type SplatFormat } from "./splat.ts";
import { drawSplats, framePoints } from "./splat-render.ts";

// The vendored three.js is plain JavaScript with no types here.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const here = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(here, "..", "..", "web", "src", "vendor", "sight");
/** The base URL a model's relative resources resolve against; only an archive's members answer under it. */
const BASE = "https://model.invalid/";

/** Sight's opening direction (frameObject3d): the camera up and to the side of the model. */
const VIEW_DIR = [0.7, 0.45, 0.7] as const;
const FOV_DEG = 30;
/** How much of the frame the model's projected bounds fill along the tighter axis. */
const FILL = 0.84;
/** Background gradient, top to bottom: a neutral grey that reads in the light and the dark theme. */
const BG_TOP: Rgb = [92, 96, 102];
const BG_BOTTOM: Rgb = [46, 48, 52];
/** More triangles than this are refused: the still would take minutes. */
export const MAX_TRIANGLES = 12_000_000;
/** At most this many splats are drawn; a larger file is read with a stride (every k-th splat). */
export const SPLAT_BUDGET = 3_000_000;
/** Splats are drawn at the asked size divided by this. */
const SPLAT_DOWNSCALE = 2;

/** Resolves the bare names of the vendored modules as the page's import map does (ADR-0040). */
function hookThree(): void {
  const map: Record<string, string> = {
    three: join(VENDOR, "vendor", "three.module.js"),
    "three/addons/": join(VENDOR, "vendor", "jsm") + "/",
  };
  registerHooks({
    resolve(spec, context, next) {
      if (spec === "three") return next(pathToFileURL(map.three!).href, context);
      if (spec.startsWith("three/addons/")) return next(pathToFileURL(map["three/addons/"] + spec.slice("three/addons/".length)).href, context);
      return next(spec, context);
    },
  });
}

/** Where a model's resources come from: the archive's members, or nothing for a single file. */
interface Resources {
  read(path: string): Promise<Buffer | null>;
}

/** A folder path as URL text: each segment escaped, so `#`, `?` and `%` in a name stay part of it. */
const urlPath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** The archive member a URL under BASE names (query and fragment dropped, escapes undone). */
function memberPath(url: string): string {
  const raw = url.slice(BASE.length).split(/[?#]/)[0] ?? "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Textures are decoded at this size (square: UVs are normalized, so the aspect does not matter). */
const TEXTURE_SIZE = 512;
/** At most this many textures are decoded for one model; the rest draw with their material's colour. */
const MAX_TEXTURES = 64;

/** Decodes a picture's bytes with the worker's ffmpeg into TEXTURE_SIZE² RGBA; null when ffmpeg cannot read it. */
function decodeTexture(bytes: Uint8Array): Promise<Texture | null> {
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-v", "error", "-f", "image2pipe", "-i", "pipe:0", "-frames:v", "1", "-vf", `scale=${TEXTURE_SIZE}:${TEXTURE_SIZE}:flags=area`, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      clearTimeout(timer);
      const data = Buffer.concat(chunks);
      resolve(code === 0 && data.length === TEXTURE_SIZE * TEXTURE_SIZE * 4 ? { width: TEXTURE_SIZE, height: TEXTURE_SIZE, data: new Uint8Array(data) } : null);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}

/** Texture decodes still running: the model is drawn once they are all in. */
const decoding = new Set<Promise<unknown>>();
let texturesAsked = 0;

/**
 * A picture a loader asks for, decoded; a 1×1 stand-in without data when it cannot be read or past the limit.
 * Answers blob: and data: URLs and the archive's members, nothing else.
 */
function loadPicture(url: string, resources: Resources): Promise<Texture | { width: 1; height: 1; data: null }> {
  const none = { width: 1 as const, height: 1 as const, data: null };
  if (++texturesAsked > MAX_TEXTURES) return Promise.resolve(none);
  const p = (async () => {
    let bytes: Uint8Array | null = null;
    if (url.startsWith("blob:")) {
      const blob = resolveObjectURL(url);
      bytes = blob ? new Uint8Array(await blob.arrayBuffer()) : null;
    } else if (url.startsWith("data:")) {
      const res = await fetch(url);
      bytes = res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    } else if (url.startsWith(BASE)) {
      bytes = await resources.read(memberPath(url));
    }
    return (bytes && (await decodeTexture(bytes))) || none;
  })().catch(() => none);
  decoding.add(p);
  void p.finally(() => decoding.delete(p));
  return p;
}

/** Waits for every texture decode that was started, including ones started while waiting. */
async function texturesSettled(): Promise<void> {
  while (decoding.size) await Promise.all([...decoding]);
}

/**
 * Browser globals the loaders touch, made harmless: pictures decode through ffmpeg (loadPicture), and fetch answers
 * only data: / blob: URLs and the archive's members.
 */
function installGlobals(resources: Resources): void {
  const g = globalThis as Any;
  g.window ??= g;
  g.self ??= g;
  g.window.innerWidth ??= 1;
  g.window.innerHeight ??= 1;
  // USDComposer makes its textures' pictures with `new Image()`.
  class PictureElement {
    width = 1;
    height = 1;
    data: Uint8Array | null = null;
    onload: (() => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    set src(url: string) {
      void loadPicture(url, resources).then((t) => {
        this.width = t.width;
        this.height = t.height;
        this.data = t.data;
        this.onload?.();
      });
    }
    addEventListener(type: string, fn: () => void): void {
      if (type === "load") this.onload = fn;
    }
    removeEventListener(): void {}
  }
  g.Image = PictureElement;
  // FileLoader reports progress with it while it reads an archive member.
  g.ProgressEvent ??= class ProgressEvent extends Event {
    lengthComputable: boolean;
    loaded: number;
    total: number;
    constructor(type: string, o: { lengthComputable?: boolean; loaded?: number; total?: number } = {}) {
      super(type);
      this.lengthComputable = o.lengthComputable ?? false;
      this.loaded = o.loaded ?? 0;
      this.total = o.total ?? 0;
    }
  };
  const realFetch = globalThis.fetch;
  g.fetch = async (input: Any, init?: Any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
    if (url.startsWith("data:") || url.startsWith("blob:")) return realFetch(url, init);
    if (url.startsWith(BASE)) {
      const bytes = await resources.read(memberPath(url));
      return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404, statusText: "Not Found" });
    }
    throw new TypeError(`no network while rendering a poster: ${url.slice(0, 80)}`);
  };
}

/** Image loaders decode through loadPicture instead of the browser: the texture's image is `{ width, height, data }`. */
function hookImageLoaders(THREE: Any, resources: Resources): void {
  const load = function (this: Any, url: string, onLoad?: (img: unknown) => void) {
    const resolved = this.manager.resolveURL((this.path ?? "") + url);
    void loadPicture(resolved, resources).then((img) => onLoad?.(img));
    return { width: 1, height: 1, data: null };
  };
  THREE.ImageLoader.prototype.load = load;
  if (THREE.ImageBitmapLoader) THREE.ImageBitmapLoader.prototype.load = load;
}

/** A local zip archive's members, read with the server's reader (ADR-0040): same limits, same name matching. */
async function archive(path: string): Promise<{ members: ZipMember[]; read(m: ZipMember): Promise<Buffer> }> {
  const fh = await open(path, "r");
  const size = (await fh.stat()).size;
  const readRange = async (start: number, end: number) => {
    const b = Buffer.alloc(end - start + 1);
    const { bytesRead } = await fh.read(b, 0, b.length, start);
    return b.subarray(0, bytesRead);
  };
  const members = await readZipIndex(readRange, size);
  return {
    members,
    read: async (m) => buffer(await openMember(readRange, async (start, end) => createReadStream(path, { start, end }) as Readable, m, size)),
  };
}

/** The model's bytes, its extension and where its resources come from; null with a reason when nothing is drawn. */
async function source(input: string, name: string): Promise<{ bytes: Buffer; ext: string; dir: string; resources: Resources } | { skip: string }> {
  const ext = extOf(name);
  if (ext !== ".zip") return { bytes: await readFile(input), ext, dir: "", resources: { read: async () => null } };
  // An archive the reader refuses is not a model archive (the worker checks this before; kept here for direct runs).
  const zip = await archive(input).catch(() => null);
  if (!zip) return { skip: "the archive cannot be read" };
  const main = pickMainModel(zip.members, name.slice(name.lastIndexOf("/") + 1));
  if (!main) return { skip: "the archive holds no model" };
  const m = findMember(zip.members, main)!;
  const dir = main.includes("/") ? main.slice(0, main.lastIndexOf("/") + 1) : "";
  return {
    bytes: await zip.read(m),
    ext: extOf(main),
    dir,
    resources: {
      read: async (path) => {
        const hit = findMember(zip.members, path);
        return hit ? zip.read(hit) : null;
      },
    },
  };
}

/** Reads the model into a three.js object, as the review screen's loadModel does (without textures). */
async function load(THREE: Any, bytes: Buffer, ext: string, dir: string): Promise<Any> {
  const core: Any = await import(pathToFileURL(join(VENDOR, "model3d-core.js")).href);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const manager = new THREE.LoadingManager();
  // A resource named by an absolute path from the artist's machine is asked for by its file name (as the server's
  // archive reader finds it); relative ones resolve against the model's folder in the archive.
  manager.setURLModifier((u: string) => {
    if (/^(data:|blob:)/i.test(u) || u.startsWith(BASE)) return u;
    const rel = u.replace(/\\/g, "/");
    return BASE + (/^([a-z]:)?\//i.test(rel) ? urlPath(rel.slice(rel.lastIndexOf("/") + 1)) : urlPath(dir) + encodeURI(rel));
  });
  if (ext === ".glb" || ext === ".gltf") {
    const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js" as string);
    const loader = new GLTFLoader(manager);
    const { MeshoptDecoder } = await import("three/addons/libs/meshopt_decoder.module.js" as string);
    loader.setMeshoptDecoder(MeshoptDecoder);
    // Draco needs a Web Worker, which Node does not have: such a file fails with GLTFLoader's own message.
    const g = await loader.parseAsync(ext === ".gltf" ? bytes.toString("utf8") : ab, BASE + urlPath(dir));
    return g.scene;
  }
  if (ext === ".usdz" || ext === ".usd" || ext === ".usda" || ext === ".usdc") {
    const { USDLoader } = await import("three/addons/loaders/USDLoader.js" as string);
    return core.parseUsd(THREE, USDLoader, ab, manager);
  }
  if (ext === ".obj") {
    const { OBJLoader } = await import("three/addons/loaders/OBJLoader.js" as string);
    return new OBJLoader(manager).parse(bytes.toString("utf8"));
  }
  if (ext === ".fbx") {
    const { FBXLoader } = await import("three/addons/loaders/FBXLoader.js" as string);
    return new FBXLoader(manager).parse(ab, BASE + urlPath(dir));
  }
  if (ext === ".stl") {
    const { STLLoader } = await import("three/addons/loaders/STLLoader.js" as string);
    return core.stlMesh(THREE, new STLLoader().parse(ab));
  }
  if (ext === ".ply") {
    const { PLYLoader } = await import("three/addons/loaders/PLYLoader.js" as string);
    const geometry = new PLYLoader().parse(ab);
    // A PLY without faces is a point cloud.
    if (!geometry.index) return new THREE.Points(geometry, new THREE.PointsMaterial({ color: 0xc5cdd8, vertexColors: !!geometry.getAttribute("color") }));
    return core.plyMesh(THREE, geometry);
  }
  throw new Error(`no reader for ${ext || "this file"}`);
}

/** One drawable thing: a mesh or points with its world matrix and materials. */
interface Item {
  object: Any;
  matrix: Any;
}

/** The visible meshes and points of a model, with instanced meshes expanded. */
function items(THREE: Any, root: Any): Item[] {
  root.updateMatrixWorld(true);
  const out: Item[] = [];
  root.traverseVisible((o: Any) => {
    if (!(o.isMesh || o.isPoints) || !o.geometry?.attributes?.position) return;
    if (o.isInstancedMesh) {
      const m = new THREE.Matrix4();
      for (let i = 0; i < o.count; i++) {
        o.getMatrixAt(i, m);
        out.push({ object: o, matrix: new THREE.Matrix4().multiplyMatrices(o.matrixWorld, m) });
      }
    } else out.push({ object: o, matrix: o.matrixWorld });
  });
  return out;
}

/** The camera: position, basis (right, up, forward) and the tangent of half the vertical field of view. */
interface Camera {
  pos: [number, number, number];
  r: [number, number, number];
  u: [number, number, number];
  f: [number, number, number];
  tan: number;
  aspect: number;
  near: number;
}

const sub = (a: readonly number[], b: readonly number[]) => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!] as [number, number, number];
const dot = (a: readonly number[], b: readonly number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const cross = (a: readonly number[], b: readonly number[]) => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!] as [number, number, number];
const norm = (a: readonly number[]) => {
  const l = Math.hypot(a[0]!, a[1]!, a[2]!) || 1;
  return [a[0]! / l, a[1]! / l, a[2]! / l] as [number, number, number];
};

/**
 * Frames world points (x, y, z triples) from Sight's opening direction so their projected bounds fill the frame:
 * a few passes that move the target to the centre of the projected box and the camera to fit it.
 */
export function frame(points: Float64Array, aspect: number): Camera {
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = points[i + k]!;
      if (v < min[k]!) min[k] = v;
      if (v > max[k]!) max[k] = v;
    }
  }
  const radius = Math.hypot(max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!) / 2;
  if (!(radius > 0) || !Number.isFinite(radius)) throw new Error("the model has no size to frame");
  const dir = norm(VIEW_DIR);
  const f = norm([-dir[0], -dir[1], -dir[2]]);
  const r = norm(cross(f, [0, 1, 0]));
  const u = cross(r, f);
  const tan = Math.tan((FOV_DEG * Math.PI) / 360);
  let target = [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2];
  let dist = radius / Math.sin(Math.atan(tan));
  // A sample of the points is enough to find the bounds on screen.
  const stride = Math.max(1, Math.floor(points.length / 3 / 200_000)) * 3;
  for (let pass = 0; pass < 4; pass++) {
    const pos = [target[0]! + dir[0] * dist, target[1]! + dir[1] * dist, target[2]! + dir[2] * dist];
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < points.length; i += stride) {
      const v = sub([points[i]!, points[i + 1]!, points[i + 2]!], pos);
      const z = Math.max(dot(v, f), radius * 1e-3);
      const x = dot(v, r) / (z * tan * aspect);
      const y = dot(v, u) / (z * tan);
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const half = Math.max((x1 - x0) / 2, (y1 - y0) / 2, 1e-6);
    target = [0, 1, 2].map((k) => target[k]! + r[k]! * cx * dist * tan * aspect + u[k]! * cy * dist * tan);
    // Never inside the model's bounding sphere: everything stays in front of the camera.
    dist = Math.max(dist * (half / FILL), radius * 1.3);
  }
  const pos = [target[0]! + dir[0] * dist, target[1]! + dir[1] * dist, target[2]! + dir[2] * dist] as [number, number, number];
  return { pos, r, u, f, tan, aspect, near: radius * 1e-3 };
}

/** Light directions in camera space (x right, y up, z away from the viewer), pointing towards the light. */
const KEY = norm([-0.45, 0.75, -0.5]);
const FILL_LIGHT = norm([0.7, 0.15, -0.45]);
const RIM = norm([0.2, 0.5, 0.85]);

/** Neutral light on a normal in camera space: ambient, sky from above, a key, a fill and a faint rim; a white surface facing the key reads just under 0.9. */
function lightOn(n: readonly number[], upCam: readonly number[]): number {
  return 0.16 + 0.12 * (0.5 + 0.5 * dot(n, upCam)) + 0.58 * Math.max(0, dot(n, KEY)) + 0.2 * Math.max(0, dot(n, FILL_LIGHT)) + 0.1 * Math.max(0, dot(n, RIM));
}

/** A material's base-colour texture when it was decoded: its picture, UV channel, transform and flip. */
function textureOf(map: Any): { texture: Texture; channel: number; matrix: number[]; flipY: boolean } | null {
  const img = map?.image;
  if (!img || !(img.data instanceof Uint8Array) || !(img.width > 0) || img.data.length !== img.width * img.height * 4) return null;
  map.updateMatrix?.();
  return { texture: { width: img.width, height: img.height, data: img.data }, channel: Number(map.channel) || 0, matrix: map.matrix?.elements ?? [1, 0, 0, 0, 1, 0, 0, 0, 1], flipY: map.flipY !== false };
}

/** Draws the items onto the canvas. Returns what was drawn. */
export function draw(THREE: Any, list: Item[], cam: Camera, c: Canvas): { triangles: number; points: number } {
  const W = c.width;
  const H = c.height;
  const upCam = [cam.r[1], cam.u[1], cam.f[1]];
  const toCam = (x: number, y: number, z: number) => {
    const v = [x - cam.pos[0], y - cam.pos[1], z - cam.pos[2]];
    return [dot(v, cam.r), dot(v, cam.u), dot(v, cam.f)] as [number, number, number];
  };
  const screen = (p: readonly number[]) => ({ x: ((p[0]! / (p[2]! * cam.tan * cam.aspect)) * 0.5 + 0.5) * W, y: (0.5 - (p[1]! / (p[2]! * cam.tan)) * 0.5) * H, z: p[2]! });
  const v = new THREE.Vector3();
  const nm = new THREE.Matrix3();
  let triangles = 0;
  let points = 0;
  const pointRadius = Math.max(1, W / 700);
  for (const { object, matrix } of list) {
    const g = object.geometry;
    const pos = g.attributes.position;
    const nrm = g.attributes.normal;
    const col = g.attributes.color;
    const mats: Any[] = Array.isArray(object.material) ? object.material : [object.material];
    nm.getNormalMatrix(matrix);
    // Positions and normals in camera space, once per vertex.
    const count = pos.count;
    const P = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(matrix);
      const p = toCam(v.x, v.y, v.z);
      P[i * 3] = p[0];
      P[i * 3 + 1] = p[1];
      P[i * 3 + 2] = p[2];
    }
    let N: Float64Array | null = null;
    if (nrm && object.isMesh) {
      N = new Float64Array(count * 3);
      for (let i = 0; i < count; i++) {
        v.fromBufferAttribute(nrm, i).applyMatrix3(nm).normalize();
        N[i * 3] = dot([v.x, v.y, v.z], cam.r);
        N[i * 3 + 1] = dot([v.x, v.y, v.z], cam.u);
        N[i * 3 + 2] = dot([v.x, v.y, v.z], cam.f);
      }
    }
    const baseOf = (mat: Any, i: number): [number, number, number] => {
      const k = mat?.color ? [mat.color.r, mat.color.g, mat.color.b] : [0.8, 0.8, 0.8];
      if (col && mat?.vertexColors) return [k[0]! * col.getX(i), k[1]! * col.getY(i), k[2]! * col.getZ(i)];
      return k as [number, number, number];
    };
    const emissiveOf = (mat: Any) => (mat?.emissive ? [mat.emissive.r * (mat.emissiveIntensity ?? 1), mat.emissive.g * (mat.emissiveIntensity ?? 1), mat.emissive.b * (mat.emissiveIntensity ?? 1)] : [0, 0, 0]);
    const drawn = (mat: Any) => mat && mat.visible !== false && !(mat.transparent && (mat.opacity ?? 1) < 0.05);

    if (object.isPoints) {
      const mat = mats[0];
      if (!drawn(mat)) continue;
      for (let i = 0; i < count; i++) {
        const z = P[i * 3 + 2]!;
        if (z <= cam.near) continue;
        const s = screen([P[i * 3]!, P[i * 3 + 1]!, z]);
        const b = baseOf(mat, i);
        drawPoint(c, s.x, s.y, s.z, pointRadius, [linearToSrgb8(b[0]), linearToSrgb8(b[1]), linearToSrgb8(b[2])]);
        points++;
      }
      continue;
    }
    // Only triangle lists are drawn (loaders turn strips and fans into lists); lines and wireframes are not.
    if (object.isLine || object.isLineSegments) continue;
    const index = g.index;
    const total = index ? index.count : count;
    const groups: Array<{ start: number; count: number; materialIndex: number }> = g.groups?.length && mats.length > 1 ? g.groups : [{ start: g.drawRange?.start ?? 0, count: Math.min(total, g.drawRange?.count ?? Infinity), materialIndex: 0 }];
    for (const grp of groups) {
      const mat = mats[grp.materialIndex ?? 0] ?? mats[0];
      if (!drawn(mat) || mat.wireframe) continue;
      const map = textureOf(mat?.map);
      const uvAttr = map ? g.attributes[map.channel ? `uv${map.channel}` : "uv"] : null;
      const texture = map && uvAttr ? map.texture : null;
      // An emissive map would mask the emission to its glowing parts; without it the whole surface would glow.
      const em = mat?.emissiveMap ? [0, 0, 0] : emissiveOf(mat);
      const alphaCut = mat?.alphaTest > 0 ? mat.alphaTest : mat?.transparent ? 0.5 : 0;
      const uvOf = (i: number): number[] => {
        const u = uvAttr.getX(i);
        const w = uvAttr.getY(i);
        const e = map!.matrix as Any;
        const tu = e[0] * u + e[3] * w + e[6];
        const tv = e[1] * u + e[4] * w + e[7];
        // Row 0 of the decoded picture is its top; a texture with flipY has v = 0 at the bottom.
        return [tu, map!.flipY ? 1 - tv : tv];
      };
      const end = Math.min(total, grp.start + grp.count);
      for (let t = grp.start; t + 2 < end; t += 3) {
        const ia = index ? index.getX(t) : t;
        const ib = index ? index.getX(t + 1) : t + 1;
        const ic = index ? index.getX(t + 2) : t + 2;
        const a = [P[ia * 3]!, P[ia * 3 + 1]!, P[ia * 3 + 2]!];
        const b = [P[ib * 3]!, P[ib * 3 + 1]!, P[ib * 3 + 2]!];
        const d = [P[ic * 3]!, P[ic * 3 + 1]!, P[ic * 3 + 2]!];
        if (a[2]! <= cam.near || b[2]! <= cam.near || d[2]! <= cam.near) continue;
        if (++triangles > MAX_TRIANGLES) throw new Error(`the model has more than ${MAX_TRIANGLES} triangles`);
        const face = norm(cross(sub(b, a), sub(d, a)));
        const shade = (i: number, p: readonly number[]): number[] => {
          let n: readonly number[] = N ? [N[i * 3]!, N[i * 3 + 1]!, N[i * 3 + 2]!] : face;
          // Lit from the side that faces the viewer: back faces and flipped normals still read as surfaces.
          if (dot(n, p) > 0) n = [-n[0]!, -n[1]!, -n[2]!];
          const l = lightOn(n, upCam);
          const k = baseOf(mat, i);
          return [k[0] * l, k[1] * l, k[2] * l];
        };
        drawTriangle(c, screen(a), screen(b), screen(d), {
          colors: [shade(ia, a), shade(ib, b), shade(ic, d)],
          add: em,
          texture,
          ...(texture ? { uvs: [uvOf(ia), uvOf(ib), uvOf(ic)] as const } : {}),
          alphaCut: texture ? alphaCut : 0,
        });
      }
    }
  }
  return { triangles, points };
}

/** World positions of every vertex of the items, for framing. */
function worldPoints(THREE: Any, list: Item[]): Float64Array {
  const total = list.reduce((n, it) => n + it.object.geometry.attributes.position.count, 0);
  const out = new Float64Array(total * 3);
  const v = new THREE.Vector3();
  let o = 0;
  for (const { object, matrix } of list) {
    const pos = object.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(matrix);
      if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) continue;
      out[o++] = v.x;
      out[o++] = v.y;
      out[o++] = v.z;
    }
  }
  return out.subarray(0, o);
}

/** A local file as a byte source (read on demand: a large splat file is never held whole). */
async function fileSource(path: string): Promise<{ src: ByteSource; close(): Promise<void> }> {
  const fh = await open(path, "r");
  const size = (await fh.stat()).size;
  return {
    src: {
      size,
      read: async (start, length) => {
        const b = Buffer.alloc(Math.max(0, Math.min(length, size - start)));
        const { bytesRead } = await fh.read(b, 0, b.length, start);
        return b.subarray(0, bytesRead);
      },
    },
    close: () => fh.close(),
  };
}

/**
 * Draws a Gaussian splat (ADR-0118): read with a stride under the budget, framed to the opaque splats' percentile
 * bounds from Sight's opening direction, blended front to back. A strided read draws its splats larger (the cube
 * root of the stride) so surfaces stay closed.
 */
export async function renderSplat(src: ByteSource, format: SplatFormat, width: number, height: number, budget = SPLAT_BUDGET): Promise<{ canvas: Canvas; splats: number; of: number; coverage: number }> {
  const splats = await readSplats(src, format, budget);
  // A file that reads fine but gives nothing to show (one splat, all at one point, too faint or small to cover a
  // pixel) keeps its icon: it is not broken, so it is not a failure.
  const points = framePoints(splats);
  if (!points.length) throw new SplatUnsupported("the splats have no position to frame");
  let cam: ReturnType<typeof frame>;
  try {
    cam = frame(points, width / height);
  } catch {
    throw new SplatUnsupported("the splats have no size to frame");
  }
  const canvas = createCanvas(width, height, BG_TOP, BG_BOTTOM);
  const { drawn, covered } = drawSplats(splats, cam, canvas, Math.cbrt(splats.stride));
  if (!drawn || !covered) throw new SplatUnsupported("the splats are too faint or small to draw");
  return { canvas, splats: splats.count, of: splats.total, coverage: covered / (width * height) };
}

async function main(): Promise<void> {
  const [input, name, output, w, h] = process.argv.slice(2);
  const width = Number(w);
  const height = Number(h);
  if (!input || !name || !output || !(width > 0) || !(height > 0)) throw new Error("usage: render3d.ts <input> <name> <output.rgb> <width> <height>");
  const say = (o: unknown): void => void process.stdout.write(`${JSON.stringify(o)}\n`);
  const splat = async (src: ByteSource, format: SplatFormat) => {
    const sw = Math.max(1, Math.round(width / SPLAT_DOWNSCALE));
    const sh = Math.max(1, Math.round(height / SPLAT_DOWNSCALE));
    try {
      const r = await renderSplat(src, format, sw, sh);
      await writeFile(output, r.canvas.rgb);
      say({ drawn: true, triangles: 0, points: 0, splats: r.splats, of: r.of, coverage: r.coverage, width: sw, height: sh });
    } catch (e) {
      if (e instanceof SplatUnsupported) return say({ drawn: false, reason: e.message });
      throw e;
    }
  };
  // A splat file is read where it lies, in parts; anything else is read whole by source().
  const ext = extOf(name);
  if (ext !== ".zip") {
    const file = await fileSource(input);
    try {
      const format = splatFormatOf(ext, await file.src.read(0, 65536), plyHeaderIsSplat);
      if (format) return await splat(file.src, format);
    } finally {
      await file.close();
    }
  }
  const src = await source(input, name);
  if ("skip" in src) return say({ drawn: false, reason: src.skip });
  if (ext === ".zip") {
    const format = splatFormatOf(src.ext, src.bytes.subarray(0, 65536), plyHeaderIsSplat);
    if (format) return splat(bufferSource(src.bytes), format);
  }
  hookThree();
  installGlobals(src.resources);
  const THREE: Any = await import("three" as string);
  hookImageLoaders(THREE, src.resources);
  const root = await load(THREE, src.bytes, src.ext, src.dir);
  if (!root) throw new Error("no model in this file");
  await texturesSettled();
  const list = items(THREE, root);
  if (!list.length) throw new Error("the model has no meshes to draw");
  const cam = frame(worldPoints(THREE, list), width / height);
  const canvas = createCanvas(width, height, BG_TOP, BG_BOTTOM);
  const stats = draw(THREE, list, cam, canvas);
  const covered = coverage(canvas);
  if (!covered) throw new Error("nothing of the model was drawn");
  await writeFile(output, canvas.rgb);
  say({ drawn: true, ...stats, coverage: covered / (width * height), width, height });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    () => process.exit(0),
    (e: unknown) => {
      process.stderr.write(`${(e as Error)?.message ?? String(e)}\n`);
      process.exit(1);
    },
  );
}
