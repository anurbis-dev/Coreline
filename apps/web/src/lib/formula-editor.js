// The formula editor's logic (ADR-0093, step 4), kept apart from the DOM so it is tested under Node: the browser-side
// check (the shared parser, type checker and nesting analysis, never a second implementation), autocomplete at the
// caret, the function reference, and the preview's states around `POST /api/schema/formula/check`.

import { FIELD_TYPES_FOR_RESULT, FUNCTION_NAMES, checkFormula } from "/shared/formula/check.ts";
import { analyzeFormula } from "/shared/formula/graph.ts";
import { KEYWORDS } from "/shared/formula/parse.ts";
import { formatValue } from "./format.js";
import { choicesOf } from "./schema.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").Field} Field
 * @typedef {import("/shared/formula/check.ts").ResultType} ResultType
 * @typedef {import("/shared/formula/check.ts").CheckedFormula} CheckedFormula
 * @typedef {import("/shared/formula/messages.ts").FormulaError} FormulaError
 * @typedef {{ ok: true, resultType: ResultType, allowedTypes: string[], formula: CheckedFormula }
 *   | { ok: false, errors: FormulaError[] }} BrowserCheck
 */

/** The web schema in the shared package's shape, with what the checker needs: choice keys, targets, computed. */
const shared = new WeakMap();

/**
 * @param {Schema} schema
 * @returns {import("/shared/schema.ts").Schema}
 */
export function formulaSchema(schema) {
  let out = shared.get(schema);
  if (out) return out;
  /** @type {Record<string, import("/shared/schema.ts").EntityTypeDef>} */
  const types = {};
  for (const t of schema.entityTypes) {
    types[t.key] = {
      key: t.key,
      fields: t.fields.map((f) => {
        const targets = f.targets ?? f.settings?.targets;
        const choice = f.type === "enum" || f.type === "multi_enum" || f.type === "status";
        return {
          key: f.key,
          type: /** @type {import("/shared/schema.ts").FieldType} */ (f.type),
          ...(targets ? { targets } : {}),
          // The server checks a literal against every key, hidden ones too (meta.ts), so the browser does as well.
          ...(choice ? { values: choicesOf(schema, f).map((c) => c.key) } : {}),
          ...(typeof f.settings?.decimals === "number" ? { decimals: f.settings.decimals } : {}),
          ...(f.computed ? { computed: true } : {}),
          ...(f.formula ? { formula: f.formula } : {}),
        };
      }),
    };
  }
  out = types;
  shared.set(schema, out);
  return out;
}

/** Checked sources of the schema's formula fields, per schema, for the nesting analysis. */
const nestedCache = new WeakMap();

/**
 * Looks up a formula field's checked formula as the server's `formulaLookup` does: null when its source no longer
 * checks (or its type no longer suits the result), undefined for any other field. Administrators always get the
 * source (ADR-0093 step 3a); a formula field without one is treated like a query field.
 * @param {Schema} schema
 * @returns {import("/shared/formula/graph.ts").FormulaLookup}
 */
function lookupFor(schema) {
  /** @type {Map<string, CheckedFormula | null | undefined>} */
  const known = nestedCache.get(schema) ?? new Map();
  nestedCache.set(schema, known);
  return (owner, key) => {
    const id = `${owner}.${key}`;
    if (known.has(id)) return known.get(id);
    const f = schema.entityTypes.find((t) => t.key === owner)?.fields.find((x) => x.key === key);
    const source = f?.settings?.formula;
    /** @type {CheckedFormula | null | undefined} */
    let value;
    if (typeof source === "string") {
      const r = checkFormula(source, formulaSchema(schema), owner);
      value = r.ok && f && FIELD_TYPES_FOR_RESULT[r.formula.type].includes(/** @type {any} */ (f.type)) ? r.formula : null;
    }
    known.set(id, value);
    return value;
  };
}

