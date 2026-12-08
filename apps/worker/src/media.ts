// Media processing with ffprobe and ffmpeg (ADR-0013): stream-friendly video, poster, scrub sprite, image versions.

import { spawn } from "node:child_process";
import { setPriority } from "node:os";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import type { StorageRegistry } from "../../server/src/files/storage.ts";
import { loadSettings } from "../../server/src/settings.ts";

export const SCRUB = { maxFrames: 60, columns: 10, tileWidth: 240 } as const;
export const VIDEO_MAX_WIDTH = 1920;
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
}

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
  return { kind: isImage ? "image" : "video", width, height, duration: isImage ? null : duration, fps: isImage ? null : fps, hasAudio };
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** Size after fitting inside `max` (by width for video, by the longer side for images), never upscaling. */
export function fit(width: number, height: number, max: number, byLongerSide = false): { width: number; height: number } {
  const scale = Math.min(1, max / (byLongerSide ? Math.max(width, height) : width));
  return { width: even(width * scale), height: even(height * scale) };
}

export async function makeVideoRenditions(input: string, dir: string, p: Probe): Promise<Rendition[]> {
  const w = p.width ?? 1920;
  const h = p.height ?? 1080;
  const web = fit(w, h, VIDEO_MAX_WIDTH);
  const out: Rendition[] = [];

  await runTool("ffmpeg", [
    "-v", "error", "-y", "-i", input,
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=${web.width}:${web.height}:flags=lanczos,format=yuv420p`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-profile:v", "high",
    "-c:a", "aac", "-b:a", "160k",
    "-movflags", "+faststart",
    join(dir, "web.mp4"),
  ]);
  out.push({ kind: "web", file: join(dir, "web.mp4"), mime: "video/mp4", width: web.width, height: web.height });

  const duration = p.duration ?? 0;
  const posterAt = duration > 0 ? duration * 0.1 : 0;
  const poster = fit(w, h, 1280);
  await runTool("ffmpeg", ["-v", "error", "-y", "-ss", posterAt.toFixed(3), "-i", input, "-frames:v", "1", "-vf", `scale=${poster.width}:${poster.height}`, "-q:v", "3", join(dir, "poster.jpg")]);
  out.push({ kind: "poster", file: join(dir, "poster.jpg"), mime: "image/jpeg", width: poster.width, height: poster.height });

  // Scrub sprite: frames evenly spread over the clip, tiled in a grid; the client picks frame floor(x / width * frames).
  const totalFrames = p.fps && duration ? Math.floor(duration * p.fps) : SCRUB.maxFrames;
  const frames = Math.max(1, Math.min(SCRUB.maxFrames, totalFrames));
  const columns = Math.min(SCRUB.columns, frames);
  const rows = Math.ceil(frames / columns);
  const tile = fit(w, h, SCRUB.tileWidth);
  const rate = duration > 0 ? frames / duration : 1;
  await runTool("ffmpeg", [
    "-v", "error", "-y", "-i", input,
    "-vf", `fps=${rate.toFixed(6)},scale=${tile.width}:${tile.height},tile=${columns}x${rows}`,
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
  return out;
}

export async function makeImageRenditions(input: string, dir: string, p: Probe): Promise<Rendition[]> {
  const w = p.width ?? IMAGE_WEB_MAX;
  const h = p.height ?? IMAGE_WEB_MAX;
  const out: Rendition[] = [];
  for (const [kind, max] of [["web", IMAGE_WEB_MAX], ["thumb", IMAGE_THUMB_MAX]] as const) {
    const size = fit(w, h, max, true);
    const file = join(dir, `${kind}.webp`);
    await runTool("ffmpeg", ["-v", "error", "-y", "-i", input, "-frames:v", "1", "-vf", `scale=${size.width}:${size.height}:flags=lanczos`, "-quality", "85", file]);
    out.push({ kind, file, mime: "image/webp", width: size.width, height: size.height });
  }
  return out;
}

/**
 * Processes one file: probe, make renditions, store them, record them, mark the file ready.
 * Safe to run again for the same file (a retry replaces earlier renditions).
 */
export async function processFile(pool: pg.Pool, storages: StorageRegistry, fileId: number): Promise<void> {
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
    const p = await probe(input);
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
    if (tooLarge && p.kind !== "other") {
      await pool.query("UPDATE files SET status = 'ready', skipped = 'too_large', error = NULL, processed_at = now(), updated_at = now() WHERE id = $1", [fileId]);
      await announce(pool, fileId);
      return;
    }
    const renditions = p.kind === "video" ? await makeVideoRenditions(input, dir, p) : p.kind === "image" ? await makeImageRenditions(input, dir, p) : [];
    for (const r of renditions) {
      const key = `media/${fileId}/${r.kind}${r.file.slice(r.file.lastIndexOf("."))}`;
      const size = (await stat(r.file)).size;
      await storage.put(key, createReadStream(r.file), size);
      await pool.query(
        `INSERT INTO renditions (file_id, kind, key, mime, size, width, height, extra) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (file_id, kind) DO UPDATE SET key = EXCLUDED.key, mime = EXCLUDED.mime, size = EXCLUDED.size,
           width = EXCLUDED.width, height = EXCLUDED.height, extra = EXCLUDED.extra`,
        [fileId, r.kind, key, r.mime, size, r.width, r.height, JSON.stringify(r.extra ?? {})],
      );
    }
    await pool.query("UPDATE files SET status = 'ready', skipped = NULL, error = NULL, processed_at = now(), updated_at = now() WHERE id = $1", [fileId]);
    await announce(pool, fileId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
