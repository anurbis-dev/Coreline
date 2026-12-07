// Pipeline configuration storage and path services (ADR-0016).

import type pg from "pg";
import {
  collectContext,
  contextValues,
  EMPTY_CONFIG,
  mergeConfig,
  OSES,
  PathError,
  Pipeline,
  configProblems,
  type ConfigProblem,
  type EntityRecord,
  type EntityRef,
  type Os,
  type PathValues,
  type PipelineConfig,
  type PipelineOverride,
} from "@coreline/shared";
import { appendEvents, inTransaction, notifyEvents } from "../journal.ts";
import { queryRecords } from "../data/query.ts";
import type { StoredRecord } from "../data/records.ts";
import type { Access } from "../auth/permissions.ts";
import { PROJECT_TYPE, bumpMetaVersion, type LoadedSchema } from "../meta/meta.ts";

export class PipelineError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * An invalid configuration's details: `problems` in English (API and CLI, unchanged) and `issues` with stable codes and
 * parameters, which the web translates (ADR-0051).
 */
export function problemDetails(problems: ConfigProblem[]): { problems: string[]; issues: Array<Pick<ConfigProblem, "code" | "params">> } {
  return { problems: problems.map((p) => p.message), issues: problems.map(({ code, params }) => ({ code, params })) };
}

export interface StoredDoc<T> {
  /** Version id; null when nothing was saved yet. */
  version: number | null;
  doc: T;
}

const SCOPE_LOCK = 0x70697065; // "pipe"

export class PipelineService {
  private readonly pool: pg.Pool;
  private readonly compiled = new Map<string, Pipeline>();

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async studio(db: pg.Pool | pg.ClientBase = this.pool): Promise<StoredDoc<PipelineConfig>> {
    const r = await db.query("SELECT id, doc FROM pipeline_configs WHERE project_id IS NULL ORDER BY id DESC LIMIT 1");
    return r.rows[0] ? { version: Number(r.rows[0].id), doc: r.rows[0].doc } : { version: null, doc: EMPTY_CONFIG };
  }

  /** A given studio version, or the latest when `version` is null or undefined. */
  async studioAt(version: number | null | undefined, db: pg.Pool | pg.ClientBase = this.pool): Promise<StoredDoc<PipelineConfig>> {
    if (version === null || version === undefined) return this.studio(db);
    const r = await db.query("SELECT id, doc FROM pipeline_configs WHERE project_id IS NULL AND id = $1", [version]);
    if (!r.rows[0]) throw new PipelineError(400, `studio configuration version ${version} does not exist`);
    return { version: Number(r.rows[0].id), doc: r.rows[0].doc };
  }

  async override(projectId: number, db: pg.Pool | pg.ClientBase = this.pool): Promise<StoredDoc<PipelineOverride>> {
    const r = await db.query("SELECT id, doc FROM pipeline_configs WHERE project_id = $1 ORDER BY id DESC LIMIT 1", [projectId]);
    return r.rows[0] ? { version: Number(r.rows[0].id), doc: r.rows[0].doc } : { version: null, doc: {} };
  }

  /** The compiled configuration a project uses, cached by the versions it is built from. */
  async effective(projectId: number): Promise<{ pipeline: Pipeline; studioVersion: number | null; overrideVersion: number | null; pinned: boolean }> {
    const o = await this.override(projectId);
    const s = await this.studioAt(o.doc.base);
    const cacheKey = `${s.version}:${o.version}`;
    let pipeline = this.compiled.get(cacheKey);
    if (!pipeline) {
      try {
        pipeline = new Pipeline(mergeConfig(s.doc, o.doc));
      } catch (e) {
        throw new PipelineError(409, `the pipeline configuration of project ${projectId} is invalid: ${(e as Error).message}`);
      }
      if (this.compiled.size > 200) this.compiled.clear();
      this.compiled.set(cacheKey, pipeline);
    }
    return { pipeline, studioVersion: s.version, overrideVersion: o.version, pinned: typeof o.doc.base === "number" };
  }

