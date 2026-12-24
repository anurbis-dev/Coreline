// Activity feed rules on the client (ADR-0079), the pure part: the reader's quick filter ("Show" menu), the rule an
// administrator edits for a type (studio or project), the fields and related types it can name, and merging feed pages.
// No DOM, no i18n. The server applies the rules; the client only edits them and asks with `feed=true`.

import { readPersonal, writePersonal } from "./personal-storage.js";

/**
 * @typedef {{ lifecycle?: boolean, statuses?: boolean, fields?: "all" | string[], cascades?: boolean }} FeedPart
 * @typedef {FeedPart & { notes?: boolean, related?: Record<string, FeedPart> }} FeedRule
 * @typedef {{ types: Record<string, FeedRule>, projects: Record<string, Record<string, FeedRule>> }} FeedSetting
 * @typedef {"notes" | "statuses" | "changes"} ShowKind
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 */

/** The reader's quick filter kinds, in menu order; all on by default. */
export const SHOW_KINDS = /** @type {const} */ (["notes", "statuses", "changes"]);

/** One choice for every feed (ADR-0079), kept per person (ADR-0034). */
export const SHOW_KEY = "coreline-feed-show";

/** The related key for every type a rule does not list. */
export const ANY_TYPE = "*";

/**
 * The kinds a stored value names; anything unreadable means all three.
 * @param {string | null} stored
 * @returns {Set<ShowKind>}
 */
export function parseShow(stored) {
  if (stored === null) return new Set(SHOW_KINDS);
  const kinds = stored.split(",").filter((k) => /** @type {readonly string[]} */ (SHOW_KINDS).includes(k));
  // "" is a real choice (nothing shown); a value with unknown words only is not.
  if (stored !== "" && !kinds.length) return new Set(SHOW_KINDS);
  return new Set(/** @type {ShowKind[]} */ (kinds));
}

/**
 * @param {ReadonlySet<ShowKind>} show
 * @returns {string} the kinds in menu order, comma-separated (the `show` query parameter and the stored value)
 */
export const showParam = (show) => SHOW_KINDS.filter((k) => show.has(k)).join(",");

/** @param {Parameters<typeof readPersonal>[1]} [options] for tests */
export const readShow = (options) => parseShow(readPersonal(SHOW_KEY, options));

/**
 * @param {ReadonlySet<ShowKind>} show
 * @param {Parameters<typeof writePersonal>[2]} [options] for tests
 */
export const writeShow = (show, options) => writePersonal(SHOW_KEY, showParam(show), options);

/**
 * The rule a type's feed uses in a scope and where it comes from.
 * @param {FeedSetting} feeds
 * @param {FeedRule} defaultRule
 * @param {string} type
 * @param {number | null} project null for the studio rule
 * @returns {{ rule: FeedRule, source: "project" | "studio" | "default" }}
 */
export function ruleOf(feeds, defaultRule, type, project) {
  const own = project !== null ? feeds.projects[String(project)]?.[type] : undefined;
  if (own) return { rule: own, source: "project" };
  const studio = feeds.types[type];
  if (studio) return { rule: studio, source: "studio" };
  return { rule: defaultRule, source: "default" };
}

/**
 * Fields a rule can list: not built-in, not computed, not status fields (those are `statuses`).
 * @param {EntityType} type
 * @returns {Field[]}
 */
export const listableFields = (type) => type.fields.filter((f) => !f.builtin && !f.computed && f.type !== "status");

/**
 * Types whose records can be in a record's feed (ADR-0062 related, as the server walks it: records linking to it, and
 * records linking to those, through non-built-in link fields, a type's links to itself skipped), nearest first, except
 * the note type (its events are `notes`).
 * @param {EntityType[]} types
 * @param {string} typeKey
 * @param {string} noteType
 * @param {number} [depth] the server's related depth
 * @returns {EntityType[]}
 */