/**
 * The check the server makes on save (`checkFormulaDefinition`), run in the browser on every keystroke: syntax, types,
 * choices, limits, cycles and nesting, with positions. The server's preview stays the authority (paths, permissions).
 * @param {Schema} schema
 * @param {string} type the entity type the formula is on
 * @param {string | null} self the field being edited, null for a new one
 * @param {string} source
 * @returns {BrowserCheck}
 */
export function checkInBrowser(schema, type, self, source) {
  const s = formulaSchema(schema);
  if (!s[type]) return { ok: false, errors: [] };
  const checked = checkFormula(source, s, type);
  if (!checked.ok) return checked;
  const analyzed = analyzeFormula(checked.formula, type, self === null ? null : { type, key: self }, lookupFor(schema));
  if (!analyzed.ok) return analyzed;
  const resultType = checked.formula.type;
  return { ok: true, resultType, allowedTypes: [...FIELD_TYPES_FOR_RESULT[resultType]], formula: checked.formula };
}

/**
 * The source cut into runs, marking the characters an error covers, for the underline drawn under the text. An error
 * of length 0 (the formula ends too early) marks one character at its place, a space past the end if need be.
 * @param {string} source
 * @param {readonly { at: number, length: number }[]} errors
 * @returns {{ text: string, error: boolean }[]}
 */
export function errorRuns(source, errors) {
  const marked = new Array(source.length + 1).fill(false);
  let past = false;
  for (const e of errors) {
    const from = Math.max(0, Math.min(e.at, source.length));
    const to = Math.min(source.length, from + Math.max(e.length, 1));
    if (from >= source.length) past = true;
    for (let i = from; i < to; i++) marked[i] = true;
  }
  /** @type {{ text: string, error: boolean }[]} */
  const runs = [];
  for (let i = 0; i < source.length; i++) {
    const last = runs[runs.length - 1];
    if (last && last.error === marked[i]) last.text += source[i];
    else runs.push({ text: source[i] ?? "", error: marked[i] });
  }
  if (past) runs.push({ text: " ", error: true });
  return runs;
}

/**
 * Line and column (1-based) of a character offset, for "line 2, column 5" next to an error.
 * @param {string} source
 * @param {number} at
 */
export function lineColumn(source, at) {
  const before = source.slice(0, Math.max(0, at));
  const lines = before.split("\n");
  return { line: lines.length, column: (lines[lines.length - 1]?.length ?? 0) + 1 };
}

// --- Autocomplete ---------------------------------------------------------------------------------------------------

/**
 * @typedef {{ from: number, to: number, word: string, path: string[], braced: boolean }} CaretContext
 *   `from`..`to`: the characters a choice replaces (the word under the caret); `path`: the segments before it, each
 *   `key` or `key:type`; `braced`: the reference is written in braces.
 */

/**
 * Whether the caret is inside a text literal: an odd count of unescaped quotes before it.
 * @param {string} source
 * @param {number} caret
 */
function inString(source, caret) {
  let open = false;
  for (let i = 0; i < caret; i++) {
    const c = source[i];
    if (open && c === "\\") i++;
    else if (c === '"') open = !open;
  }
  return open;
}

/**
 * The reference being typed at the caret: the word under it and the path before it. Null inside text, inside a
 * number, and where no name can start.
 * @param {string} source
 * @param {number} caret
 * @returns {CaretContext | null}
 */
