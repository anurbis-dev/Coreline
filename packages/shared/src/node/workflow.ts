// Folders, work files, and publishing from an artist's machine (ADR-0016), over the server API.
// The CLI and the agent both use these; they differ only in how they call the server.

import { mkdir, rm } from "node:fs/promises";
import { dirname, extname } from "node:path";
import { Pipeline } from "../paths/config.ts";
import { PathError, type Os, type PathValues, type PipelineConfig } from "../paths/template.ts";
import { copyExclusive, createFolders, currentOs, expandSource, nextVersionOnDisk } from "./files.ts";

/** Calls the server API and returns the parsed JSON body (throws on errors). */
export type ApiCall = (method: "GET" | "POST" | "PUT", path: string, body?: unknown) => Promise<any>;

export interface RecordTarget {
  type: string;
  id: number;
  project?: number;
}

const projectBody = (t: RecordTarget) => (t.project ? { project: t.project } : {});

/** Creates every folder template that fits the record. Returns the folders. */
export async function makeFolders(call: ApiCall, target: RecordTarget, os: Os = currentOs()): Promise<string[]> {
  const r = await call("POST", "/api/paths/resolve", { type: target.type, id: target.id, ...projectBody(target) });
  const folders = (r.templates as Array<{ kind: string; absolute: Partial<Record<Os, string>> | null }>)
    .filter((t) => t.kind === "folder" && t.absolute?.[os])
    .map((t) => t.absolute![os]!);
  return createFolders(folders);
}

async function resolveWork(call: ApiCall, target: RecordTarget & { template: string; values?: PathValues }): Promise<{ pipeline: Pipeline; values: PathValues }> {
  const r = await call("POST", "/api/paths/resolve", { type: target.type, id: target.id, ...projectBody(target), values: target.values ?? {}, templates: [target.template], includeConfig: true });
  return { pipeline: new Pipeline(r.config as PipelineConfig), values: r.values as PathValues };
}

/** The path for the next version of a work file (its folder is created). */
export async function nextWorkFile(
  call: ApiCall,
  target: RecordTarget & { template: string; values?: PathValues },
  os: Os = currentOs(),
): Promise<{ path: string; version: number; template: string }> {
  const { pipeline, values } = await resolveWork(call, target);
  const version = await nextVersionOnDisk(pipeline, target.template, values, os);
  const path = pipeline.absolute(target.template, { ...values, version }, os);
  await mkdir(dirname(path), { recursive: true });
  return { path, version, template: target.template };
}

/**
 * The highest work-file version already on disk, using the same template rules as `nextWorkFile`.
 * `{ exists: false }` when the next version would be 1. Does not create folders.
 */
export async function latestWorkFile(
  call: ApiCall,
  target: RecordTarget & { template: string; values?: PathValues },
  os: Os = currentOs(),
): Promise<{ path: string; version: number; exists: true } | { exists: false }> {
  const { pipeline, values } = await resolveWork(call, target);
  const next = await nextVersionOnDisk(pipeline, target.template, values, os);
  if (next <= 1) return { exists: false };
  const version = next - 1;
  return { path: pipeline.absolute(target.template, { ...values, version }, os), version, exists: true };
}

export interface PublishResult {
  plan: { version: number; path: string; absolute: Partial<Record<Os, string>>; project: number };
  record: { type: string; id: number; fields: Record<string, unknown> };
  files: string[];
}

/**
 * Publishes a file or an image sequence ("render.####.exr"): plans the next version, copies the files into
 * place without overwriting, then records the publish. If recording fails, the copied files are removed.
 */
export async function publishFile(
  call: ApiCall,
  input: RecordTarget & { template: string; source: string; values?: PathValues; description?: string },
  os: Os = currentOs(),
): Promise<PublishResult> {
  const sources = await expandSource(input.source);
  const values: PathValues = { ...(input.values ?? {}) };
  // The extension comes from the file unless given.
  if (values.ext === undefined) values.ext = extname(input.source).slice(1).toLowerCase() || undefined;
  const target = { type: input.type, id: input.id, ...projectBody(input), template: input.template };
  const plan = await call("POST", "/api/publishes/plan", { ...target, values });
  const pipeline = new Pipeline(plan.config as PipelineConfig);
  const t = pipeline.template(input.template);
  const isSequence = sources[0]!.frame !== null;
  if (isSequence && !t.tokens.some((k) => pipeline.config.keys[k]?.type === "frame")) throw new PathError(`template "${input.template}" has no frame key for an image sequence`);
  const copy = await copyExclusive(sources, (frame) => pipeline.absolute(input.template, { ...plan.values, ...(frame === null ? {} : { frame }) }, os));
  try {
    const registered = await call("POST", "/api/publishes", {
      ...target,
      values: { ...values, version: plan.version },
      size: copy.size,
      ...(copy.sha256 ? { sha256: copy.sha256 } : {}),
      ...(copy.frameRange ? { frameRange: copy.frameRange } : {}),
      ...(input.description ? { description: input.description } : {}),
    });
    return { plan, record: registered.record, files: copy.files };
  } catch (e) {
    await Promise.all(copy.files.map((f) => rm(f, { force: true })));
    throw e;
  }
}