  /** History of a scope, newest first (without documents), with the name of whoever saved each version. */
  async history(projectId: number | null, limit = 50): Promise<Array<{ version: number; createdBy: number | null; createdByName: string | null; createdAt: string }>> {
    const r = await this.pool.query(
      `SELECT c.id, c.created_by, u.name AS created_by_name, c.created_at FROM pipeline_configs c LEFT JOIN users u ON u.id = c.created_by
       WHERE coalesce(c.project_id, 0) = $1 ORDER BY c.id DESC LIMIT $2`,
      [projectId ?? 0, limit],
    );
    return r.rows.map((x) => ({
      version: Number(x.id),
      createdBy: x.created_by === null ? null : Number(x.created_by),
      createdByName: x.created_by_name ?? null,
      createdAt: new Date(x.created_at).toISOString(),
    }));
  }

  /**
   * Saves the studio configuration. It must be valid against the schema, and so must every project's
   * configuration built on top of it (projects pinned to an earlier version are not affected).
   */
  async saveStudio(actorId: number | null, config: PipelineConfig, schema: LoadedSchema, expectedVersion?: number | null): Promise<StoredDoc<PipelineConfig>> {
    const problems = configProblems(config, schema.schema);
    if (problems.length) throw new PipelineError(400, "invalid pipeline configuration", problemDetails(problems));
    return inTransaction(this.pool, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1, 0)", [SCOPE_LOCK]);
      const current = await this.studio(c);
      if (expectedVersion !== undefined && expectedVersion !== current.version)
        throw new PipelineError(409, `the studio configuration changed (now version ${current.version})`, { version: current.version });
      const overrides = await c.query("SELECT DISTINCT ON (project_id) project_id, doc FROM pipeline_configs WHERE project_id IS NOT NULL ORDER BY project_id, id DESC");
      for (const o of overrides.rows) {
        if (typeof o.doc.base === "number") continue;
        const p = configProblems(mergeConfig(config, o.doc), schema.schema);
        if (p.length) throw new PipelineError(400, `project ${o.project_id} would get an invalid configuration`, { project: Number(o.project_id), ...problemDetails(p) });
      }
      return this.insert(c, actorId, null, config, current.version);
    });
  }

  async saveOverride(
    actorId: number | null,
    projectId: number,
    override: PipelineOverride,
    schema: LoadedSchema,
    expectedVersion?: number | null,
  ): Promise<StoredDoc<PipelineOverride>> {
    for (const section of Object.keys(override)) {
      if (!["roots", "keys", "templates", "publish", "software", "base"].includes(section)) throw new PipelineError(400, `unknown section "${section}"; use roots, keys, templates, publish, software, base`);
    }
    return inTransaction(this.pool, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1, 0)", [SCOPE_LOCK]);
      const current = await this.override(projectId, c);
      if (expectedVersion !== undefined && expectedVersion !== current.version)
        throw new PipelineError(409, `the configuration of project ${projectId} changed (now version ${current.version})`, { version: current.version });
      const problems = configProblems(mergeConfig((await this.studioAt(override.base, c)).doc, override), schema.schema);
      if (problems.length) throw new PipelineError(400, "invalid pipeline configuration", problemDetails(problems));
      return this.insert(c, actorId, projectId, override, current.version);
    });
  }

  private async insert<T>(c: pg.ClientBase, actorId: number | null, projectId: number | null, doc: T, previous: number | null): Promise<StoredDoc<T>> {
    const r = await c.query("INSERT INTO pipeline_configs (project_id, doc, created_by) VALUES ($1, $2, $3) RETURNING id", [projectId, JSON.stringify(doc), actorId]);
    const version = Number(r.rows[0].id);
    // The publish type decides which fields are always used (ADR-0031): servers reload their schema.
    await bumpMetaVersion(c);
    const { last } = await appendEvents(c, actorId, [{ entityType: "_pipeline", entityId: projectId ?? 0, op: "update", projectId, changes: { version: [previous, version] } }]);
    await notifyEvents(c, last);
    return { version, doc };
  }
}

// --- Paths for records ---------------------------------------------------------------------------

const toEntity = (r: StoredRecord): EntityRecord => ({ type: r.type, id: r.id, fields: r.fields });

/** Loads records the reader may see, one query per type. */
export function permittedLoader(pool: pg.Pool, access: Access) {
  return async (refs: EntityRef[]): Promise<EntityRecord[]> => {
    const byType = new Map<string, number[]>();
    for (const r of refs) if (access.schema.types.has(r.type)) byType.set(r.type, [...(byType.get(r.type) ?? []), r.id]);
    const out: EntityRecord[] = [];
    for (const [type, ids] of byType) {
      const res = await queryRecords(pool, access.schema, { type, filter: { field: "id", op: "in", value: ids }, limit: ids.length }, access);
      out.push(...res.records.map(toEntity));
    }
    return out;
  };
}

