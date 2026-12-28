// Recipient paths of notification rules (ADR-0109): from the changed record, through links, to a link field holding
// people. Segments are separated by "." and read from the rule's entity type:
//   field | field:type   a forward hop through a link (the hint keeps links to that type only);
//   ^field:type          a reverse hop: the records of `type` whose link `field` points here;
// and the last segment is a forward link field without a hint, the people. A plain field key is a path with no hops.

import { findField, type FieldDef, type Schema } from "./schema.ts";

/** Hops before the last segment (the same depth as nested related nodes, ADR-0087). */
export const MAX_RECIPIENT_HOPS = 3;
const LINKS = new Set(["entity", "multi_entity"]);

/** One hop: from records of `from` to records of `to`, through `field` (on `from` forward, on `to` reverse). */
export interface RecipientHop {
  dir: "out" | "in";
  from: string;
  field: FieldDef;
  to: string;
}

export interface RecipientPath {
  /** The path as written. */
  path: string;
  hops: RecipientHop[];
  /** The type owning the last field, and the last field (the people). */
  owner: string;
  people: FieldDef;
}

export type RecipientPathResult = { ok: true; value: RecipientPath } | { ok: false; error: string };

const isLink = (f: FieldDef | undefined): f is FieldDef => !!f && LINKS.has(f.type) && !f.computed;

/** Parses and checks a recipient path against the schema, read from records of `type`. */
export function parseRecipientPath(schema: Schema, type: string, path: unknown): RecipientPathResult {
  const fail = (error: string): RecipientPathResult => ({ ok: false, error });
  if (typeof path !== "string" || path === "" || path.length > 200) return fail("expected a path of up to 200 characters");
  if (!schema[type]) return fail(`unknown entity type "${type}"`);
  const segments = path.split(".");
  if (segments.length > MAX_RECIPIENT_HOPS + 1) return fail(`a path has at most ${MAX_RECIPIENT_HOPS} links before the people field`);
  const hops: RecipientHop[] = [];
  let owner = type;
  for (const [i, segment] of segments.entries()) {
    const last = i === segments.length - 1;
    const reverse = segment.startsWith("^");
    const [key = "", hint, extra] = (reverse ? segment.slice(1) : segment).split(":");
    if (extra !== undefined || key === "") return fail(`"${segment}" is not a path segment`);
    if (reverse) {
      if (last) return fail("the path must end with a link field holding people");
      if (hint === undefined) return fail(`write the type of a reverse link: "^${key}:<type>"`);
      if (!schema[hint]) return fail(`unknown entity type "${hint}"`);
      const via = findField(schema, hint, key);
      if (!via) return fail(`unknown field "${key}" on "${hint}"`);
      if (!isLink(via)) return fail(`"${hint}.${key}" is not a stored link field`);
      if (!(via.targets ?? []).includes(owner)) return fail(`"${hint}.${key}" cannot point at "${owner}"`);
      hops.push({ dir: "in", from: owner, field: via, to: hint });
      owner = hint;
      continue;
    }
    const def = findField(schema, owner, key);
    if (!def) return fail(`unknown field "${key}" on "${owner}"`);
    if (!isLink(def)) return fail(`"${owner}.${key}" is not a stored link field`);
    if (last) {
      if (hint !== undefined) return fail("the people field takes no type hint");
      return { ok: true, value: { path, hops, owner, people: def } };
    }
    const targets = def.targets ?? [];
    const to = hint ?? (targets.length === 1 ? targets[0] : undefined);
    if (to === undefined) return fail(`"${key}" links to several types; write "${key}:<type>"`);
    if (!targets.includes(to) || !schema[to]) return fail(`"${key}" cannot link to "${to}"`);
    hops.push({ dir: "out", from: owner, field: def, to });
    owner = to;
  }
  return fail("empty path");
}

/** A next segment a path can take from records of a type, for editors that build paths step by step. */
export interface RecipientPathOption {
  /** The segment as written in a path. */
  segment: string;
  dir: "out" | "in";
  /** The link field (on the current type forward, on `to` reverse). */
  field: string;
  /** The type the hop leads to. */
  to: string;
  /** Whether the segment can end the path (a forward link: its records may be people). */
  final: boolean;
}

/**
 * Every segment a path can take next from records of `type`: forward links (one per target type of a polymorphic
 * link, with a hint) and reverse links (every stored link of another type that can point here).
 */
export function recipientPathOptions(schema: Schema, type: string): RecipientPathOption[] {
  const out: RecipientPathOption[] = [];
  const own = schema[type];
  if (!own) return out;
  for (const f of own.fields) {
    if (!isLink(f)) continue;
    const targets = (f.targets ?? []).filter((t) => schema[t]);
    if (targets.length === 1) out.push({ segment: f.key, dir: "out", field: f.key, to: targets[0]!, final: true });
    else for (const t of targets) out.push({ segment: `${f.key}:${t}`, dir: "out", field: f.key, to: t, final: false });
    // A polymorphic link can still end a path, without a hint.
    if (targets.length > 1) out.push({ segment: f.key, dir: "out", field: f.key, to: "", final: true });
  }
  for (const [key, other] of Object.entries(schema)) {
    for (const f of other.fields) if (isLink(f) && (f.targets ?? []).includes(type)) out.push({ segment: `^${f.key}:${key}`, dir: "in", field: f.key, to: key, final: false });
  }
  return out;
}
