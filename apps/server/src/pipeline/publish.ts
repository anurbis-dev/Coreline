// Publishing (ADR-0016): the next version for a template and context, and the publish record.
// Files are copied by the caller (CLI, agent) between `planPublish` and `registerPublish`,
// so a publish record is only created for a file that is already in place.

import type pg from "pg";
import { matchTemplate, OSES, type PipelineConfig, type EntityRecord, type Os, type ParsedTemplate, type PathValues, type Pipeline } from "@cuetrack/shared";
import type { Access } from "../auth/permissions.ts";
import { applyBatch } from "../data/write.ts";
import { queryRecords } from "../data/query.ts";
import type { StoredRecord } from "../data/records.ts";
import { PROJECT_TYPE, type LoadedSchema } from "../meta/meta.ts";
import { contextFor, PipelineError, withFreeValues, type PipelineService } from "./pipeline.ts";

const PUBLISH_LOCK = 0x7075626c; // "publ"
/** Keys that differ between versions of the same thing and do not identify it. */
const VERSIONING_KEYS = new Set(["version", "frame"]);

export interface PublishTarget {
  type: string;
  id: number;
  project?: number;
  template: string;
  /** Free keys: name, ext, app, ... and, when registering, version. */
  values?: PathValues;
}

export interface PublishPlan {
  project: number;
  template: string;
  publishType: string | null;
  entityType: string;
  version: number;
  root: string;
  /** Root-relative path with "/" separators. */
  path: string;
  absolute: Partial<Record<Os, string>>;
  values: PathValues;
  /** The effective configuration, so the caller can name every frame of a sequence. */
  config: PipelineConfig;
}

interface Prepared {
  plan: PublishPlan;
  pipeline: Pipeline;
  template: ParsedTemplate;
  context: Map<string, EntityRecord>;
  /** Same path for every version: identifies "the same thing" across versions. */
  family: string;
  familyPrefix: string;
}

function publishTemplate(pipeline: Pipeline, key: string): ParsedTemplate {
  const t = pipeline.templates.get(key);
  if (!t) throw new PipelineError(404, `unknown template "${key}"`);
  if (!t.publishType) throw new PipelineError(400, `template "${key}" is not a publish template (it has no publishType)`);
  if (t.kind !== "file") throw new PipelineError(400, `template "${key}" is a folder template`);
  const v = pipeline.config.keys.version;
  if (!t.required.includes("version") || v?.type !== "int") throw new PipelineError(400, `template "${key}" needs an int {version} token outside optional sections`);
  return t;
}

const commonPrefix = (a: string, b: string) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(0, i);
};

async function prepare(pool: pg.Pool, service: PipelineService, access: Access, input: PublishTarget): Promise<Prepared> {
  const rc = await contextFor(pool, service, access, input.type, input.id, input.project);
  const publish = rc.pipeline.config.publish;
  if (!publish) throw new PipelineError(400, "publishing is not set up: the pipeline configuration has no publish section");
  const template = publishTemplate(rc.pipeline, input.template);
  const values = withFreeValues(rc.values, input.values);
  // Versions 0 and 1 give the path shared by every version, and the fixed text before the version.
  const path0 = rc.pipeline.relative(template.key, { ...values, version: 0 });
  const path1 = rc.pipeline.relative(template.key, { ...values, version: 1 });
  const version = values.version === undefined || values.version === null ? 0 : Number(values.version);
  const path = version ? rc.pipeline.relative(template.key, values) : path0;
  const absolute: Partial<Record<Os, string>> = {};
  for (const os of OSES) if (rc.pipeline.rootPath(template.root, os)) absolute[os] = rc.pipeline.absolute(template.key, { ...values, version }, os);
  return {
    plan: {
      project: rc.projectId,
      template: template.key,
      publishType: template.publishType,
      entityType: publish.entityType,
      version,
      root: template.root,
      path,
      absolute,
      values: { ...values, version },
      config: rc.pipeline.config,
    },
    pipeline: rc.pipeline,
    template,
    context: rc.context,
    family: path0,
    familyPrefix: commonPrefix(path0, path1),
  };
}

