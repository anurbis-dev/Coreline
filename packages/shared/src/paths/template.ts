// Path templates (ADR-0016): build a path from values and read values back from a path.
// Pure functions with no Node APIs: the same code runs on the server, in the agent, the CLI, and browsers.

/** How a free key (not an entity field) is written and read. */
export type KeyDef =
  | { type: "int"; pad?: number }
  | { type: "str"; pattern?: string; choices?: readonly string[]; default?: string }
  /** Frame numbers: digits when given, otherwise a placeholder such as #### or %04d. */
  | { type: "frame"; pad?: number; placeholder?: "hash" | "printf" };

export type Os = "windows" | "mac" | "linux";

export interface RootDef {
  windows?: string;
  mac?: string;
  linux?: string;
}

export interface TemplateDef {
  /** Relative to the root. `@other` at the start inlines another template's path. */
  path: string;
  root: string;
  /** Folders are created ahead of time; files are written by people and programs. */
  kind?: "folder" | "file";
  /** Marks templates that publishes go to, and what they contain (for example "scene" or "render"). */
  publishType?: string;
  description?: string;
}

/** Where publishes are recorded: an ordinary entity type chosen by the studio (ADR-0016). */
export interface PublishDef {
  entityType: string;
}

/**
 * A program the project uses (ADR-0018). The key matches the agent's detection catalog (blender, maya, houdini, ...);
 * `paths` adds install locations for programs the catalog does not know or studio-specific installs.
 */
export interface SoftwareDef {
  label?: string;
  /** Allowed versions as prefixes ("4.2" allows 4.2.x); empty or absent allows any. The newest allowed is started. */
  versions?: string[];
  args?: string[];
  env?: Record<string, string>;
  /** Extra executable locations per system; "*" matches within one folder name, the version is read from the path. */
  paths?: Partial<Record<Os, string[]>>;
  /** Icon name for the desktop window. */
  icon?: string;
  /**
   * Plugins enabled for this program in the project (ADR-0051): "coreline" is Coreline's integration. Absent means
   * the default (see `enabledPlugins`); an empty list disables every plugin.
   */
  plugins?: string[];
}

export interface PipelineConfig {
  roots: Record<string, RootDef>;
  keys: Record<string, KeyDef>;
  templates: Record<string, TemplateDef>;
  publish?: PublishDef;
  software?: Record<string, SoftwareDef>;
}

/** Values by token: entity fields as "shot.code", free keys as "version". */
export type PathValues = Record<string, string | number | null | undefined>;

export class PathError extends Error {
  readonly missing: readonly string[];
  constructor(message: string, missing: readonly string[] = []) {
    super(message);
    this.missing = missing;
  }
}

type Part =
  | { t: "text"; text: string }
  | { t: "token"; name: string; modifier: "upper" | "lower" | null }
  | { t: "optional"; parts: Part[] };

export interface ParsedTemplate {
  key: string;
  root: string;
  kind: "folder" | "file";
  /** The path with every @reference inlined. */
  path: string;
  parts: Part[];
  /** Every token, in order of first appearance. */
  tokens: string[];
  /** Tokens outside optional sections: a path cannot be made without them. */
  required: string[];
  /** Entity tokens ("shot.code") among the tokens. */
  entityTokens: string[];
  publishType: string | null;
}

/** Value used for a key when none is given and the key has a default. */
const TOKEN = /^([a-z][a-z0-9_]{0,39})(?:\.([a-z][a-z0-9_]{0,39}))?(?::(upper|lower))?$/;
/** Default for anything put into a path: no separators, no leading dot, no spaces. */
export const SAFE_VALUE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

export const isEntityToken = (name: string): boolean => name.includes(".");