/** A record the reader may see, or a 404. */
export async function visibleRecord(pool: pg.Pool, access: Access, type: string, id: number): Promise<StoredRecord> {
  if (!access.schema.types.has(type)) throw new PipelineError(404, `${type} ${id} does not exist`);
  const r = await queryRecords(pool, access.schema, { type, filter: { field: "id", op: "is", value: id }, limit: 1 }, access);
  if (!r.records[0]) throw new PipelineError(404, `${type} ${id} does not exist`);
  return r.records[0];
}

/** The project a record belongs to: its own project, the record itself for projects, or the one given. */
export function projectOf(record: StoredRecord, given: number | undefined): number {
  if (record.type === PROJECT_TYPE) return record.id;
  if (record.projectId !== null) return record.projectId;
  if (given === undefined) throw new PipelineError(400, `${record.type} records belong to no project; pass "project"`);
  return given;
}

export interface ResolvedTemplate {
  key: string;
  kind: "folder" | "file";
  root: string;
  publishType: string | null;
  /** Root-relative path; null when values are missing. */
  path: string | null;
  /** Full paths by operating system (only systems the root has a path for). */
  absolute: Partial<Record<Os, string>> | null;
  /** Tokens without a value: entity tokens mean the template does not fit this record. */
  missing: string[];
  error: string | null;
}

export interface Resolution {
  project: number;
  versions: { studio: number | null; project: number | null };
  context: Record<string, { id: number }>;
  values: PathValues;
  templates: ResolvedTemplate[];
  /** The effective configuration, when asked for (clients that build paths themselves, such as the agent). */
  config?: PipelineConfig;
}

export interface RecordContext {
  record: StoredRecord;
  projectId: number;
  pipeline: Pipeline;
  versions: { studio: number | null; project: number | null };
  context: Map<string, EntityRecord>;
  /** Entity token values from the context. */
  values: PathValues;
}

/** A record's project, effective configuration, context records, and entity token values, as the reader sees them. */
export async function contextFor(pool: pg.Pool, service: PipelineService, access: Access, type: string, id: number, project?: number): Promise<RecordContext> {
  const record = await visibleRecord(pool, access, type, id);
  const projectId = projectOf(record, project);
  const { pipeline, studioVersion, overrideVersion } = await service.effective(projectId);
  const load = permittedLoader(pool, access);
  // A record outside any project still gets the project it is used in, for {project.code}.
  const extra = record.projectId === null && record.type !== PROJECT_TYPE ? await load([{ type: PROJECT_TYPE, id: projectId }]) : [];
  const context = await collectContext(access.schema.schema, toEntity(record), load);
  for (const p of extra) if (!context.has(p.type)) context.set(p.type, p);
  const entityTokens = new Set([...pipeline.templates.values()].flatMap((t) => t.entityTokens));
  return { record, projectId, pipeline, versions: { studio: studioVersion, project: overrideVersion }, context, values: contextValues(context, entityTokens) };
}

/** Adds caller-given free values; values that come from records cannot be given. */
export function withFreeValues(base: PathValues, given: PathValues | undefined): PathValues {
  const values: PathValues = { ...base };
  for (const [k, v] of Object.entries(given ?? {})) {
    if (k.includes(".")) throw new PipelineError(400, `"${k}" comes from the records; only free keys may be given`);
    values[k] = v;
  }
  return values;
}

/** Builds every template for a record's context, plus any free values given (version, name, ...). */
export async function resolvePaths(
  pool: pg.Pool,
  service: PipelineService,
  access: Access,
  input: { type: string; id: number; project?: number; values?: PathValues; templates?: string[]; includeConfig?: boolean },
): Promise<Resolution> {
  const rc = await contextFor(pool, service, access, input.type, input.id, input.project);
  const { pipeline, context } = rc;
  const values = withFreeValues(rc.values, input.values);
  const keys = input.templates ?? [...pipeline.templates.keys()];
  const templates = keys.map((key): ResolvedTemplate => {
    const t = pipeline.templates.get(key);
    if (!t) throw new PipelineError(404, `unknown template "${key}"`);
    const base = { key, kind: t.kind, root: t.root, publishType: t.publishType };
    try {
      const path = pipeline.relative(key, values);
      const absolute: Partial<Record<Os, string>> = {};
      for (const os of OSES) if (pipeline.rootPath(t.root, os)) absolute[os] = pipeline.absolute(key, values, os);
      return { ...base, path, absolute, missing: [], error: null };
    } catch (e) {
      const err = e as PathError;
      return { ...base, path: null, absolute: null, missing: [...(err.missing ?? [])], error: err.message };
    }
  });
  return {
    project: rc.projectId,
    versions: rc.versions,
    context: Object.fromEntries([...context].map(([type, r]) => [type, { id: r.id }])),
    values,
    templates,
    ...(input.includeConfig ? { config: pipeline.config } : {}),
  };
}