export function caretContext(source, caret) {
  if (inString(source, caret)) return null;
  const word = /[A-Za-z0-9_]/;
  let from = caret;
  while (from > 0 && word.test(source[from - 1] ?? "")) from--;
  let to = caret;
  while (to < source.length && word.test(source[to] ?? "")) to++;
  const typed = source.slice(from, caret);
  if (/^[0-9]/.test(typed)) return null;
  // Segments before: `a.b:c.` read backwards, each a name with an optional `:type`.
  /** @type {string[]} */
  const path = [];
  let i = from;
  while (source[i - 1] === ".") {
    let j = i - 1;
    let k = j;
    while (k > 0 && /[A-Za-z0-9_:]/.test(source[k - 1] ?? "")) k--;
    const seg = source.slice(k, j);
    if (!/^[A-Za-z_][A-Za-z0-9_]*(:[A-Za-z_][A-Za-z0-9_]*)?$/.test(seg)) return null;
    path.unshift(seg);
    i = k;
  }
  // A number before the dot ("1.5") is not a path.
  if (path.length && /[0-9]/.test(source[i - 1] ?? "")) return null;
  const braced = source[i - 1] === "{";
  return { from, to, word: source.slice(from, to), path, braced };
}

/**
 * The entity type a path of link segments leads to, from `type`; null where a step is not a single link or its target
 * is not told (the checker reports why; autocomplete just offers nothing).
 * @param {Schema} schema
 * @param {string} type
 * @param {string[]} path
 */
export function pathTarget(schema, type, path) {
  let at = type;
  for (const seg of path) {
    const [key, hint] = seg.split(":");
    const f = schema.entityTypes.find((t) => t.key === at)?.fields.find((x) => x.key === key);
    if (!f || f.type !== "entity") return null;
    const targets = f.targets ?? f.settings?.targets ?? [];
    const next = hint ?? (targets.length === 1 ? targets[0] : undefined);
    if (!next || !targets.includes(next)) return null;
    at = next;
  }
  return schema.entityTypes.some((t) => t.key === at) ? at : null;
}

/**
 * @typedef {{ kind: "field" | "function", label: string, detail: string, insert: string, caret: number }} Completion
 *   `insert`: the text put in place of the word; `caret`: where the caret goes, counted from the start of `insert`.
 *   For a field, `label` is its label and `detail` its key; for a function, its name and signature.
 */

