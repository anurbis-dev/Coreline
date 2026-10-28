// File operations for paths and publishing on an artist's machine (ADR-0016). Node only: used by the CLI and the agent.

import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { matchTemplate, PathError, type Os, type PathValues } from "../paths/template.ts";
import type { Pipeline } from "../paths/config.ts";

/** A publish target already exists: publishes never overwrite. */
export class TargetExistsError extends PathError {}

export function currentOs(): Os {
  return process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
}

export interface SourceFile {
  path: string;
  /** Frame number for image sequences; null for a single file. */
  frame: number | null;
}

/** "shot.####.exr" or "shot.%04d.exr" names a sequence: every existing frame of it, in order. */
export async function expandSource(source: string): Promise<SourceFile[]> {
  const name = basename(source);
  const m = /(#+)|%0(\d)d/.exec(name);
  if (!m) {
    const s = await stat(source).catch(() => null);
    if (!s?.isFile()) throw new PathError(`no file at ${source}`);
    return [{ path: source, frame: null }];
  }
  const pad = m[1] ? m[1].length : Number(m[2]);
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${esc(name.slice(0, m.index))}(\\d{${pad},})${esc(name.slice(m.index + m[0].length))}$`);
  const dir = dirname(source);
  const frames = (await readdir(dir))
    .map((f) => ({ f, m: re.exec(f) }))
    .filter((x) => x.m)
    .map((x) => ({ path: join(dir, x.f), frame: Number(x.m![1]) }))
    .sort((a, b) => a.frame - b.frame);
  if (!frames.length) throw new PathError(`no frames match ${source}`);
  return frames;
}

/** "1001-1100", or "1001-1050,1052-1100" when frames are missing. */
export function frameRange(frames: number[]): string {
  const parts: string[] = [];
  let start = frames[0]!;
  let prev = start;
  for (const f of [...frames.slice(1), NaN]) {
    if (f === prev + 1) {
      prev = f;
      continue;
    }
    parts.push(start === prev ? String(start) : `${start}-${prev}`);
    start = prev = f;
  }
  return parts.join(",");
}

async function sha256Of(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

export interface CopyResult {
  files: string[];
  size: number;
  /** For a single file; sequences have none. */
  sha256: string | null;
  frameRange: string | null;
}

/**
 * Copies sources to their destinations, never overwriting: an existing target fails the whole copy,
 * and files copied so far are removed again, so a failed publish leaves nothing behind.
 */
export async function copyExclusive(sources: SourceFile[], destination: (frame: number | null) => string): Promise<CopyResult> {
  const done: string[] = [];
  let size = 0;
  try {
    for (const s of sources) {
      const to = destination(s.frame);
      await mkdir(dirname(to), { recursive: true });
      try {
        await copyFile(s.path, to, constants.COPYFILE_EXCL);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new TargetExistsError(`${to} already exists; publishes never overwrite`);
        throw e;
      }
      done.push(to);
      size += (await stat(to)).size;
    }
  } catch (e) {
    await Promise.all(done.map((f) => rm(f, { force: true })));
    throw e;
  }
  const frames = sources.map((s) => s.frame).filter((f): f is number => f !== null);
  return { files: done, size, sha256: sources.length === 1 && frames.length === 0 ? await sha256Of(done[0]!) : null, frameRange: frames.length ? frameRange(frames) : null };
}

/** Creates directories (already existing ones are fine). */
export async function createFolders(paths: string[]): Promise<string[]> {
  for (const p of paths) await mkdir(p, { recursive: true });
  return paths;
}

/**
 * The next version of a file template on disk (for work files, which are not published):
 * 1 + the highest version among existing files that match the template with the same values.
 */
export async function nextVersionOnDisk(pipeline: Pipeline, templateKey: string, values: PathValues, os: Os, maxDepth = 4): Promise<number> {
  const t = pipeline.template(templateKey);
  const root = pipeline.rootPath(t.root, os);
  if (!root) throw new PathError(`root "${t.root}" has no ${os} path`);
  const a = pipeline.relative(templateKey, { ...values, version: 0 });
  const b = pipeline.relative(templateKey, { ...values, version: 1 });
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  // Search from the deepest folder that every version shares.
  const shared = a.slice(0, i);
  const baseRel = shared.includes("/") ? shared.slice(0, shared.lastIndexOf("/")) : "";
  const sep = os === "windows" ? "\\" : "/";
  const base = baseRel ? `${root.replace(/[\\/]+$/, "")}${sep}${baseRel.split("/").join(sep)}` : root;
  let best = 0;
  const walk = async (dir: string, rel: string, depth: number) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < maxDepth) await walk(join(dir, e.name), r, depth + 1);
        continue;
      }
      const found = matchTemplate(pipeline.config, t, r);
      if (!found || typeof found.version !== "number") continue;
      const same = Object.entries(found).every(([k, v]) => k === "version" || k === "frame" || String(v) === String(values[k] ?? defaultOf(pipeline, k)));
      if (same) best = Math.max(best, found.version);
    }
  };
  await walk(base, baseRel, 0);
  return best + 1;
}

function defaultOf(pipeline: Pipeline, key: string): string | undefined {
  const k = pipeline.config.keys[key];
  return k?.type === "str" ? k.default : undefined;
}
