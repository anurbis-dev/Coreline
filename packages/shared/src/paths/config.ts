// Pipeline configuration (ADR-0016): roots, keys, templates; validation, studio/project merge, absolute paths.

import type { Schema } from "../schema.ts";
import {
  compileTemplate,
  formatTemplate,
  isEntityToken,
  literalWeight,
  matchTemplate,
  PathError,
  type KeyDef,
  type Os,
  type ParsedTemplate,
  type PathValues,
  type PipelineConfig,
  type PublishDef,
  type SoftwareDef,
  type RootDef,
} from "./template.ts";
import { pluginIssues } from "./software.ts";
import { problem, type ConfigProblem, type ConfigProblemCode } from "./problems.ts";

export const CONFIG_FORMAT = "cuetrack-pipeline";
export const OSES: readonly Os[] = ["windows", "mac", "linux"];
const NAME = /^[a-z][a-z0-9_]{0,59}$/;
/** Entity fields that hold a single plain value and so can appear in a path. */
export const PATH_FIELD_TYPES: ReadonlySet<string> = new Set(["text", "number", "enum", "status", "date"]);

/** A project's changes to the studio configuration: entries replace, `null` removes. */
export interface PipelineOverride {
  roots?: Record<string, RootDef | null>;
  keys?: Record<string, KeyDef | null>;
  templates?: Record<string, PipelineConfig["templates"][string] | null>;
  publish?: PublishDef | null;
  software?: Record<string, SoftwareDef | null>;
  /**
   * Studio configuration version this project builds on. Unset: always the latest. Pinning keeps a project in
   * production on the paths it started with while the studio configuration moves on.
   */
  base?: number | null;
}

/**
 * Fields the publish entity type must have (key and allowed field types), and fields it may have.
 * Link fields `task` and `entity` are filled from the context when their targets fit.
 */
export const PUBLISH_FIELDS: Readonly<Record<string, { types: readonly string[]; required: boolean }>> = {
  path: { types: ["text"], required: true },
  template: { types: ["text"], required: true },
  version_number: { types: ["number"], required: true },
  name: { types: ["text"], required: false },
  root: { types: ["text"], required: false },
  publish_type: { types: ["text", "enum"], required: false },
  size: { types: ["number"], required: false },
  sha256: { types: ["text"], required: false },
  frame_range: { types: ["text"], required: false },
  description: { types: ["text", "longtext"], required: false },
  task: { types: ["entity"], required: false },
  entity: { types: ["entity"], required: false },
};

export const EMPTY_CONFIG: PipelineConfig = { roots: {}, keys: {}, templates: {} };

/** The configuration a project uses: the studio one with the project's changes on top. */
export function mergeConfig(base: PipelineConfig, override: PipelineOverride | null | undefined): PipelineConfig {
  const merge = <T>(a: Record<string, T>, b: Record<string, T | null> | undefined): Record<string, T> => {
    const out = { ...a };
    for (const [k, v] of Object.entries(b ?? {})) {
      if (v === null) delete out[k];
      else out[k] = v;
    }
    return out;
  };
  const out: PipelineConfig = { roots: merge(base.roots, override?.roots), keys: merge(base.keys, override?.keys), templates: merge(base.templates, override?.templates) };
  const publish = override && "publish" in override ? override.publish : base.publish;
  if (publish) out.publish = publish;
  const software = merge(base.software ?? {}, override?.software);
  if (Object.keys(software).length) out.software = software;
  return out;
}

function isAbsoluteFor(os: Os, p: string): boolean {
  return os === "windows" ? /^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/.test(p) : p.startsWith("/");
}

/**
 * Checks a configuration; returns a list of problems (empty when valid), in English.
 * With a schema, entity tokens must name an existing type and a plain field of it.
 */
export function validateConfig(config: PipelineConfig, schema?: Schema): string[] {
  return configProblems(config, schema).map((p) => p.message);
}

