// Media processing with ffprobe and ffmpeg (ADR-0013): stream-friendly video, poster, scrub sprite, image versions.

import { spawn } from "node:child_process";
import { setPriority } from "node:os";
import { createReadStream } from "node:fs";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import type { StorageRegistry } from "../../server/src/files/storage.ts";
import { loadSettings } from "../../server/src/settings.ts";
import { mediaOptions, type MediaOptions } from "../../server/src/files/media-settings.ts";
import { trashLater } from "../../server/src/files/files.ts";
import { cinespaceLut, describePlan, isProjectColor, resolveColor, type ColorPlan } from "../../server/src/files/color.ts";
import { projectOfFile } from "../../server/src/files/regenerate.ts";
import { MetaService, type LoadedSchema } from "../../server/src/meta/meta.ts";
import { extOf, isModelFile, pickMainModel } from "../../server/src/files/model3d.ts";
import { readZipIndex } from "../../server/src/files/zip.ts";

export const IMAGE_WEB_MAX = 2048;
export const IMAGE_THUMB_MAX = 480;
const IMAGE_CODECS = new Set(["png", "mjpeg", "jpeg2000", "exr", "tiff", "dpx", "webp", "bmp", "gif", "targa", "sgi", "psd", "hdr"]);

export interface Probe {
  kind: "video" | "image" | "other";
  width: number | null;
  height: number | null;
  duration: number | null;
  fps: number | null;
  hasAudio: boolean;
  /** The video stream's colour matrix as ffprobe names it (`bt709`, `smpte170m`, ...), or null when untagged. */
  colorSpace?: string | null;
  /** The stream's primaries and transfer as ffprobe names them, or null when untagged. */
  colorPrimaries?: string | null;
  colorTransfer?: string | null;
  /** The picture's own length, when the stream says; audio can run longer than the container's duration shows. */
  videoDuration?: number | null;
  /** The video stream's codec as ffprobe names it (`exr`, `h264`, ...). */
  codec?: string | null;
  /** Whether the pixels carry alpha (`rgba`, `gbrapf32le`, `yuva420p`, ...). */
  alpha?: boolean;
}

/**
 * A failure that trying again will not fix (ADR-0112: a 3D file the renderer cannot draw). The worker marks the file
 * failed with the reason and does not retry; the file itself stays usable.
 */
export class FinalError extends Error {}

export interface Rendition {
  kind: string;
  file: string;
  mime: string;
  width: number | null;
  height: number | null;
  extra?: Record<string, unknown>;
}

/** Runs a tool and resolves with stdout; rejects with the tail of stderr. */
export function runTool(cmd: string, args: string[], timeoutMs = 2 * 3600 * 1000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    // Low CPU priority keeps the API and database responsive while ffmpeg works (ADR-0015).
    try {
      if (child.pid) setPriority(child.pid, 10);
    } catch {
      // Not permitted on some systems; encoding still works at normal priority.
    }
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`${cmd} could not start: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} failed (${code}): ${err.trim().split("\n").slice(-3).join(" | ")}`));
    });
  });
}