/** Splits a template path into text, tokens, and [optional] sections. */
export function parseParts(path: string): Part[] {
  const out: Part[] = [];
  const stack: Part[][] = [out];
  let text = "";
  const flush = () => {
    if (text) stack[stack.length - 1]!.push({ t: "text", text });
    text = "";
  };
  for (let i = 0; i < path.length; i++) {
    const ch = path[i]!;
    if (ch === "{") {
      const end = path.indexOf("}", i);
      if (end < 0) throw new PathError(`unclosed "{" in "${path}"`);
      const m = TOKEN.exec(path.slice(i + 1, end));
      if (!m) throw new PathError(`invalid token "{${path.slice(i + 1, end)}}" in "${path}"`);
      flush();
      stack[stack.length - 1]!.push({ t: "token", name: m[2] ? `${m[1]}.${m[2]}` : m[1]!, modifier: (m[3] as "upper" | "lower" | undefined) ?? null });
      i = end;
    } else if (ch === "[") {
      if (stack.length > 1) throw new PathError(`optional sections cannot be nested in "${path}"`);
      flush();
      const parts: Part[] = [];
      stack[stack.length - 1]!.push({ t: "optional", parts });
      stack.push(parts);
    } else if (ch === "]") {
      if (stack.length === 1) throw new PathError(`unmatched "]" in "${path}"`);
      flush();
      const parts = stack.pop()!;
      if (!parts.some((p) => p.t === "token")) throw new PathError(`an optional section needs a token in "${path}"`);
    } else if (ch === "}") {
      throw new PathError(`unmatched "}" in "${path}"`);
    } else {
      text += ch;
    }
  }
  if (stack.length > 1) throw new PathError(`unclosed "[" in "${path}"`);
  flush();
  return out;
}

function tokensOf(parts: Part[], required: boolean, into: { all: string[]; required: string[] }): void {
  for (const p of parts) {
    if (p.t === "token") {
      if (!into.all.includes(p.name)) into.all.push(p.name);
      if (required && !into.required.includes(p.name)) into.required.push(p.name);
    } else if (p.t === "optional") tokensOf(p.parts, false, into);
  }
}

/** Inlines @references and parses one template. Throws PathError on cycles and unknown references. */
export function compileTemplate(config: PipelineConfig, key: string, seen: string[] = []): ParsedTemplate {
  const def = config.templates[key];
  if (!def) throw new PathError(`unknown template "${key}"`);
  if (seen.includes(key)) throw new PathError(`templates reference each other in a loop: ${[...seen, key].join(" -> ")}`);
  let path = def.path;
  const ref = /^@([a-z][a-z0-9_]{0,59})(?=\/|$)/.exec(path);
  if (ref) {
    const base = compileTemplate(config, ref[1]!, [...seen, key]);
    if (base.root !== def.root) throw new PathError(`template "${key}" uses "@${ref[1]}" from another root`);
    path = base.path + path.slice(ref[0].length);
  }
  const parts = parseParts(path);
  const t = { all: [] as string[], required: [] as string[] };
  tokensOf(parts, true, t);
  return {
    key,
    root: def.root,
    kind: def.kind ?? "file",
    path,
    parts,
    tokens: t.all,
    required: t.required,
    entityTokens: t.all.filter(isEntityToken),
    publishType: def.publishType ?? null,
  };
}

function formatValue(config: PipelineConfig, name: string, raw: string | number, modifier: "upper" | "lower" | null): string {
  const key = isEntityToken(name) ? undefined : config.keys[name];
  let v: string;
  if (key?.type === "int" || key?.type === "frame") {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) throw new PathError(`${name} must be a whole number of 0 or more, got "${raw}"`);
    v = String(n).padStart(key.pad ?? 1, "0");
  } else {
    v = String(raw);
    if (key?.type === "str") {
      if (key.choices && !key.choices.includes(v)) throw new PathError(`${name} must be one of ${key.choices.join(", ")}, got "${v}"`);
      if (key.pattern && !new RegExp(key.pattern).test(v)) throw new PathError(`${name} does not match ${key.pattern}: "${v}"`);
    }
  }
  if (modifier === "upper") v = v.toUpperCase();
  if (modifier === "lower") v = v.toLowerCase();
  if (!SAFE_VALUE.test(v) || v.includes("..")) throw new PathError(`${name} value "${v}" cannot be used in a path (letters, digits, "_", "-", "." only)`);
  return v;
}

/** A frame token without a number becomes a placeholder, so a template can name a whole image sequence. */
function framePlaceholder(key: KeyDef | undefined): string | null {
  if (key?.type !== "frame") return null;
  const pad = key.pad ?? 4;
  return key.placeholder === "printf" ? `%0${pad}d` : "#".repeat(pad);
}