export interface PathMatch {
  template: string;
  root: string;
  relative: string;
  values: Record<string, string | number>;
  /** Records named by the path's values: one id, null when none is found, or "ambiguous". */
  records: Record<string, { id: number } | null | "ambiguous">;
  /** Records of the requested type (`find`) linked to the records above. */
  found: Array<{ type: string; id: number }>;
}

/**
 * Reads a path into templates and values, then finds the records it names within the project.
 * With `find` (for example "task"), also returns records of that type whose links point at them.
 */
export async function parsePath(
  pool: pg.Pool,
  service: PipelineService,
  access: Access,
  input: { path: string; project: number; find?: string },
): Promise<{ matches: PathMatch[] }> {
  await visibleRecord(pool, access, PROJECT_TYPE, input.project);
  const { pipeline } = await service.effective(input.project);
  const out: PathMatch[] = [];
  for (const m of pipeline.match(input.path).slice(0, 5)) {
    const byType = new Map<string, Record<string, string | number>>();
    for (const [token, v] of Object.entries(m.values)) {
      if (!token.includes(".")) continue;
      const [type, field] = token.split(".") as [string, string];
      byType.set(type, { ...(byType.get(type) ?? {}), [field]: v });
    }
    const records: PathMatch["records"] = {};
    for (const [type, fields] of byType) {
      if (type === PROJECT_TYPE) {
        // The project is given; its values only have to agree with it.
        const p = await queryRecords(pool, access.schema, { type, filter: and({ ...fields, id: input.project }), limit: 1 }, access);
        records[type] = p.records[0] ? { id: p.records[0].id } : null;
        continue;
      }
      const meta = access.schema.types.get(type);
      if (!meta) {
        records[type] = null;
        continue;
      }
      // Values read from a path are text; number fields compare as numbers.
      for (const [field, v] of Object.entries(fields)) if (meta.fields.get(field)?.def.type === "number") fields[field] = Number(v);
      const filter = and(fields, meta.projectScoped ? input.project : null);
      const r = await queryRecords(pool, access.schema, { type, filter, limit: 2 }, access);
      records[type] = r.records.length === 1 ? { id: r.records[0]!.id } : r.records.length ? "ambiguous" : null;
    }
    out.push({ ...m, records, found: input.find ? await findLinked(pool, access, input.find, input.project, records) : [] });
  }
  return { matches: out };
}

function and(fields: Record<string, string | number>, project: number | null = null) {
  const parts: unknown[] = Object.entries(fields).map(([field, value]) => ({ field, op: "is", value }));
  if (project !== null) parts.push({ field: "project", op: "is", value: { type: PROJECT_TYPE, id: project } });
  return { and: parts };
}

/** Records of `type` whose single links point at every found record they can point at. */
async function findLinked(pool: pg.Pool, access: Access, type: string, project: number, records: PathMatch["records"]): Promise<Array<{ type: string; id: number }>> {
  const meta = access.schema.types.get(type);
  if (!meta) return [];
  const parts: unknown[] = [];
  for (const f of meta.fields.values()) {
    if (f.def.type !== "entity" || f.def.key === "project") continue;
    for (const target of f.def.targets ?? []) {
      const r = records[target];
      if (r && r !== "ambiguous") {
        parts.push({ field: f.def.key, op: "is", value: { type: target, id: r.id } });
        break;
      }
    }
  }
  if (!parts.length) return [];
  if (meta.projectScoped) parts.push({ field: "project", op: "is", value: { type: PROJECT_TYPE, id: project } });
  const r = await queryRecords(pool, access.schema, { type, filter: { and: parts }, limit: 20 }, access);
  return r.records.map((x) => ({ type, id: x.id }));
}