/** Lowercase without accents, for matching what is typed against labels. */
const fold = (/** @type {string} */ s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/**
 * Suggestions for the caret: the fields of the type the path reaches (labels shown, keys inserted), and at the start of
 * a reference the functions with their signature. Keys that are keywords are written in braces. Ranked: key or name
 * prefix, then label prefix, then a word of the label, then (from two letters) anywhere in the key or label.
 * @param {Schema} schema
 * @param {string} type the entity type the formula is on
 * @param {string | null} self the field being edited (not offered: reading it is a cycle)
 * @param {CaretContext} ctx
 * @param {(type: string) => string} [typeName] how a field type is named in the list
 * @returns {Completion[]}
 */
export function completions(schema, type, self, ctx, typeName = (x) => x) {
  const owner = pathTarget(schema, type, ctx.path);
  if (!owner) return [];
  const typed = fold(ctx.word);
  /** @type {{ c: Completion, rank: number }[]} */
  const out = [];
  const rankOf = (/** @type {string} */ key, /** @type {string} */ label) => {
    if (!typed) return 0;
    const k = key.toLowerCase();
    const l = fold(label);
    if (k.startsWith(typed)) return 0;
    if (l.startsWith(typed)) return 1;
    if (l.split(/[^a-z0-9\p{L}]+/u).some((w) => w.startsWith(typed))) return 2;
    // Anywhere inside only from two letters on: one letter would match most fields.
    if (typed.length > 1 && (l.includes(typed) || k.includes(typed))) return 3;
    return -1;
  };
  const target = schema.entityTypes.find((t) => t.key === owner);
  // The type's own fields before the system ones (id, project, created_at…), as the field list shows them.
  const fields = [...(target?.fields ?? [])].sort((a, b) => Number(a.builtin) - Number(b.builtin));
  for (const f of fields) {
    if (ctx.path.length === 0 && owner === type && f.key === self) continue;
    const rank = rankOf(f.key, f.label);
    if (rank < 0) continue;
    // A keyword key starting a reference needs braces, which hold the whole path (`{or:asset.code}`): a link is left
    // open for the path to go on, and inside braces the last field closes them. Later in a path a keyword is bare.
    // A computed link (a query field's latest record, ADR-0097) is no hop: it closes like any other field.
    const link = f.type === "entity" && !f.computed;
    const brace = !ctx.braced && ctx.path.length === 0 && KEYWORDS.has(f.key);
    const open = brace ? "{" : "";
    const close = (brace || ctx.braced) && !link ? "}" : "";
    const name = `${open}${f.key}${close}`;
    const targets = link ? (f.targets ?? f.settings?.targets ?? []) : [];
    if (targets.length > 1) {
      // A link to several types is followed through one of them: one choice per target.
      for (const tk of targets) {
        const tl = schema.entityTypes.find((x) => x.key === tk)?.label ?? tk;
        const insert = `${open}${f.key}:${tk}`;
        out.push({ c: { kind: "field", label: `${f.label} › ${tl}`, detail: `${f.key}:${tk}`, insert, caret: insert.length }, rank });
      }
      continue;
    }
    // The key beside the label, unless they read the same.
    const detail = f.label.toLowerCase() === f.key.toLowerCase() ? typeName(f.type) : `${f.key} · ${typeName(f.type)}`;
    out.push({ c: { kind: "field", label: f.label, detail, insert: name, caret: name.length }, rank });
  }
  if (ctx.path.length === 0 && !ctx.braced) {
    for (const fn of FUNCTION_REFERENCE.flatMap((g) => g.functions)) {
      const rank = rankOf(fn.name, fn.name);
      if (rank < 0 || rank > 0) continue;
      const insert = `${fn.name}()`;
      out.push({ c: { kind: "function", label: fn.name, detail: fn.signature, insert, caret: fn.signature.endsWith("()") ? insert.length : insert.length - 1 }, rank });
    }
  }
  return out
    .map((x, i) => ({ ...x, i }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .slice(0, 50)
    .map((x) => x.c);
}

/**
 * The source after choosing a suggestion: the word under the caret replaced, a function's parentheses added only when
 * none follow already.
 * @param {string} source
 * @param {CaretContext} ctx
 * @param {Completion} c
 * @returns {{ source: string, caret: number }}
 */
export function applyCompletion(source, ctx, c) {
  let insert = c.insert;
  let caret = c.caret;
  if (c.kind === "function" && source[ctx.to] === "(") {
    insert = insert.slice(0, -2);
    caret = insert.length + 1;
  }
  // A closing brace already there is not doubled; the caret goes past it.
  if (c.kind === "field" && insert.endsWith("}") && source[ctx.to] === "}") {
    insert = insert.slice(0, -1);
    caret = insert.length + 1;
  }
  return { source: source.slice(0, ctx.from) + insert + source.slice(ctx.to), caret: ctx.from + caret };
}

/**
 * The field a reference at the caret names, for the line under the editor ("cut_in: Cut In"), which stands in for a
 * hover on touch screens too. Null when the caret is not on a field.
 * @param {Schema} schema
 * @param {string} type
 * @param {string} source
 * @param {number} caret
 * @returns {{ field: Field, owner: string } | null}
 */
export function fieldAtCaret(schema, type, source, caret) {
  const ctx = caretContext(source, caret);
  if (!ctx || !ctx.word) return null;
  // A name followed by "(" is a function, not a field.
  if (/^\s*\(/.test(source.slice(ctx.to))) return null;
  const owner = pathTarget(schema, type, ctx.path);
  if (!owner) return null;
  const key = ctx.word;
  const field = schema.entityTypes.find((t) => t.key === owner)?.fields.find((f) => f.key === key);
  return field ? { field, owner } : null;
}

// --- Reference ------------------------------------------------------------------------------------------------------

/**
 * @typedef {{ name: string, signature: string, example: string }} FunctionDoc
 *   The description is the i18n key `formulaRef.fn.<name>`.
 * @typedef {{ group: string, functions: FunctionDoc[] }} FunctionGroup
 *   The group's title is the i18n key `formulaRef.group.<group>`.
 */

/** Every function of the language, grouped as in ADR-0093; a test keeps it equal to the shared FUNCTION_NAMES. */
/** @type {FunctionGroup[]} */
export const FUNCTION_REFERENCE = [
  {
    group: "logic",
    functions: [
      { name: "if", signature: "if(condition, then, else)", example: 'if(logged > bid, "over", "ok")' },
      { name: "coalesce", signature: "coalesce(a, b, …)", example: "coalesce(cut_out, 0)" },
      { name: "isblank", signature: "isblank(value)", example: "isblank(due_date)" },
    ],
  },
  {
    group: "numbers",
    functions: [
      { name: "round", signature: "round(number, digits?)", example: "round(bid / 8, 1)" },
      { name: "floor", signature: "floor(number)", example: "floor(duration / 60)" },
      { name: "ceil", signature: "ceil(number)", example: "ceil(frames / 24)" },
      { name: "abs", signature: "abs(number)", example: "abs(bid - logged)" },
      { name: "min", signature: "min(a, b, …)", example: "min(bid, 40)" },
      { name: "max", signature: "max(a, b, …)", example: "max(bid - logged, 0)" },
    ],
  },
  {
    group: "text",
    functions: [
      { name: "len", signature: "len(text)", example: "len(code)" },
      { name: "left", signature: "left(text, count)", example: "left(code, 3)" },
      { name: "right", signature: "right(text, count)", example: "right(code, 4)" },
      { name: "contains", signature: "contains(text, part)", example: 'contains(code, "fx")' },
      { name: "text", signature: "text(number, digits)", example: 'text(bid, 1) & " h"' },
    ],
  },
  {
    group: "dates",
    functions: [
      { name: "today", signature: "today()", example: "days_between(today(), due_date)" },
      { name: "date", signature: 'date("YYYY-MM-DD")', example: 'date("2026-12-24")' },
      { name: "days_between", signature: "days_between(from, to)", example: "days_between(start, due_date)" },
      { name: "add_days", signature: "add_days(date, days)", example: "add_days(start, 5)" },
      { name: "year", signature: "year(date)", example: "year(due_date)" },
      { name: "month", signature: "month(date)", example: "month(due_date)" },
      { name: "day", signature: "day(date)", example: "day(due_date)" },
      { name: "seconds_between", signature: "seconds_between(from, to)", example: "seconds_between(created_at, updated_at)" },
    ],
  },
  {
    group: "lists",
    functions: [
      { name: "count", signature: "count(list)", example: "count(tags)" },
      { name: "has", signature: "has(list, value)", example: 'has(tags, "hero")' },
    ],
  },
];

/** The language's operators, for the reference panel; `formulaRef.op.<key>` describes each. */
export const OPERATOR_REFERENCE = [
  { key: "arith", text: "+  -  *  /" },
  { key: "concat", text: "&" },
  { key: "compare", text: "=  !=  <  <=  >  >=" },
  { key: "logic", text: "and  or  not" },
  { key: "path", text: "link_key.field_key" },
];

export { FUNCTION_NAMES };

// --- Preview --------------------------------------------------------------------------------------------------------

/**
 * @typedef {{ type: string, formula: string, field?: string, fieldType?: string, decimals?: number, timeZone?: string }} PreviewInput
 * @typedef {{ ok: boolean, resultType: string | null, allowedTypes: string[], errors: FormulaError[],
 *   values: { id: number, display: string | null, value: unknown }[] }} PreviewResult
 * @typedef {{ status: "idle" | "invalid" | "checking" | "ready" | "failed", result: PreviewResult | null,
 *   showChecking: boolean, error: unknown }} PreviewState
 *   `idle`: nothing asked yet (an empty formula); `invalid`: the browser check failed, so nothing is asked;
 *   `checking`: a request is due or under way, `result` the last answer kept on screen, `showChecking` once the wait
 *   passed the no-flicker time; `ready`: the latest answer; `failed`: the latest request failed, `result` the last
 *   answer, shown greyed, `error` why.
 */

/** Wait after the last keystroke before asking the server (ADR-0093: about 300 ms). */
export const PREVIEW_DEBOUNCE_MS = 300;
/** A wait shorter than this shows no "Checking…" (docs/ui-states.md rule 9). */
export const PREVIEW_QUIET_MS = 300;

/**
 * The live preview: asks the server for a formula's values after the typing pauses, keeps only the latest answer
 * (an older request answering late is dropped), and tells the view each state.
 * @param {{ request: (input: PreviewInput) => Promise<PreviewResult>, onChange: (state: PreviewState) => void,
 *   debounceMs?: number, quietMs?: number,
 *   timers?: { set: (fn: () => void, ms: number) => unknown, clear: (id: unknown) => void } }} o
 */
export function createPreview(o) {
  const timers = o.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(/** @type {any} */ (id)) };
  const debounceMs = o.debounceMs ?? PREVIEW_DEBOUNCE_MS;
  const quietMs = o.quietMs ?? PREVIEW_QUIET_MS;
  /** @type {PreviewState} */
  let state = { status: "idle", result: null, showChecking: false, error: null };
  /** @type {unknown} */
  let due = null;
  /** @type {unknown} */
  let quiet = null;
  let seq = 0;
  /** @type {PreviewInput | null} */
  let last = null;
  let closed = false;
  const set = (/** @type {Partial<PreviewState>} */ next) => {
    if (closed) return;
    state = { ...state, ...next };
    o.onChange(state);
  };
  const stopTimers = () => {
    if (due !== null) timers.clear(due);
    if (quiet !== null) timers.clear(quiet);
    due = quiet = null;
  };
  const run = (/** @type {PreviewInput} */ input) => {
    due = null;
    const mine = ++seq;
    o.request(input).then(
      (result) => {
        if (mine !== seq) return;
        if (quiet !== null) timers.clear(quiet);
        quiet = null;
        set({ status: "ready", result, showChecking: false, error: null });
      },
      (error) => {
        if (mine !== seq) return;
        if (quiet !== null) timers.clear(quiet);
        quiet = null;
        set({ status: "failed", showChecking: false, error });
      },
    );
  };
  return {
    get state() {
      return state;
    },
    /**
     * A new formula (or format): null when the browser check failed or the formula is empty.
     * @param {PreviewInput | null} input
     * @param {{ invalid?: boolean }} [opts] `invalid`: the formula has errors (else empty)
     */
    update(input, opts = {}) {
      stopTimers();
      seq++;
      last = input;
      if (!input) {
        set({ status: opts.invalid ? "invalid" : "idle", showChecking: false, error: null });
        return;
      }
      set({ status: "checking", showChecking: false, error: null });
      due = timers.set(() => run(input), debounceMs);
      quiet = timers.set(() => {
        quiet = null;
        if (state.status === "checking") set({ showChecking: true });
      }, quietMs + debounceMs);
    },
    /** Asks again for the latest formula at once (the Retry button). */
    retry() {
      if (!last) return;
      stopTimers();
      const input = last;
      set({ status: "checking", showChecking: true, error: null });
      run(input);
    },
    close() {
      stopTimers();
      seq++;
      closed = true;
    },
  };
}

// --- Format ---------------------------------------------------------------------------------------------------------

/**
 * @typedef {{ type: string, decimals?: number, currency?: string, fps?: number }} FormulaFormat
 *   The field type a formula field takes (one its result allows) and the display settings that type has.
 * @typedef {{ key: "decimals" | "currency" | "fps", kind: "number" | "text", label: string, min?: number, max?: number,
 *   step?: string, placeholder?: string, hint?: string }} FormatInput
 */

/**
 * The display settings each field type takes as a formula field (the server's `formulaSettings`).
 * @param {string} type
 * @returns {FormatInput[]}
 */
export function formatInputs(type) {
  const decimals = /** @type {FormatInput} */ ({ key: "decimals", kind: "number", label: "admin.decimals", min: 0, max: 10, placeholder: "formulaEditor.decimalsAny" });
  switch (type) {
    case "number":
      return [decimals];
    case "currency":
      return [{ key: "currency", kind: "text", label: "admin.currency", hint: "formulaEditor.currencyHint" }, decimals];
    case "timecode":
      return [{ key: "fps", kind: "number", label: "admin.fps", min: 1, max: 240, step: "any" }];
    default:
      return [];
  }
}

/**
 * The settings a type starts with when picked, where it needs one (as a new stored field of that type does).
 * @param {string} type
 * @returns {FormulaFormat}
 */
export function formatDefaults(type) {
  if (type === "currency") return { type, currency: "USD", decimals: 2 };
  if (type === "timecode") return { type, fps: 24 };
  return { type };
}

/**
 * A formula field's current format.
 * @param {Field} field
 * @returns {FormulaFormat}
 */
export function formatFrom(field) {
  const s = field.settings ?? {};
  return {
    type: field.type,
    ...(typeof s.decimals === "number" ? { decimals: s.decimals } : {}),
    ...(typeof s.currency === "string" ? { currency: s.currency } : {}),
    ...(typeof s.fps === "number" ? { fps: s.fps } : {}),
  };
}

/**
 * @param {FormulaFormat} a
 * @param {FormulaFormat} b
 */
export function sameFormat(a, b) {
  return a.type === b.type && a.decimals === b.decimals && a.currency === b.currency && a.fps === b.fps;
}

/**
 * The preview's rows as text: the record's name (its display field, else its id) and the value formatted as the field
 * will show it.
 * @param {Schema} schema
 * @param {PreviewResult} result
 * @param {FormulaFormat} format
 * @returns {{ id: number, record: string, text: string, blank: boolean }[]}
 */
export function previewRows(schema, result, format) {
  // Settings still being typed (a currency code "E", decimals 200) are left out: Intl would refuse them.
  const { type, decimals, currency, fps } = format;
  const settings = {
    ...(typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 && decimals <= 10 ? { decimals } : {}),
    ...(typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? { currency } : {}),
    ...(typeof fps === "number" && fps > 0 && fps <= 240 ? { fps } : {}),
  };
  const field = /** @type {Field} */ ({ key: "", label: "", type, settings });
  return result.values.map((v) => {
    let text;
    try {
      text = formatValue(field, v.value);
    } catch {
      text = v.value === null || v.value === undefined ? "" : String(v.value);
    }
    return { id: v.id, record: v.display || `#${v.id}`, text, blank: text === "" };
  });
}

/**
 * The preview request for a checked formula shown in a format: the server rounds with the decimals only when they are
 * a whole number from 0 to 10 (settings still being typed are left out), in the browser's time zone for today().
 * @param {{ type: string, source: string, self?: string | null, format: FormulaFormat, timeZone?: string }} o
 * @returns {PreviewInput}
 */
export function previewInput(o) {
  const d = o.format.decimals;
  return {
    type: o.type,
    formula: o.source,
    ...(o.self ? { field: o.self } : {}),
    fieldType: o.format.type,
    ...(typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 10 ? { decimals: d } : {}),
    timeZone: o.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

/**
 * How an automation formula's values are previewed (ADR-0093, step 5): as the target field shows them when the result
 * can be a field of its type (a number into a currency field, with its currency and decimals), else as the result's
 * first field type (text into a choice field shows the key written).
 * @param {Field} target the field the rule writes
 * @param {readonly string[]} allowedTypes the field types the formula's result allows
 * @returns {FormulaFormat}
 */
export function targetFormat(target, allowedTypes) {
  if (!allowedTypes.includes(target.type)) return { type: allowedTypes[0] ?? "text" };
  return formatFrom(target);
}
