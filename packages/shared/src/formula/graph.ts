// Formulas that read other formulas (ADR-0093): expansion, the depth and size limits, cycles, and the
// classification step 3 needs (what a formula reads, which types its paths reach, row-local or not).

import type { Checked, CheckedFormula } from "./check.ts";
import { formulaError, type FormulaError } from "./messages.ts";

/** Formulas may read formula fields this many levels deep. */
export const FORMULA_NESTING = 5;
/** Parts of a formula with every formula it reads expanded in place. */
export const FORMULA_EXPANDED_NODES = 2000;

/**
 * Looks up a field: the checked formula of a formula field, null for a formula field whose source no longer checks,
 * undefined for any other field.
 */
export type FormulaLookup = (owner: string, key: string) => CheckedFormula | null | undefined;

export interface FormulaInfo {
  /** Every field read, nested formulas expanded (a nested formula is listed itself too), without duplicates. */
  reads: Array<{ type: string; field: string }>;
  /** Types the paths reach, nested formulas included. */
  hops: string[];
  /** Uses today(), itself or through a nested formula. */
  volatile: boolean;
  /** Reads only the record's own stored fields (directly or through nested formulas) and is not volatile. */
  local: boolean;
  /** Parts with nested formulas expanded. */
  nodes: number;
}

export type AnalyzeResult = { ok: true; info: FormulaInfo } | { ok: false; errors: FormulaError[] };

/**
 * Expands a checked formula of a field `self` (null while the field does not exist yet) on records of `owner`, and
 * checks what only the schema's other formulas can break: a cycle back to `self`, nesting deeper than
 * FORMULA_NESTING, more than FORMULA_EXPANDED_NODES parts, a nested formula that no longer checks. Errors sit on the
 * reference in `formula` that leads to the problem.
 */
export function analyzeFormula(formula: CheckedFormula, owner: string, self: { type: string; key: string } | null, lookup: FormulaLookup): AnalyzeResult {
  const reads = new Map<string, { type: string; field: string }>();
  const hops = new Set<string>();
  let volatile = false;
  let local = true;
  const selfId = self ? `${self.type}.${self.key}` : null;

  type Problem = { code: "cycle"; chain: string[] } | { code: "deep" } | { code: "broken"; field: string };
  /** Visits a formula; returns its expanded node count, or a problem. */
  const visit = (f: CheckedFormula, stack: string[]): number | Problem => {
    if (f.volatile) volatile = true;
    let nodes = 0;
    let problem: Problem | null = null;
    walk(f.expr, (e) => {
      nodes++;
      if (problem || e.kind !== "ref") return;
      for (const s of e.steps) {
        reads.set(`${s.from}.${s.field.key}`, { type: s.from, field: s.field.key });
        hops.add(s.to);
        local = false;
      }
      reads.set(`${e.owner}.${e.field.key}`, { type: e.owner, field: e.field.key });
      const nested = lookup(e.owner, e.field.key);
      if (nested === undefined) {
        // A query field (ADR-0070): computed from linked records, never row-local.
        if (e.field.computed) local = false;
        return;
      }
      const id = `${e.owner}.${e.field.key}`;
      if (id === selfId || stack.includes(id)) return void (problem = { code: "cycle", chain: [...stack, id] });
      if (nested === null) return void (problem = { code: "broken", field: e.field.key });
      if (stack.length > FORMULA_NESTING) return void (problem = { code: "deep" });
      const n = visit(nested, [...stack, id]);
      if (typeof n !== "number") return void (problem = n);
      nodes += n - 1;
    });
    return problem ?? nodes;
  };

  const errors: FormulaError[] = [];
  let total = 0;
  const top = selfId ?? `${owner}.?`;
  walk(formula.expr, (e) => {
    total++;
    if (e.kind !== "ref") return;
    // Each top-level reference is visited alone, so its error sits on it.
    const one: CheckedFormula = { ...formula, expr: e, volatile: false };
    const n = visit(one, [top]);
    if (typeof n === "number") return void (total += n - 1);
    if (n.code === "cycle") errors.push(formulaError(e.at, e.length, "formula.error.cycle", { chain: n.chain.map((x) => x.split(".")[1]).join(" → ") }));
    else if (n.code === "deep") errors.push(formulaError(e.at, e.length, "formula.error.nestedTooDeep", { max: FORMULA_NESTING }));
    else errors.push(formulaError(e.at, e.length, "formula.error.brokenFormula", { field: n.field }));
  });
  if (formula.volatile) volatile = true;
  if (!errors.length && total > FORMULA_EXPANDED_NODES) errors.push(formulaError(0, 0, "formula.error.expandedTooLarge", { max: FORMULA_EXPANDED_NODES }));
  if (errors.length) return { ok: false, errors };
  return { ok: true, info: { reads: [...reads.values()], hops: [...hops], volatile, local: local && !volatile, nodes: total } };
}

/** Calls `fn` on every node of a checked tree. */
function walk(e: Checked, fn: (e: Checked) => void): void {
  fn(e);
  switch (e.kind) {
    case "negate":
    case "not":
      return walk(e.arg, fn);
    case "arith":
    case "concat":
    case "compare":
    case "logic":
      walk(e.left, fn);
      return walk(e.right, fn);
    case "call":
      for (const a of e.args) walk(a, fn);
  }
}