/** The same checks as `validateConfig`, each problem with a stable code and parameters for translation. */
export function configProblems(config: PipelineConfig, schema?: Schema): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  const add = (code: ConfigProblemCode, params: Record<string, string>, message: string) => problems.push(problem(code, params, message));
  if (!config || typeof config !== "object") return [problem("notObject", {}, "configuration must be an object")];
  for (const k of Object.keys(config)) if (!["roots", "keys", "templates", "publish", "software"].includes(k)) add("unknownSection", { section: k }, `unknown section "${k}"`);
  for (const section of ["roots", "keys", "templates"] as const) {
    if (!config[section] || typeof config[section] !== "object" || Array.isArray(config[section])) add("sectionNotObject", { section }, `${section} must be an object`);
  }
  if (problems.length) return problems;

  for (const [name, root] of Object.entries(config.roots)) {
    if (!NAME.test(name)) add("rootBadName", { root: name }, `root name "${name}" must be lower case letters, digits, "_"`);
    const set = OSES.filter((os) => root?.[os]);
    if (!set.length) add("rootNoPath", { root: name, systems: OSES.join(", ") }, `root "${name}" needs a path for at least one of ${OSES.join(", ")}`);
    for (const os of set) if (!isAbsoluteFor(os, root[os]!)) add("rootPathNotAbsolute", { root: name, os, path: root[os]! }, `root "${name}" ${os} path must be absolute: "${root[os]}"`);
    for (const k of Object.keys(root ?? {})) if (!OSES.includes(k as Os)) add("rootUnknownSystem", { root: name, system: k }, `root "${name}" has unknown system "${k}"`);
  }

  for (const [name, key] of Object.entries(config.keys)) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) add("keyBadName", { key: name }, `key name "${name}" must be lower case letters, digits, "_"`);
    if (!key || !["int", "str", "frame"].includes(key.type)) {
      add("keyBadType", { key: name }, `key "${name}" type must be int, str, or frame`);
      continue;
    }
    if ("pad" in key && key.pad !== undefined && !(Number.isInteger(key.pad) && key.pad >= 1 && key.pad <= 10)) add("keyBadPad", { key: name }, `key "${name}" pad must be 1..10`);
    if (key.type === "str") {
      if (key.pattern !== undefined) {
        try {
          new RegExp(key.pattern);
        } catch {
          add("keyBadPattern", { key: name }, `key "${name}" pattern is not a valid regular expression`);
        }
      }
      if (key.choices !== undefined && (!Array.isArray(key.choices) || key.choices.length === 0)) add("keyBadChoices", { key: name }, `key "${name}" choices must be a non-empty list`);
    }
  }

  for (const [name, def] of Object.entries(config.templates)) {
    if (!NAME.test(name)) {
      add("templateBadName", { template: name }, `template name "${name}" must be lower case letters, digits, "_"`);
      continue;
    }
    if (!def || typeof def.path !== "string" || !def.path) {
      add("templateNoPath", { template: name }, `template "${name}" needs a path`);
      continue;
    }
    if (!config.roots[def.root]) add("templateUnknownRoot", { template: name, root: String(def.root) }, `template "${name}" uses unknown root "${def.root}"`);
    if (def.kind !== undefined && def.kind !== "file" && def.kind !== "folder") add("templateBadKind", { template: name }, `template "${name}" kind must be file or folder`);
    let t: ParsedTemplate;
    try {
      t = compileTemplate(config, name);
    } catch (e) {
      add("templateInvalid", { template: name, error: (e as Error).message }, `template "${name}": ${(e as Error).message}`);
      continue;
    }
    if (t.path.startsWith("/") || t.path.includes("\\") || t.path.split("/").some((s) => s === ".." || s === ".") || t.path.includes("//") || t.path.endsWith("/"))
      add("templateBadPath", { template: name }, `template "${name}" path must be relative, use "/" between folders, and have no "..", ".", or empty folders`);
    for (const token of t.tokens) {
      if (!isEntityToken(token)) {
        if (!config.keys[token]) add("templateUndefinedKey", { template: name, token }, `template "${name}" uses undefined key "{${token}}"`);
        continue;
      }
      if (!schema) continue;
      const [type, field] = token.split(".") as [string, string];
      const et = schema[type];
      const f = et?.fields.find((x) => x.key === field);
      if (!et) add("templateUnknownType", { template: name, type }, `template "${name}" uses unknown entity type "${type}"`);
      else if (!f && field !== "id") add("templateUnknownField", { template: name, token }, `template "${name}" uses unknown field "${token}"`);
      else if (f && !PATH_FIELD_TYPES.has(f.type))
        add("templateBadFieldType", { template: name, token, type: f.type }, `template "${name}" field "${token}" is a ${f.type} field; use a text, number, enum, status, or date field`);
    }
  }
  if (config.software !== undefined) {
    if (!config.software || typeof config.software !== "object" || Array.isArray(config.software)) add("softwareNotObject", {}, "software must be an object");
    else
      for (const [key, sw] of Object.entries(config.software)) {
        if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) add("softwareBadKey", { software: key }, `software key "${key}" must be lower case letters, digits, "_"`);
        if (!sw || typeof sw !== "object") {
          add("softwareEntryNotObject", { software: key }, `software "${key}" must be an object`);
          continue;
        }
        if (sw.versions !== undefined && (!Array.isArray(sw.versions) || sw.versions.some((v) => typeof v !== "string" || !/^[0-9][0-9A-Za-z.]*$/.test(v))))
          add("softwareBadVersions", { software: key }, `software "${key}" versions must be a list like ["4.2", "4.3"]`);
        if (sw.args !== undefined && (!Array.isArray(sw.args) || sw.args.some((a) => typeof a !== "string"))) add("softwareBadArgs", { software: key }, `software "${key}" args must be a list of strings`);
        if (sw.env !== undefined && (typeof sw.env !== "object" || Object.entries(sw.env).some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== "string")))
          add("softwareBadEnv", { software: key }, `software "${key}" env must map variable names to strings`);
        for (const [os, list] of Object.entries(sw.paths ?? {})) {
          if (!OSES.includes(os as Os)) add("softwareUnknownSystem", { software: key, system: os }, `software "${key}" has paths for unknown system "${os}"`);
          else if (!Array.isArray(list) || list.some((p) => typeof p !== "string" || !isAbsoluteFor(os as Os, p))) add("softwarePathsNotAbsolute", { software: key, os }, `software "${key}" ${os} paths must be absolute`);
        }
        problems.push(...pluginIssues(key, sw.plugins));
      }
  }
  if (config.publish !== undefined) {
    const pub = config.publish;
    if (!pub || typeof pub.entityType !== "string") add("publishNoType", {}, "publish.entityType must name an entity type");
    else if (schema) {
      const et = schema[pub.entityType];
      if (!et) add("publishUnknownType", { type: pub.entityType }, `publish.entityType "${pub.entityType}" does not exist`);
      else
        for (const [key, spec] of Object.entries(PUBLISH_FIELDS)) {
          const f = et.fields.find((x) => x.key === key);
          const types = spec.types.join(" or ");
          if (!f) {
            if (spec.required) add("publishMissingField", { type: pub.entityType, field: key, types }, `publish type "${pub.entityType}" needs a ${types} field "${key}"`);
          } else if (!spec.types.includes(f.type))
            add("publishBadField", { type: pub.entityType, field: key, types, actual: f.type }, `publish type field "${pub.entityType}.${key}" must be ${types}, not ${f.type}`);
        }
    }
  }
  return problems;
}