export function relatedTypes(types, typeKey, noteType, depth = 2) {
  /** @param {EntityType} x @param {string} target */
  const links = (x, target) => x.key !== target && x.fields.some((f) => !f.builtin && !f.computed && (f.type === "entity" || f.type === "multi_entity") && (f.targets ?? f.settings?.targets ?? []).includes(target));
  /** @type {EntityType[]} */
  const found = [];
  const seen = new Set([typeKey]);
  let frontier = [typeKey];
  for (let level = 0; level < depth && frontier.length; level++) {
    const next = types.filter((x) => !seen.has(x.key) && frontier.some((target) => links(x, target)));
    for (const x of next) seen.add(x.key);
    found.push(...next);
    frontier = next.map((x) => x.key);
  }
  return found.filter((x) => x.key !== noteType);
}

/**
 * A copy of a rule with every part spelled out, for editing: what is missing is off, `fields` missing is none.
 * @param {FeedRule} rule
 * @returns {Required<Omit<FeedRule, "related">> & { related: Record<string, Required<FeedPart>> }}
 */
export function editable(rule) {
  /** @param {FeedPart} p */
  const part = (p) => ({ lifecycle: !!p.lifecycle, statuses: !!p.statuses, fields: p.fields === "all" ? /** @type {"all"} */ ("all") : [...(p.fields ?? [])], cascades: !!p.cascades });
  return {
    // As the server reads it: notes show unless the rule says false.
    notes: rule.notes !== false,
    ...part(rule),
    related: Object.fromEntries(Object.entries(rule.related ?? {}).map(([k, p]) => [k, part(p)])),
  };
}

/**
 * JSON with object keys sorted, so two rules compare equal whatever order their keys came in.
 * @param {unknown} v
 * @returns {string}
 */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = /** @type {Record<string, unknown>} */ (v);
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * Whether two rules show the same events (missing parts read as off).
 * @param {FeedRule} a
 * @param {FeedRule} b
 */
export const sameRule = (a, b) => canonical(editable(a)) === canonical(editable(b));

/**
 * The field mode of a part: every field but noise, a chosen list, or none.
 * @param {FeedPart} part
 * @returns {"all" | "chosen" | "none"}
 */
export const fieldsMode = (part) => (part.fields === "all" ? "all" : part.fields?.length ? "chosen" : "none");

/**
 * Listed keys the type no longer has (a field deleted since) are dropped, so a save is not refused for them.
 * @param {FeedRule} rule
 * @param {EntityType[]} types
 * @param {string} typeKey
 * @returns {FeedRule}
 */
export function withoutStale(rule, types, typeKey) {
  const byKey = new Map(types.map((x) => [x.key, x]));
  /** @param {FeedPart} p @param {EntityType | undefined} type */
  const clean = (p, type) => {
    if (!Array.isArray(p.fields) || !type) return p;
    const ok = new Set(listableFields(type).map((f) => f.key));
    return { ...p, fields: p.fields.filter((k) => ok.has(k)) };
  };
  const related = rule.related
    ? Object.fromEntries(
        Object.entries(rule.related)
          .filter(([k]) => k === ANY_TYPE || byKey.has(k))
          .map(([k, p]) => [k, k === ANY_TYPE ? p : clean(p, byKey.get(k))]),
      )
    : undefined;
  return { ...clean(rule, byKey.get(typeKey)), ...(related ? { related } : {}) };
}

/**
 * A fresh first page merged with the pages already shown. When the fresh page reaches the newest event shown, the
 * older events shown stay and so does the cursor below them; when it does not (more new events than a page), the
 * fresh page replaces them, so the list never has a hole.
 * @template {{ seq: number }} E
 * @param {{ events: E[], nextBefore: number | null }} fresh
 * @param {{ events: E[], nextBefore: number | null }} shown
 * @returns {{ events: E[], nextBefore: number | null }}
 */
export function mergeFirstPage(fresh, shown) {
  if (fresh.nextBefore === null || !shown.events.length) return fresh;
  const cut = fresh.nextBefore;
  const newestShown = Math.max(...shown.events.map((e) => e.seq));
  if (cut > newestShown + 1) return fresh;
  const older = shown.events.filter((e) => e.seq < cut);
  return { events: [...fresh.events, ...older], nextBefore: shown.nextBefore === null ? null : Math.min(shown.nextBefore, cut) };
}