/** Builds the path relative to the root. Missing required values raise PathError listing all of them. */
export function formatTemplate(config: PipelineConfig, t: ParsedTemplate, values: PathValues): string {
  const given = (name: string): string | number | null => {
    const v = values[name];
    if (v !== undefined && v !== null && v !== "") return v;
    const key = config.keys[name];
    if (key?.type === "str" && key.default !== undefined) return key.default;
    return null;
  };
  const missing = t.required.filter((n) => given(n) === null && framePlaceholder(config.keys[n]) === null);
  if (missing.length) throw new PathError(`missing ${missing.join(", ")} for template "${t.key}"`, missing);
  const render = (parts: Part[]): string =>
    parts
      .map((p) => {
        if (p.t === "text") return p.text;
        if (p.t === "optional") {
          const inner = p.parts.filter((x): x is Extract<Part, { t: "token" }> => x.t === "token");
          return inner.every((x) => given(x.name) !== null) ? render(p.parts) : "";
        }
        const v = given(p.name);
        return v === null ? framePlaceholder(config.keys[p.name])! : formatValue(config, p.name, v, p.modifier);
      })
      .join("");
  return render(t.parts);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Regex source for one token's value. */
function valuePattern(config: PipelineConfig, name: string): string {
  const key = isEntityToken(name) ? undefined : config.keys[name];
  if (key?.type === "int") return key.pad && key.pad > 1 ? `\\d{${key.pad},}` : "\\d+";
  if (key?.type === "frame") {
    const pad = key.pad ?? 4;
    return `\\d{${pad},}|#{${pad}}|%0${pad}d`;
  }
  if (key?.type === "str" && key.choices) return key.choices.map(escapeRe).join("|");
  return "[^/]+?";
}

interface Matcher {
  re: RegExp;
  groups: Map<string, string>;
  /** Literal characters: more literal text means a more specific template. */
  literal: number;
}

const matchers = new WeakMap<ParsedTemplate, Matcher>();

function matcherFor(config: PipelineConfig, t: ParsedTemplate): Matcher {
  const cached = matchers.get(t);
  if (cached) return cached;
  const groups = new Map<string, string>();
  let literal = 0;
  const build = (parts: Part[]): string =>
    parts
      .map((p) => {
        if (p.t === "text") {
          literal += p.text.length;
          return escapeRe(p.text);
        }
        if (p.t === "optional") return `(?:${build(p.parts)})?`;
        const existing = groups.get(p.name);
        // The same token twice must hold the same value (case aside, for upper/lower modifiers).
        if (existing) return `\\k<${existing}>`;
        const g = `g${groups.size}`;
        groups.set(p.name, g);
        return `(?<${g}>${valuePattern(config, p.name)})`;
      })
      .join("");
  const m = { re: new RegExp(`^${build(t.parts)}$`, t.parts.some((p) => p.t === "token" && p.modifier) ? "i" : ""), groups, literal };
  matchers.set(t, m);
  return m;
}

/** Reads values back from a root-relative path; null when the path does not fit the template. */
export function matchTemplate(config: PipelineConfig, t: ParsedTemplate, relPath: string): Record<string, string | number> | null {
  const m = matcherFor(config, t).re.exec(relPath);
  if (!m) return null;
  const out: Record<string, string | number> = {};
  for (const [name, g] of matcherFor(config, t).groups) {
    const v = m.groups?.[g];
    if (v === undefined) continue;
    const key = isEntityToken(name) ? undefined : config.keys[name];
    if (key?.type === "int" || (key?.type === "frame" && /^\d+$/.test(v))) out[name] = Number(v);
    else if (key?.type === "frame") continue;
    else {
      if (!SAFE_VALUE.test(v)) return null;
      if (key?.type === "str" && key.pattern && !new RegExp(key.pattern).test(v)) return null;
      out[name] = v;
    }
  }
  return out;
}

export function literalWeight(config: PipelineConfig, t: ParsedTemplate): number {
  return matcherFor(config, t).literal;
}