/** Normalizes a path for matching: forward slashes, no trailing slash. */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** A validated configuration with compiled templates, ready to build and read paths. */
export class Pipeline {
  readonly config: PipelineConfig;
  readonly templates: ReadonlyMap<string, ParsedTemplate>;

  constructor(config: PipelineConfig, schema?: Schema) {
    const problems = validateConfig(config, schema);
    if (problems.length) throw new PathError(`invalid pipeline configuration: ${problems.join("; ")}`);
    this.config = config;
    this.templates = new Map(Object.keys(config.templates).map((k) => [k, compileTemplate(config, k)]));
  }

  template(key: string): ParsedTemplate {
    const t = this.templates.get(key);
    if (!t) throw new PathError(`unknown template "${key}"`);
    return t;
  }

  /** Path relative to the template's root, with "/" separators. */
  relative(key: string, values: PathValues): string {
    return formatTemplate(this.config, this.template(key), values);
  }

  /** Root folder of a template on one operating system, or null when the root has no path there. */
  rootPath(rootName: string, os: Os): string | null {
    return this.config.roots[rootName]?.[os] ?? null;
  }

  /** Full path for one operating system, with that system's separators. */
  absolute(key: string, values: PathValues, os: Os): string {
    const t = this.template(key);
    const root = this.rootPath(t.root, os);
    if (!root) throw new PathError(`root "${t.root}" has no ${os} path`);
    return joinRoot(root, this.relative(key, values), os);
  }

