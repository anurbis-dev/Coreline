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
  type RootDef,
} from "./template.ts";

export const CONFIG_FORMAT = "cuetrack-pipeline";
export const OSES: readonly Os[] = ["windows", "mac", "linux"];
const NAME = /^[a-z][a-z0-9_]{0,59}$/;
/** Entity fields that hold a single plain value and so can appear in a path. */
const PATH_FIELD_TYPES = new Set(["text", "number", "enum", "status", "date"]);

/** A project's changes to the studio configuration: entries replace, `null` removes. */
export interface PipelineOverride {
  roots?: Record<string, RootDef | null>;
  keys?: Record<string, KeyDef | null>;
  templates?: Record<string, PipelineConfig["templates"][string] | null>;
}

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
  return { roots: merge(base.roots, override?.roots), keys: merge(base.keys, override?.keys), templates: merge(base.templates, override?.templates) };
}

function isAbsoluteFor(os: Os, p: string): boolean {
  return os === "windows" ? /^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/.test(p) : p.startsWith("/");
}

/**
 * Checks a configuration; returns a list of problems (empty when valid).
 * With a schema, entity tokens must name an existing type and a plain field of it.
 */
export function validateConfig(config: PipelineConfig, schema?: Schema): string[] {
  const problems: string[] = [];
  if (!config || typeof config !== "object") return ["configuration must be an object"];
  for (const section of ["roots", "keys", "templates"] as const) {
    if (!config[section] || typeof config[section] !== "object" || Array.isArray(config[section])) problems.push(`${section} must be an object`);
  }
  if (problems.length) return problems;

  for (const [name, root] of Object.entries(config.roots)) {
    if (!NAME.test(name)) problems.push(`root name "${name}" must be lower case letters, digits, "_"`);
    const set = OSES.filter((os) => root?.[os]);
    if (!set.length) problems.push(`root "${name}" needs a path for at least one of ${OSES.join(", ")}`);
    for (const os of set) if (!isAbsoluteFor(os, root[os]!)) problems.push(`root "${name}" ${os} path must be absolute: "${root[os]}"`);
    for (const k of Object.keys(root ?? {})) if (!OSES.includes(k as Os)) problems.push(`root "${name}" has unknown system "${k}"`);
  }

  for (const [name, key] of Object.entries(config.keys)) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) problems.push(`key name "${name}" must be lower case letters, digits, "_"`);
    if (!key || !["int", "str", "frame"].includes(key.type)) {
      problems.push(`key "${name}" type must be int, str, or frame`);
      continue;
    }
    if ("pad" in key && key.pad !== undefined && !(Number.isInteger(key.pad) && key.pad >= 1 && key.pad <= 10)) problems.push(`key "${name}" pad must be 1..10`);
    if (key.type === "str") {
      if (key.pattern !== undefined) {
        try {
          new RegExp(key.pattern);
        } catch {
          problems.push(`key "${name}" pattern is not a valid regular expression`);
        }
      }
      if (key.choices !== undefined && (!Array.isArray(key.choices) || key.choices.length === 0)) problems.push(`key "${name}" choices must be a non-empty list`);
    }
  }

  for (const [name, def] of Object.entries(config.templates)) {
    if (!NAME.test(name)) {
      problems.push(`template name "${name}" must be lower case letters, digits, "_"`);
      continue;
    }
    if (!def || typeof def.path !== "string" || !def.path) {
      problems.push(`template "${name}" needs a path`);
      continue;
    }
    if (!config.roots[def.root]) problems.push(`template "${name}" uses unknown root "${def.root}"`);
    if (def.kind !== undefined && def.kind !== "file" && def.kind !== "folder") problems.push(`template "${name}" kind must be file or folder`);
    let t: ParsedTemplate;
    try {
      t = compileTemplate(config, name);
    } catch (e) {
      problems.push(`template "${name}": ${(e as Error).message}`);
      continue;
    }
    if (t.path.startsWith("/") || t.path.includes("\\") || t.path.split("/").some((s) => s === ".." || s === ".") || t.path.includes("//") || t.path.endsWith("/"))
      problems.push(`template "${name}" path must be relative, use "/" between folders, and have no "..", ".", or empty folders`);
    for (const token of t.tokens) {
      if (!isEntityToken(token)) {
        if (!config.keys[token]) problems.push(`template "${name}" uses undefined key "{${token}}"`);
        continue;
      }
      if (!schema) continue;
      const [type, field] = token.split(".") as [string, string];
      const et = schema[type];
      const f = et?.fields.find((x) => x.key === field);
      if (!et) problems.push(`template "${name}" uses unknown entity type "${type}"`);
      else if (!f && field !== "id") problems.push(`template "${name}" uses unknown field "${token}"`);
      else if (f && !PATH_FIELD_TYPES.has(f.type)) problems.push(`template "${name}" field "${token}" is a ${f.type} field; use a text, number, enum, status, or date field`);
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