export async function probe(path: string): Promise<Probe> {
  let info: { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> };
  try {
    info = JSON.parse(await runTool("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path], 120_000));
  } catch {
    return { kind: "other", width: null, height: null, duration: null, fps: null, hasAudio: false };
  }
  const video = info.streams?.find((s) => s.codec_type === "video");
  const hasAudio = !!info.streams?.some((s) => s.codec_type === "audio");
  if (!video) return { kind: "other", width: null, height: null, duration: null, fps: null, hasAudio };
  const width = Number(video.width) || null;
  const height = Number(video.height) || null;
  const [num, den] = String(video.avg_frame_rate ?? video.r_frame_rate ?? "0/1").split("/").map(Number);
  const fps = num && den ? num / den : null;
  const duration = Number(info.format?.duration ?? video.duration) || null;
  const frames = Number(video.nb_frames) || null;
  // Still images come as one-frame "videos" from image codecs.
  const isImage = IMAGE_CODECS.has(String(video.codec_name)) && (frames === null || frames <= 1) && (duration === null || duration < 0.1 || String(info.format?.format_name ?? "").includes("_pipe") || String(info.format?.format_name ?? "").startsWith("image2"));
  const tag = (v: unknown) => (typeof v === "string" && v !== "unknown" && v !== "unspecified" ? v : null);
  const videoDuration = Number(video.duration) || null;
  return {
    kind: isImage ? "image" : "video",
    width,
    height,
    duration: isImage ? null : duration,
    fps: isImage ? null : fps,
    hasAudio,
    colorSpace: tag(video.color_space),
    colorPrimaries: tag(video.color_primaries),
    colorTransfer: tag(video.color_transfer),
    videoDuration: isImage ? null : videoDuration,
    codec: typeof video.codec_name === "string" ? video.codec_name : null,
    alpha: /^(yuva|gbrap|ya[0-9]|rgba|bgra|argb|abgr|rgb32|bgr32)/.test(String(video.pix_fmt ?? "")),
  };
}

/** Whether a source holds scene-linear light (ADR-0106): EXR and Radiance HDR, or anything tagged linear. */
export function isSceneLinear(p: Pick<Probe, "codec" | "colorTransfer">): boolean {
  return p.codec === "exr" || p.codec === "hdr" || p.colorTransfer === "linear";
}

/**
 * A converted source in the filter graph (ADR-0106): the LUT file and the filter that applies it. Pixels go through it
 * as 32-bit float RGB, so scene-linear values above 1 reach the view instead of being clipped first.
 */
export interface ColorStep {
  plan: ColorPlan;
  lut: string;
  /** Keep the alpha plane through the conversion (still images; video and JPEG renditions have none). */
  alpha?: boolean;
}

/**
 * A path as a filter option value inside `-vf`: escaped once for the option parser (`\` `'` `:`), then once more for
 * the graph parser (`\` `'` `[` `]` `,` `;`). Windows backslashes become slashes first.
 */
export function filterPath(path: string): string {
  const option = path.replace(/\\/g, "/").replace(/[\\':]/g, "\\$&");
  return option.replace(/[\\'[\],;]/g, "\\$&");
}

export const lutFilter = (c: ColorStep) => `format=${c.alpha ? "gbrapf32le" : "gbrpf32le"},lut3d=file=${filterPath(c.lut)}:interp=tetrahedral`;

/** A failed support check is asked again after this long: it may have failed for a passing reason (load, disk). */
const SUPPORT_RECHECK_MS = 10 * 60 * 1000;
let colorSupport: { result: Promise<string | null>; at: number } | null = null;

/** Replaces the cached support check (tests: a worker whose ffmpeg cannot convert). Undefined checks again. */
export function setColorSupport(result: string | null | undefined): void {
  colorSupport = result === undefined ? null : { result: Promise.resolve(result), at: Number.POSITIVE_INFINITY };
}

/**
 * Whether this ffmpeg converts colours: `lut3d` with a cinespace shaper on float pixels (FFmpeg 4.4 and later).
 * Resolves with null when it does, else the reason. A success is kept for the process; a failure for ten minutes.
 */
export async function checkColorSupport(dir = tmpdir()): Promise<string | null> {
  if (colorSupport && (await colorSupport.result) !== null && Date.now() - colorSupport.at > SUPPORT_RECHECK_MS) colorSupport = null;
  colorSupport ??= {
    at: Date.now(),
    result: (async () => {
      const plan: ColorPlan = { space: "lin_rec709", view: "standard", display: "srgb" };
      const lut = join(dir, `coreline-color-check-${process.pid}.csp`);
      try {
        await writeFile(lut, cinespaceLut(plan, 2));
        await runTool("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=2x2:d=0.04", "-frames:v", "1", "-vf", lutFilter({ plan, lut }), "-f", "null", "-"], 60_000);
        return null;
      } catch (e) {
        return `this ffmpeg cannot apply a colour LUT to float pixels (lut3d, FFmpeg 4.4 or later): ${(e as Error).message}`.slice(0, 500);
      } finally {
        await rm(lut, { force: true });
      }
    })(),
  };
  return colorSupport.result;
}

/**
 * Tries a file's conversion on its first frame: null when it works, else the reason. An odd pixel format or a LUT
 * ffmpeg refuses shows here in a fraction of a second, so a failure of the full encode later is the file's own.
 */
export async function tryColorStep(input: string, step: ColorStep): Promise<string | null> {
  try {
    await runTool("ffmpeg", ["-v", "error", "-i", input, "-frames:v", "1", "-vf", lutFilter(step), "-f", "null", "-"], 120_000);
    return null;
  } catch (e) {
    return `the colour conversion failed: ${(e as Error).message}`.slice(0, 500);
  }
}


const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** Size after fitting inside `max` (by width for video, by the longer side for images), never upscaling. */
export function fit(width: number, height: number, max: number, byLongerSide = false): { width: number; height: number } {
  const scale = Math.min(1, max / (byLongerSide ? Math.max(width, height) : width));
  return { width: even(width * scale), height: even(height * scale) };
}

/** Size after fitting a frame inside a long side and a short side cap, either orientation, never upscaling. */
export function fitBox(width: number, height: number, long: number, short: number): { width: number; height: number } {
  const scale = Math.min(1, long / Math.max(width, height), short / Math.min(width, height));
  return { width: even(width * scale), height: even(height * scale) };
}

/** swscale's matrix constants (`auto`, `bt601`, `bt470`, `smpte170m`, `bt709`, `fcc`, `smpte240m`, `bt2020`), by ffprobe's name. */
const MATRICES: Record<string, string> = { bt709: "bt709", smpte170m: "smpte170m", bt470bg: "bt601", bt2020nc: "bt2020", bt2020c: "bt2020", fcc: "fcc", smpte240m: "smpte240m" };

/**
 * Whether the source is HDR or wide gamut (BT.2020 primaries, PQ or HLG). Converting only its matrix to BT.709 and
 * tagging it BT.709 would show it flat and washed out, so its own tags are kept until tone mapping exists (ADR-0072).
 */
export function isWideColour(p: Pick<Probe, "colorPrimaries" | "colorTransfer" | "colorSpace">): boolean {
  return p.colorPrimaries === "bt2020" || p.colorTransfer === "smpte2084" || p.colorTransfer === "arib-std-b67" || p.colorSpace === "bt2020nc" || p.colorSpace === "bt2020c";
}

/**
 * The matrix to read the source's YUV with. Untagged sources are read as players do: BT.709 for HD (1280 wide or more,
 * or taller than 576 lines), BT.601 below. RGB sources have none (the matrix is ignored).
 */
export function sourceMatrix(p: Pick<Probe, "colorSpace" | "width" | "height">): string {
  const hd = (p.width ?? 1920) >= 1280 || (p.height ?? 1080) > 576;
  return (p.colorSpace && MATRICES[p.colorSpace]) || (hd ? "bt709" : "smpte170m");
}

/**
 * The scale filter and colour tags of a browser video (the web version and the scrub copy): BT.709, or the source's
 * own tags for wide-colour sources (ADR-0072). A converted source (ADR-0106) goes through its LUT after scaling.
 */
function videoColour(p: Probe, width: number, height: number, color: ColorStep | null = null): { vf: string; tags: string[] } {
  const matrix = sourceMatrix(p);
  // A converted source is Rec.709 display RGB after its LUT, whatever it was tagged.
  const wide = !color && isWideColour(p);
  // Wide-colour sources keep the tags they came with (only the ones they have); everything else becomes BT.709.
  const colourTags = wide
    ? [
        ...(p.colorSpace ? ["-colorspace", p.colorSpace] : []),
        ...(p.colorPrimaries ? ["-color_primaries", p.colorPrimaries] : []),
        ...(p.colorTransfer ? ["-color_trc", p.colorTransfer] : []),
        "-color_range", "tv",
      ]
    : ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
  // Newer ffmpeg (7.1+) takes an encoder's colour properties from the frames and lets them override the options above,
  // so the frames carry the same tags (setparams exists in every supported version).
  const frameTags = wide
    ? ["setparams=range=tv", p.colorSpace && `colorspace=${p.colorSpace}`, p.colorPrimaries && `color_primaries=${p.colorPrimaries}`, p.colorTransfer && `color_trc=${p.colorTransfer}`].filter(Boolean).join(":")
    : "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";
  const vf = color
    ? `scale=${width}:${height}:flags=lanczos:in_color_matrix=${matrix},${lutFilter(color)},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,${frameTags}`
    : `scale=${width}:${height}:flags=lanczos:in_color_matrix=${matrix}:out_color_matrix=${wide ? matrix : "bt709"}:out_range=tv,format=yuv420p,${frameTags}`;
  return { vf, tags: colourTags };
}

/** ffmpeg arguments for the web version: H.264 High, capped CRF, keyframes every N seconds, BT.709 tagged (ADR-0072). */
export function webVideoArgs(input: string, output: string, p: Probe, o: MediaOptions, color: ColorStep | null = null): { args: string[]; width: number; height: number } {
  const web = fitBox(p.width ?? 1920, p.height ?? 1080, o.long, o.short);
  const gop = Math.max(1, Math.round((p.fps && p.fps > 0 ? p.fps : 25) * o.keyframeSeconds));
  const colour = videoColour(p, web.width, web.height, color);
  const args = [
    "-v", "error", "-y", "-i", input,
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", colour.vf,
    "-c:v", "libx264", "-preset", o.preset, "-crf", String(o.crf), "-profile:v", "high",
    "-maxrate", `${o.maxrate}k`, "-bufsize", `${o.maxrate * 2}k`,
    "-g", String(gop), "-keyint_min", String(gop),
    ...colour.tags,
    "-c:a", "aac", "-b:a", `${o.audioBitrate}k`, "-ac", "2",
    "-movflags", "+faststart",
    output,
  ];
  return { args, width: web.width, height: web.height };
}

/** The scrub copy's size cap (long side, short side) and keyframe interval in frames (ADR-0107). */
export const SCRUB_COPY = { long: 960, short: 540, keyframeFrames: 4, crf: 26 } as const;

/**
 * ffmpeg arguments for the scrub copy (ADR-0107): the picture only, small, a keyframe every 4 frames and no B-frames,
 * so a seek decodes at most 3 frames. Sight's player shows it over the web version while a timeline is dragged and
 * seeks the web version once when the drag ends.
 */
export function scrubCopyArgs(input: string, output: string, p: Probe, color: ColorStep | null = null): { args: string[]; width: number; height: number } {
  const size = fitBox(p.width ?? 1920, p.height ?? 1080, SCRUB_COPY.long, SCRUB_COPY.short);
  const colour = videoColour(p, size.width, size.height, color);
  const args = [
    "-v", "error", "-y", "-i", input,
    "-map", "0:v:0", "-an",
    "-vf", colour.vf,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", String(SCRUB_COPY.crf), "-profile:v", "high",
    "-g", String(SCRUB_COPY.keyframeFrames), "-keyint_min", String(SCRUB_COPY.keyframeFrames), "-sc_threshold", "0", "-bf", "0",
    ...colour.tags,
    "-movflags", "+faststart",
    output,
  ];
  return { args, width: size.width, height: size.height };
}

/**
 * The scrub sound's format (ADR-0116): what Sight's scrub audio (viewers/scrub-audio.js) reads with byte ranges. Raw
 * 16-bit little-endian mono PCM with no header, so byte 2·n is sample n and sample 0 is the start of the clip.
 */
export const SCRUB_AUDIO = { sampleRate: 16000, channels: 1, format: "s16le" } as const;

/**
 * ffmpeg arguments for the scrub sound (ADR-0116): the first audio stream as headerless mono PCM. Silence fills the
 * gap when the audio starts after the picture, so the samples line up with the player's clock.
 */
export function scrubAudioArgs(input: string, output: string): string[] {
  return [
    "-v", "error", "-y", "-i", input,
    "-map", "0:a:0", "-vn", "-sn", "-dn",
    "-af", "aresample=async=1:first_pts=0",
    "-ac", String(SCRUB_AUDIO.channels), "-ar", String(SCRUB_AUDIO.sampleRate),
    "-c:a", "pcm_s16le", "-f", SCRUB_AUDIO.format,
    output,
  ];
}

/**
 * The scrub sound for a video with an audio track (ADR-0116). It is optional: a failure leaves the file ready without
 * it, and the reason goes on the web version's record (`scrubAudioError`) and in the log.
 */
export async function makeScrubAudio(input: string, dir: string, p: Probe): Promise<{ rendition: Rendition | null; error: string | null }> {
  if (!p.hasAudio) return { rendition: null, error: null };
  const file = join(dir, "scrub_audio.pcm");
  try {
    await runTool("ffmpeg", scrubAudioArgs(input, file));
    const size = (await stat(file)).size;
    if (size < 2) throw new Error("the audio track decoded to no samples");
    return {
      rendition: { kind: "scrub_audio", file, mime: "application/octet-stream", width: null, height: null, extra: { ...SCRUB_AUDIO, samples: Math.floor(size / 2) } },
      error: null,
    };
  } catch (e) {
    await rm(file, { force: true });
    return { rendition: null, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) };
  }
}

/** The scale filter for a JPEG (poster, filmstrip): JPEG viewers read BT.601 full range. A converted source goes through its LUT first. */
const jpegScale = (width: number, height: number, p: Probe, color: ColorStep | null = null) =>
  color
    ? `scale=${width}:${height}:in_color_matrix=${sourceMatrix(p)},${lutFilter(color)},scale=out_color_matrix=bt601:out_range=pc`
    : `scale=${width}:${height}:in_color_matrix=${sourceMatrix(p)}:out_color_matrix=bt601:out_range=pc`;

export async function makeVideoRenditions(input: string, dir: string, p: Probe, o: MediaOptions, color: ColorStep | null = null): Promise<Rendition[]> {
  const w = p.width ?? 1920;
  const h = p.height ?? 1080;
  const out: Rendition[] = [];

  const web = webVideoArgs(input, join(dir, "web.mp4"), p, o, color);
  await runTool("ffmpeg", web.args);
  out.push({ kind: "web", file: join(dir, "web.mp4"), mime: "video/mp4", width: web.width, height: web.height });

  // The scrub copy (ADR-0107): what Sight's player seeks while a timeline is dragged.
  const scrub = scrubCopyArgs(input, join(dir, "scrub_copy.mp4"), p, color);
  await runTool("ffmpeg", scrub.args);
  out.push({ kind: "scrub_copy", file: join(dir, "scrub_copy.mp4"), mime: "video/mp4", width: scrub.width, height: scrub.height });

  // The picture's own length: audio may run on past the last frame.
  const duration = p.videoDuration ?? p.duration ?? 0;
  // A frame at the very end may not decode: stay a little before it.
  const posterAt = duration > 0 ? Math.min(duration * (o.posterPosition / 100), Math.max(0, duration - 0.1)) : 0;
  const poster = fit(w, h, o.posterWidth);
  const posterFile = join(dir, "poster.jpg");
  const grab = (at: number) => runTool("ffmpeg", ["-v", "error", "-y", "-ss", at.toFixed(3), "-i", input, "-frames:v", "1", "-vf", jpegScale(poster.width, poster.height, p, color), "-q:v", "3", posterFile]);
  // A seek past the last frame writes nothing: ffmpeg 6 still succeeds, ffmpeg 8 fails. Take the first frame then.
  let missed: unknown = null;
  await grab(posterAt).catch((e: unknown) => (missed = e));
  if (missed !== null || !(await stat(posterFile).catch(() => null))) {
    if (posterAt === 0 && missed !== null) throw missed;
    await grab(0);
  }
  out.push({ kind: "poster", file: join(dir, "poster.jpg"), mime: "image/jpeg", width: poster.width, height: poster.height, ...(await colorExtra(posterFile, dir)) });

  // Scrub sprite: frames evenly spread over the clip, tiled in a grid; the client picks frame floor(x / width * frames).
  const totalFrames = p.fps && duration ? Math.floor(duration * p.fps) : o.filmstripFrames;
  const frames = Math.max(1, Math.min(o.filmstripFrames, totalFrames));
  const columns = Math.min(o.filmstripColumns, frames);
  const rows = Math.ceil(frames / columns);
  const tile = fit(w, h, o.filmstripTileWidth);
  const rate = duration > 0 ? frames / duration : 1;
  await runTool("ffmpeg", [
    "-v", "error", "-y", "-i", input,
    "-vf", `fps=${rate.toFixed(6)},${jpegScale(tile.width, tile.height, p, color)},tile=${columns}x${rows}`,
    "-frames:v", "1", "-q:v", "4",
    join(dir, "scrub.jpg"),
  ]);
  out.push({
    kind: "scrub",
    file: join(dir, "scrub.jpg"),
    mime: "image/jpeg",
    width: tile.width * columns,
    height: tile.height * rows,
    extra: { frames, columns, rows, tileWidth: tile.width, tileHeight: tile.height, interval: duration > 0 ? duration / frames : null },
  });

  // The scrub sound (ADR-0116): only for a video with sound, and never a reason to fail the file. The web version's
  // record says whether the video has sound, so a player tells "silent" from "not made".
  const sound = await makeScrubAudio(input, dir, p);
  const webRow = out.find((r) => r.kind === "web");
  if (webRow) webRow.extra = { ...webRow.extra, audio: p.hasAudio, ...(sound.error ? { scrubAudioError: sound.error } : {}) };
  if (sound.error) console.warn(`scrub sound not made: ${sound.error}`);
  if (sound.rendition) out.push(sound.rendition);
  return out;
}

export async function makeImageRenditions(input: string, dir: string, p: Probe, color: ColorStep | null = null): Promise<Rendition[]> {
  const w = p.width ?? IMAGE_WEB_MAX;
  const h = p.height ?? IMAGE_WEB_MAX;
  const out: Rendition[] = [];
  for (const [kind, max] of [["web", IMAGE_WEB_MAX], ["thumb", IMAGE_THUMB_MAX]] as const) {
    const size = fit(w, h, max, true);
    const file = join(dir, `${kind}.webp`);
    await runTool("ffmpeg", ["-v", "error", "-y", "-i", input, "-frames:v", "1", "-vf", `scale=${size.width}:${size.height}:flags=lanczos${color ? `,${lutFilter({ ...color, alpha: p.alpha === true })}` : ""}`, "-quality", "85", file]);
    out.push({ kind, file, mime: "image/webp", width: size.width, height: size.height, ...(kind === "thumb" ? await colorExtra(file, dir) : {}) });
  }
  return out;
}

/** A 3D file's poster and thumbnail sizes (ADR-0112); the model is drawn at twice the poster's size and scaled down. */
export const MODEL_POSTER = { width: 1280, height: 720 } as const;
export const MODEL_THUMB = { width: 480, height: 270 } as const;
const MODEL_SUPERSAMPLE = 2;
/** The renderer process's limits: a model it cannot draw in this time or memory gets no poster. */
export const MODEL_RENDER_TIMEOUT_MS = 180_000;
const MODEL_RENDER_HEAP_MB = 3072;
const RENDER_SCRIPT = fileURLToPath(new URL("./render3d.ts", import.meta.url));

/** What the renderer process answered: drawn with its stats, or nothing to draw and why. */
export type ModelRender =
  | { drawn: true; triangles: number; points: number; splats?: number; of?: number; coverage: number; width?: number; height?: number }
  | { drawn: false; reason: string };

/**
 * Runs the renderer process (render3d.ts) on a 3D file: raw RGB at `width` × `height` into `output`. Rejects with a
 * FinalError carrying the renderer's own message when the file cannot be drawn, in time or at all.
 */
export function renderModel(input: string, name: string, output: string, width: number, height: number, timeoutMs = MODEL_RENDER_TIMEOUT_MS): Promise<ModelRender> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${MODEL_RENDER_HEAP_MB}`, RENDER_SCRIPT, input, name, output, String(width), String(height)], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      if (child.pid) setPriority(child.pid, 10);
    } catch {
      // Not permitted on some systems.
    }
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d) => (out = (out + d).slice(-4000)));
    child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`the 3D renderer could not start: ${e.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      // A timeout or a kill (the memory limit, an OOM killer under load) may pass: pg-boss tries again.
      if (timedOut) return reject(new Error(`3D preview: the model took longer than ${Math.round(timeoutMs / 1000)} s to draw`));
      if (signal) return reject(new Error(`3D preview: the renderer was stopped (${signal})`));
      const last = out.trim().split("\n").pop() ?? "";
      if (code === 0) {
        try {
          return resolve(JSON.parse(last) as ModelRender);
        } catch {
          return reject(new Error(`the 3D renderer answered nothing readable: ${last.slice(0, 200)}`));
        }
      }
      // The model's own failure (unreadable, too large, nothing to draw) is the last line it wrote: final.
      const why = (err.trim().split("\n").filter((l) => l && !/^\s*at /.test(l)).pop() ?? `exit ${code}`).replace(/^THREE\.\w+:\s*/, "");
      reject(new FinalError(`3D preview: ${why}`.slice(0, 500)));
    });
  });
}