/** Highest published version of the same thing (same template and every value except version and frame). */
async function latestVersion(pool: pg.Pool, schema: LoadedSchema, p: Prepared): Promise<number> {
  const ours = p.plan.values;
  let cursor: string | null = null;
  do {
    // Every publish counts, including ones this reader may not see: versions must never repeat.
    const res = await queryRecords(
      pool,
      schema,
      {
        type: p.plan.entityType,
        filter: {
          and: [
            { field: "project", op: "is", value: { type: PROJECT_TYPE, id: p.plan.project } },
            { field: "template", op: "is", value: p.plan.template },
            { field: "path", op: "starts_with", value: p.familyPrefix },
          ],
        },
        sort: [{ field: "version_number", dir: "desc" }],
        limit: 500,
        cursor,
        includeDeleted: true,
      },
    );
    for (const r of res.records) {
      const values = matchTemplate(p.pipeline.config, p.template, String(r.fields.path ?? ""));
      if (!values) continue;
      const same = Object.entries(values).every(([k, v]) => VERSIONING_KEYS.has(k) || String(v) === String(ours[k] ?? (p.pipeline.config.keys[k]?.type === "str" ? (p.pipeline.config.keys[k] as { default?: string }).default : undefined)));
      if (same) return Number(r.fields.version_number) || 0;
    }
    cursor = res.nextCursor;
  } while (cursor);
  return 0;
}

/** Where the next version goes. Nothing is written. Give `values.version` to plan a specific version. */
export async function planPublish(pool: pg.Pool, schema: LoadedSchema, service: PipelineService, access: Access, input: PublishTarget): Promise<PublishPlan> {
  const p = await prepare(pool, service, access, input);
  if (p.plan.version) return p.plan;
  const next = (await latestVersion(pool, schema, p)) + 1;
  return (await prepare(pool, service, access, { ...input, values: { ...input.values, version: next } })).plan;
}

export interface PublishDetails {
  size?: number;
  sha256?: string;
  frameRange?: string;
  description?: string;
}

/**
 * Records a publish whose file is already in place. The version must be given; it must not exist yet.
 * Concurrent publishes of the same thing are serialized so a version is never recorded twice.
 */
export async function registerPublish(
  pool: pg.Pool,
  schema: LoadedSchema,
  service: PipelineService,
  access: Access,
  actorId: number,
  input: PublishTarget & PublishDetails,
): Promise<{ plan: Omit<PublishPlan, "config">; record: StoredRecord }> {
  if (!Number.isSafeInteger(Number(input.values?.version)) || Number(input.values?.version) < 1)
    throw new PipelineError(400, "values.version is required when registering a publish (take it from the plan)");
  const p = await prepare(pool, service, access, input);
  const type = access.schema.types.get(p.plan.entityType);
  if (!type) throw new PipelineError(403, `you cannot see the publish type "${p.plan.entityType}"`);
  const lock = await pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock($1, hashtext($2))", [PUBLISH_LOCK, `${p.plan.project}:${p.plan.template}:${p.family}`]);
    const latest = await latestVersion(pool, schema, p);
    if (p.plan.version <= latest)
      throw new PipelineError(409, `version ${p.plan.version} of this is already published (latest is ${latest})`, { latest, next: latest + 1 });

    const fields: Record<string, unknown> = {
      project: { type: PROJECT_TYPE, id: p.plan.project },
      path: p.plan.path,
      template: p.plan.template,
      version_number: p.plan.version,
    };
    // Optional fields the project switched off are not written (ADR-0031); the required ones are always used.
    const has = (k: string) => type.fields.has(k) && schema.fieldEnabledIn(p.plan.project, p.plan.entityType, k);
    const name = p.plan.values.name ?? (p.pipeline.config.keys.name?.type === "str" ? p.pipeline.config.keys.name.default : undefined);
    if (has("name")) fields.name = String(name ?? p.plan.path.split("/").pop());
    if (has("root")) fields.root = p.plan.root;
    if (has("publish_type") && p.plan.publishType) fields.publish_type = p.plan.publishType;
    if (has("size") && input.size !== undefined) fields.size = input.size;
    if (has("sha256") && input.sha256) fields.sha256 = input.sha256;
    if (has("frame_range") && input.frameRange) fields.frame_range = input.frameRange;
    if (has("description") && input.description) fields.description = input.description;
    // Links: the nearest context record whose type the link accepts.
    for (const link of ["task", "entity"]) {
      const f = type.fields.get(link);
      if (f?.def.type !== "entity" || !has(link)) continue;
      const target = (f.def.targets ?? []).map((t) => p.context.get(t)).find((r) => r);
      if (target) fields[link] = { type: target.type, id: target.id };
    }
    const res = await applyBatch(pool, schema, actorId, [{ op: "create", type: p.plan.entityType, fields }], access);
    const { config: _config, ...plan } = p.plan;
    return { plan, record: res.records[0]! };
  } finally {
    await lock.query("SELECT pg_advisory_unlock($1, hashtext($2))", [PUBLISH_LOCK, `${p.plan.project}:${p.plan.template}:${p.family}`]).catch(() => {});
    lock.release();
  }
}