  /** Every directory a template's folder part needs, from the root down (for creating folders). */
  folders(key: string, values: PathValues, os: Os): string[] {
    const t = this.template(key);
    const rel = this.relative(key, values);
    const segments = rel.split("/");
    const dirs = t.kind === "folder" ? segments : segments.slice(0, -1);
    const root = this.rootPath(t.root, os);
    if (!root) throw new PathError(`root "${t.root}" has no ${os} path`);
    return dirs.map((_, i) => joinRoot(root, dirs.slice(0, i + 1).join("/"), os));
  }

  /** Templates that can be built from the given values (all required tokens present or defaulted). */
  available(values: PathValues): ParsedTemplate[] {
    return [...this.templates.values()].filter((t) => {
      try {
        formatTemplate(this.config, t, values);
        return true;
      } catch {
        return false;
      }
    });
  }

  /**
   * Reads a full or root-relative path back into template and values. Tries every root on every system,
   * and returns matches most specific first (the template with the most fixed text wins).
   */
  match(path: string): Array<{ template: string; root: string; relative: string; values: Record<string, string | number> }> {
    const p = normalizePath(path);
    const candidates: Array<{ root: string | null; relative: string }> = [];
    for (const [name, root] of Object.entries(this.config.roots)) {
      for (const os of OSES) {
        const base = root[os] ? normalizePath(root[os]!) : null;
        if (!base) continue;
        const same = os === "windows" ? p.toLowerCase().startsWith(`${base.toLowerCase()}/`) : p.startsWith(`${base}/`);
        if (same) candidates.push({ root: name, relative: p.slice(base.length + 1) });
      }
    }
    if (!candidates.length) candidates.push({ root: null, relative: p.replace(/^\/+/, "") });
    const out: Array<{ template: string; root: string; relative: string; values: Record<string, string | number>; weight: number }> = [];
    for (const c of candidates) {
      for (const t of this.templates.values()) {
        if (c.root && t.root !== c.root) continue;
        const values = matchTemplate(this.config, t, c.relative);
        if (values) out.push({ template: t.key, root: t.root, relative: c.relative, values, weight: literalWeight(this.config, t) });
      }
    }
    out.sort((a, b) => b.weight - a.weight);
    return out.map(({ weight: _w, ...rest }) => rest);
  }
}

export function joinRoot(root: string, relative: string, os: Os): string {
  const sep = os === "windows" ? "\\" : "/";
  const base = root.replace(/[\\/]+$/, "");
  return relative ? `${base}${sep}${relative.split("/").join(sep)}` : base;
}