/**
 * Whether a local .zip holds a model, as the review screen would open it (ADR-0040). An archive the reader refuses
 * (too many entries, broken) is not one: it is kept as a plain file.
 */
export async function archiveHasModel(path: string, name: string): Promise<boolean> {
  const fh = await open(path, "r");
  try {
    const size = (await fh.stat()).size;
    const members = await readZipIndex(async (start, end) => {
      const b = Buffer.alloc(end - start + 1);
      const { bytesRead } = await fh.read(b, 0, b.length, start);
      return b.subarray(0, bytesRead);
    }, size);
    return pickMainModel(members, name) !== null;
  } catch {
    return false;
  } finally {
    await fh.close();
  }
}

/**
 * A 3D file's renditions (ADR-0112, splats ADR-0118): a poster (the large picture) and a thumbnail, both WebP, drawn
 * from the same still. None for a file the renderer does not draw (an archive without a model, a splat variant it
 * does not read): it keeps its icon.
 */
export async function makeModelRenditions(input: string, dir: string, name: string): Promise<Rendition[]> {
  const raw = join(dir, "model.rgb");
  const w = MODEL_POSTER.width * MODEL_SUPERSAMPLE;
  const h = MODEL_POSTER.height * MODEL_SUPERSAMPLE;
  const r = await renderModel(input, name, raw, w, h);
  if (!r.drawn) {
    console.log(`${name}: no 3D preview (${r.reason})`);
    return [];
  }
  // The renderer says what size it wrote (splats are drawn at the poster's size, models at twice it).
  const rw = r.width ?? w;
  const rh = r.height ?? h;
  const out: Rendition[] = [];
  for (const [kind, size] of [["poster", MODEL_POSTER], ["thumb", MODEL_THUMB]] as const) {
    const file = join(dir, `${kind}.webp`);
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${rw}x${rh}`, "-i", raw, "-frames:v", "1", "-vf", `scale=${size.width}:${size.height}:flags=area`, "-quality", "85", file]);
    out.push({ kind, file, mime: "image/webp", width: size.width, height: size.height, ...(kind === "thumb" ? await colorExtra(file, dir) : {}) });
  }
  await rm(raw, { force: true });
  return out;
}

/** Side of the pixel grid a picture is read back at to find its colour. */
const COLOR_GRID = 24;

/**
 * A picture's dominant colour as `#rrggbb` (ADR-0078), from its pixels as RGB triplets: pixels are grouped in 512
 * buckets (3 bits per channel), each weighted by its chroma so grey, near-black and near-white count little; the
 * heaviest bucket wins and its mean is the colour. Null without pixels.
 */
export function dominantColor(rgb: Uint8Array): string | null {
  const n = Math.floor(rgb.length / 3);
  if (!n) return null;
  const weight = new Float64Array(512);
  const sums = new Float64Array(512 * 3);
  const counts = new Uint32Array(512);
  for (let i = 0; i < n; i++) {
    const r = rgb[i * 3]!;
    const g = rgb[i * 3 + 1]!;
    const b = rgb[i * 3 + 2]!;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    // Chroma rather than saturation: a vivid sky outweighs a dark, barely tinted ground that covers more of it.
    const chroma = (max - min) / 255;
    // Very dark or very light pixels carry little colour, whatever their saturation reads.
    const tone = max < 32 || min > 235 ? 0.1 : 1;
    const bucket = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    weight[bucket]! += (0.05 + chroma) * tone;
    counts[bucket]! += 1;
    sums[bucket * 3]! += r;
    sums[bucket * 3 + 1]! += g;
    sums[bucket * 3 + 2]! += b;
  }
  let best = 0;
  for (let k = 1; k < 512; k++) if (weight[k]! > weight[best]!) best = k;
  const c = counts[best]!;
  const hex = (v: number) => Math.round(v / c).toString(16).padStart(2, "0");
  return `#${hex(sums[best * 3]!)}${hex(sums[best * 3 + 1]!)}${hex(sums[best * 3 + 2]!)}`;
}

/** `{ extra: { color } }` for a picture the worker just made; nothing when it cannot be read (the colour is optional). */
async function colorExtra(picture: string, dir: string): Promise<{ extra?: Record<string, unknown> }> {
  const raw = join(dir, "color.rgb");
  try {
    await runTool("ffmpeg", ["-v", "error", "-y", "-i", picture, "-frames:v", "1", "-vf", `scale=${COLOR_GRID}:${COLOR_GRID}:flags=area`, "-f", "rawvideo", "-pix_fmt", "rgb24", raw]);
    const color = dominantColor(new Uint8Array(await readFile(raw)));
    return color ? { extra: { color } } : {};
  } catch {
    return {};
  } finally {
    await rm(raw, { force: true });
  }
}

/**
 * Processes one file: probe, make renditions, store them, record them, mark the file ready.
 * Safe to run again for the same file (a retry replaces earlier renditions).
 */
export async function processFile(pool: pg.Pool, storages: StorageRegistry, fileId: number, again = false): Promise<void> {
  const f = (await pool.query("SELECT * FROM files WHERE id = $1", [fileId])).rows[0];
  if (!f) return;
  const storage = storages.get(f.storage);
  const dir = await mkdtemp(join(tmpdir(), "coreline-media-"));
  try {
    // ffmpeg reads local files directly; other storages are copied to a temp file first.
    let input = storage.localPath?.(f.key);
    if (!input) {
      input = join(dir, "original");
      const { createWriteStream } = await import("node:fs");
      const { pipeline } = await import("node:stream/promises");
      await pipeline(await storage.read(f.key), createWriteStream(input));
    }
    // A 3D model is not media ffprobe reads (ADR-0112): drawn by the 3D renderer instead. A .zip is one only when it
    // holds a model; any other archive stays a plain file (no previews, no size ceiling, no failure state).
    const model = isModelFile(f) && (extOf(f.name) !== ".zip" || (await archiveHasModel(input, f.name)));
    const p: Probe = model ? { kind: "other", width: null, height: null, duration: null, fps: null, hasAudio: false } : await probe(input);
    await pool.query("UPDATE files SET kind = $2, width = $3, height = $4, duration = $5, fps = $6, updated_at = now() WHERE id = $1", [
      fileId,
      p.kind,
      p.width,
      p.height,
      p.duration,
      p.fps,
    ]);
    // Files past the size or duration ceiling are kept without previews instead of tying up the worker for hours.
    const s = await loadSettings(pool);
    const tooLarge =
      (s["media.maxProcessSize"] > 0 && Number(f.size) > s["media.maxProcessSize"]) ||
      (p.kind === "video" && s["media.maxProcessDuration"] > 0 && (p.duration ?? 0) > s["media.maxProcessDuration"]);
    if (tooLarge && (p.kind !== "other" || model)) {
      await pool.query("UPDATE files SET status = 'ready', skipped = 'too_large', error = NULL, processed_at = now(), updated_at = now() WHERE id = $1", [fileId]);
      await announce(pool, fileId);
      return;
    }
    const { step, applied } = await colorStep(pool, f, p, s, dir, input);
    const renditions =
      p.kind === "video"
        ? await makeVideoRenditions(input, dir, p, mediaOptions(s), step)
        : p.kind === "image"
          ? await makeImageRenditions(input, dir, p, step)
          : model
            ? await makeModelRenditions(input, dir, f.name)
            : [];
    // Renditions made again go under a new key, and the row moves to it once the bytes are there: a poster or a web
    // version being read meanwhile is never overwritten in place (ADR-0072 amendment). The old object goes later.
    const previous = new Map<string, string>((await pool.query("SELECT kind, key FROM renditions WHERE file_id = $1", [fileId])).rows.map((x) => [x.kind, x.key]));
    const stamp = Date.now().toString(36);
    for (const r of renditions) {
      const ext = r.file.slice(r.file.lastIndexOf("."));
      const old = previous.get(r.kind);
      const key = old ? `media/${fileId}/${r.kind}.${stamp}${ext}` : `media/${fileId}/${r.kind}${ext}`;
      const size = (await stat(r.file)).size;
      await storage.put(key, createReadStream(r.file), size);
      await pool.query(
        `INSERT INTO renditions (file_id, kind, key, mime, size, width, height, extra) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (file_id, kind) DO UPDATE SET key = EXCLUDED.key, mime = EXCLUDED.mime, size = EXCLUDED.size,
           width = EXCLUDED.width, height = EXCLUDED.height, extra = EXCLUDED.extra`,
        [fileId, r.kind, key, r.mime, size, r.width, r.height, JSON.stringify(r.extra ?? {})],
      );
      // The old object stays until every signed link to it has expired: a player may still be reading it.
      if (old && old !== key) await trashLater(pool, storage.name, old);
    }
    await pool.query("UPDATE files SET status = 'ready', skipped = NULL, error = NULL, color = $2, processed_at = now(), updated_at = now() WHERE id = $1", [fileId, applied && JSON.stringify(applied)]);
    // The file's colour space changed while it was processed (ADR-0106): a regenerate asked meanwhile was skipped as
    // "processing", so the previews are made once more with the new space before the file is announced.
    const now = (await pool.query("SELECT color_space FROM files WHERE id = $1", [fileId])).rows[0];
    if (now && now.color_space !== f.color_space && !again) {
      await rm(dir, { recursive: true, force: true });
      return processFile(pool, storages, fileId, true);
    }
    await announce(pool, fileId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The schema for finding a file's project, loaded at most once a minute per worker. */
let schemaCache: { at: number; schema: Promise<LoadedSchema> } | null = null;
const workerSchema = (pool: pg.Pool) => {
  if (!schemaCache || Date.now() - schemaCache.at > 60_000) schemaCache = { at: Date.now(), schema: new MetaService(pool).load() };
  return schemaCache.schema;
};

/**
 * The colour conversion for a file (ADR-0106) and what to record about it. The project is that of a live record
 * holding the file, else the upload's hint; it is looked up only when some project overrides the studio's settings.
 * When this ffmpeg cannot convert, or the conversion fails on the file's first frame, the renditions are made
 * unconverted and the reason is recorded with the plan.
 */
async function colorStep(
  pool: pg.Pool,
  f: { id: unknown; color_space: string | null; project_id: unknown },
  p: Probe,
  s: Awaited<ReturnType<typeof loadSettings>>,
  dir: string,
  input: string,
): Promise<{ step: ColorStep | null; applied: Record<string, unknown> | null }> {
  if (p.kind === "other") return { step: null, applied: null };
  const overrides = isProjectColor(s["media.projectColor"]) && Object.keys(s["media.projectColor"]).length > 0;
  const sourceLinear = isSceneLinear(p);
  let project: number | null = null;
  if (overrides && (sourceLinear || f.color_space)) {
    project = await projectOfFile(pool, await workerSchema(pool), Number(f.id));
    if (project === null && f.project_id !== null && f.project_id !== undefined) project = Number(f.project_id);
  }
  const plan = resolveColor({ override: f.color_space, project, sourceLinear, settings: s });
  if (!plan) return { step: null, applied: null };
  const unsupported = await checkColorSupport(dir);
  const lut = join(dir, "color.csp");
  if (!unsupported) await writeFile(lut, cinespaceLut(plan));
  const failed = unsupported ?? (await tryColorStep(input, { plan, lut }));
  if (failed) {
    console.warn(`file ${f.id}: colours not converted (${describePlan(plan)}): ${failed}`);
    return { step: null, applied: { ...plan, warning: failed } };
  }
  return { step: { plan, lut }, applied: { ...plan } };
}

export async function markFailed(pool: pg.Pool, fileId: number, error: string): Promise<void> {
  await pool.query("UPDATE files SET status = 'failed', error = $2, updated_at = now() WHERE id = $1", [fileId, error.slice(0, 2000)]);
  await announce(pool, fileId);
}

/**
 * Tells open views that a file is no longer being processed (ADR-0061): pictures shown from it change, from a progress
 * mark to its preview, or to nothing when it has none.
 */
async function announce(pool: pg.Pool, fileId: number): Promise<void> {
  await pool.query("SELECT pg_notify('files', $1)", [String(fileId)]);
}
