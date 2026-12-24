import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { EntityRecord, Schema } from "../schema.ts";
import {
  FIELD_TYPES_FOR_RESULT,
  FORMULA_CASES,
  FORMULA_ERROR_CASES,
  FORMULA_MESSAGES,
  FORMULA_RECORDS,
  FORMULA_SCHEMA,
  FORMULA_TODAY,
  canonicalDatetime,
  checkFormula,
  evaluateFormula,
  formulaValue,
  normalizeNumber,
  numberText,
  parseFormula,
  printFormula,
  roundHalfAway,
  type FormulaNode,
} from "./index.ts";
import { addDays, dateOfDay, dayNumber, LAST_DAY } from "./runtime.ts";

const byKey = new Map(FORMULA_RECORDS.map((r) => [`${r.type}:${r.id}`, r]));
const lookup = (type: string, id: number): EntityRecord | undefined => byKey.get(`${type}:${id}`);
const tasks = FORMULA_RECORDS.filter((r) => r.type === "task");

for (const c of FORMULA_CASES) {
  test(`shared formula case: ${c.name}`, () => {
    const checked = checkFormula(c.formula, FORMULA_SCHEMA, "task");
    assert.ok(checked.ok, JSON.stringify(!checked.ok && checked.errors));
    const field = c.field ?? { type: FIELD_TYPES_FOR_RESULT[checked.formula.type][0]! };
    const got = tasks.map((t) => formulaValue(field, evaluateFormula(checked.formula.expr, t, lookup, { today: FORMULA_TODAY })));
    assert.deepEqual(got, c.expect);
  });
}

test("formula case names are unique", () => {
  assert.equal(new Set(FORMULA_CASES.map((c) => c.name)).size, FORMULA_CASES.length);
});

for (const c of FORMULA_ERROR_CASES) {
  test(`formula error: ${c.formula}`, () => {
    const checked = checkFormula(c.formula, FORMULA_SCHEMA, "task");
    assert.equal(checked.ok, false);
    if (checked.ok) return;
    const e = checked.errors[0]!;
    assert.deepEqual({ code: e.code, at: e.at, length: e.length }, { code: c.code, at: c.at, length: c.length }, e.message);
    assert.ok(!e.message.includes("{"), e.message);
  });
}

test("one mistake gives one message, independent mistakes give one each", () => {
  const one = checkFormula('len(1) + "a"', FORMULA_SCHEMA, "task");
  assert.ok(!one.ok && one.errors.length === 1);
  const two = checkFormula('nope + "a" * 2', FORMULA_SCHEMA, "task");
  assert.ok(!two.ok);
  if (!two.ok) assert.deepEqual(two.errors.map((e) => e.code), ["formula.error.unknownField", "formula.error.operand"]);
});

test("limits: length, parts, nesting and hops", () => {
  const long = checkFormula(`1${" + 1".repeat(500)}`, FORMULA_SCHEMA, "task");
  assert.ok(!long.ok && long.errors[0]!.code === "formula.error.tooLong");
  const nodes = checkFormula(`1${"+1".repeat(300)}`, FORMULA_SCHEMA, "task");
  assert.ok(!nodes.ok && nodes.errors[0]!.code === "formula.error.tooManyNodes");
  const deep = checkFormula(`${"(".repeat(33)}1${")".repeat(33)}`, FORMULA_SCHEMA, "task");
  assert.ok(!deep.ok && deep.errors[0]!.code === "formula.error.tooDeep");
  assert.ok(checkFormula(`${"(".repeat(31)}1${")".repeat(31)}`, FORMULA_SCHEMA, "task").ok);
  const ifs = (n: number) => `${"if(approved, 1, ".repeat(n)}0${")".repeat(n)}`;
  assert.ok(checkFormula(ifs(31), FORMULA_SCHEMA, "task").ok, "31 nested calls");
  const tooMany = checkFormula(ifs(32), FORMULA_SCHEMA, "task");
  assert.ok(!tooMany.ok && tooMany.errors[0]!.code === "formula.error.tooDeep");
  assert.ok(checkFormula(`${"-".repeat(100)}1 = 1 and ${"not ".repeat(100)}true`, FORMULA_SCHEMA, "task").ok, "unary operators do not nest");
  const chain: Schema = { node: { key: "node", fields: [{ key: "up", type: "entity", targets: ["node"] }, { key: "n", type: "number" }] } };
  assert.ok(checkFormula("up.up.up.n", chain, "node").ok);
  const hops = checkFormula("up.up.up.up.n", chain, "node");
  assert.ok(!hops.ok);
  if (!hops.ok) assert.deepEqual([hops.errors[0]!.code, hops.errors[0]!.at], ["formula.error.tooManyHops", 9]);
});

test("the checked formula lists its references, choice literals and volatility", () => {
  const c = checkFormula('if(status = "ip" and entity:shot.cut_in > 0, days_between(today(), due), 0)', FORMULA_SCHEMA, "task");
  assert.ok(c.ok);
  if (!c.ok) return;
  assert.equal(c.formula.type, "number");
  assert.equal(c.formula.volatile, true);
  assert.deepEqual(c.formula.refs.map((r) => [r.steps.map((s) => `${s.field.key}:${s.to}`).join("."), r.owner, r.field.key]), [
    ["", "task", "status"],
    ["entity:shot", "shot", "cut_in"],
    ["", "task", "due"],
  ]);
  assert.deepEqual(c.formula.choices.map((x) => [x.field.key, x.value]), [["status", "ip"]]);
  const plain = checkFormula("bid + 1", FORMULA_SCHEMA, "task");
  assert.ok(plain.ok && !plain.formula.volatile);
});

test("field types allowed for each result type", () => {
  for (const [source, type] of [["bid", "number"], ["name", "text"], ["approved", "boolean"], ["due", "date"], ["started_at", "datetime"]] as const) {
    const c = checkFormula(source, FORMULA_SCHEMA, "task");
    assert.ok(c.ok && c.formula.type === type);
  }
  assert.deepEqual(FIELD_TYPES_FOR_RESULT.number, ["number", "percent", "currency", "duration", "timecode"]);
});

/** A tree without positions, to compare parses of differently spaced source. */
function shape(node: FormulaNode): unknown {
  const { at: _at, length: _length, ...rest } = node as FormulaNode & Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) {
    if (k === "braced") continue;
    if (k === "path") out[k] = (v as { key: string; hint?: string }[]).map((s) => [s.key, s.hint]);
    else if (Array.isArray(v)) out[k] = v.map((x) => shape(x as FormulaNode));
    else if (typeof v === "object" && v !== null) out[k] = shape(v as FormulaNode);
    else out[k] = v;
  }
  return out;
}

const PRINT_SOURCES = [
  ...FORMULA_CASES.map((c) => c.formula),
  "(1 - 2) - 3",
  "1 - (2 - 3)",
  "(a & b) & c",
  "a & (b & c)",
  "not (a and b)",
  "(not a) and b",
  "-(1 + 2)",
  "-(-1)",
  "(1 = 2) = true",
  "{not} + {and.x}",
  '"a \\" b \\\\ c"',
  "0.000001 * 123.5",
  "(a or b) and c",
];

test("printing a parsed formula gives the same tree, and printing is stable", () => {
  for (const source of PRINT_SOURCES) {
    const p = parseFormula(source);
    assert.ok(p.ok, source);
    if (!p.ok) continue;
    const printed = printFormula(p.node);
    const again = parseFormula(printed);
    assert.ok(again.ok, `${source} -> ${printed}`);
    if (!again.ok) continue;
    assert.deepEqual(shape(again.node), shape(p.node), `${source} -> ${printed}`);
    assert.equal(printFormula(again.node), printed);
  }
  const p = parseFormula("( bid+1 )*2 >= {entity:shot.cut_in}");
  assert.ok(p.ok && printFormula(p.node) === "(bid + 1) * 2 >= entity:shot.cut_in");
});

test("positions of nodes cover their source", () => {
  const p = parseFormula("round( bid / 3 , 2 ) + x.y:z.w");
  assert.ok(p.ok);
  if (!p.ok || p.node.kind !== "binary") return;
  assert.deepEqual([p.node.at, p.node.length], [0, 30]);
  assert.deepEqual([p.node.left.at, p.node.left.length], [0, 20]);
  assert.deepEqual([p.node.right.at, p.node.right.length], [23, 7]);
});

test("the number domain", () => {
  assert.equal(normalizeNumber(1e15), null);
  assert.equal(normalizeNumber(-1e15), null);
  assert.equal(normalizeNumber(999999999999999.9), 999999999999999.9);
  assert.equal(normalizeNumber(Number.NaN), null);
  assert.equal(normalizeNumber(Number.POSITIVE_INFINITY), null);
  assert.ok(Object.is(normalizeNumber(-0), 0));
  assert.equal(normalizeNumber(1e-151), 0);
  assert.equal(normalizeNumber(1e-130), 1e-130);
  assert.equal(normalizeNumber("1"), null);
  for (const x of [0.1, 0.30000000000000004, 1234567.891, 2.675, 1 / 3, 1e14 + 0.5]) assert.equal(normalizeNumber(x), x);
  assert.equal(roundHalfAway(-2.5, 0), -3);
  assert.equal(roundHalfAway(2.5, 0), 3);
  assert.equal(roundHalfAway(1.23456, 99), 1.23456);
  assert.equal(numberText(-0.004, 2), "0.00");
  assert.equal(numberText(12.345, 1), "12.3");
  assert.equal(numberText(5, -3), "5");
});

test("dates count days from 0001-01-01 without the Date object", () => {
  assert.equal(dayNumber("0001-01-01"), 0);
  assert.equal(dayNumber("9999-12-31"), LAST_DAY);
  assert.equal(dayNumber("0099-03-01"), dayNumber("0099-02-28")! + 1);
  assert.equal(dayNumber("2024-02-29"), dayNumber("2024-02-28")! + 1);
  assert.equal(dayNumber("2023-02-29"), null);
  assert.equal(dayNumber("0000-01-01"), null);
  assert.equal(dayNumber("2026-13-01"), null);
  assert.equal(dateOfDay(dayNumber("1970-01-01")!), "1970-01-01");
  for (let n = 0; n <= LAST_DAY; n += 997) assert.equal(dayNumber(dateOfDay(n)), n);
  // Against the Date object where it is right (years 100 and later).
  for (const d of ["0100-03-01", "1900-02-28", "2000-02-29", "2026-12-24"]) assert.equal(dayNumber(d)! - dayNumber("1970-01-01")!, Date.parse(d) / 86400000);
  assert.equal(addDays(0, -1), null);
  assert.equal(addDays(LAST_DAY, 1), null);
  assert.equal(addDays(0, 1e14), null);
});

test("date-times are canonical and compared to the microsecond", () => {
  assert.equal(canonicalDatetime("2026-10-20T09:00Z"), "2026-10-20T09:00:00Z");
  assert.equal(canonicalDatetime("2026-10-20T09:00:00.120000Z"), "2026-10-20T09:00:00.12Z");
  assert.equal(canonicalDatetime("2026-10-20T09:00:00.000001Z"), "2026-10-20T09:00:00.000001Z");
  assert.equal(canonicalDatetime("2026-10-20T24:00:00Z"), null);
  assert.equal(canonicalDatetime("2026-10-20T09:00:00+01:00"), null);
});

test("formulaValue rounds to the field's decimals and serves empty text as null", () => {
  assert.equal(formulaValue({ type: "number", decimals: 2 }, 1.005), 1);
  assert.equal(formulaValue({ type: "currency", decimals: 2 }, -2.675), -2.68);
  assert.equal(formulaValue({ type: "number" }, 1 / 3), 1 / 3);
  assert.equal(formulaValue({ type: "text" }, ""), null);
  assert.equal(formulaValue({ type: "date" }, "2026-02-30"), null);
  assert.equal(formulaValue({ type: "checkbox" }, false), false);
  assert.equal(formulaValue({ type: "number" }, 1e16), null);
});

test("the web client's English locale has every formula message", () => {
  const en = JSON.parse(readFileSync(new URL("../../../../apps/web/src/locales/en.json", import.meta.url), "utf8")) as Record<string, unknown>;
  for (const [key, text] of Object.entries(FORMULA_MESSAGES)) assert.equal(en[key], text, key);
});

test("formulas reading formulas: classification, cycles, depth and size (ADR-0093)", async () => {
  const { analyzeFormula, FORMULA_EXPANDED_NODES } = await import("./index.ts");
  // A small schema of its own: shot frames from cut_in and cut_out, task formulas over it.
  const schema: Schema = {
    shot: { key: "shot", fields: [{ key: "cut_in", type: "number" }, { key: "cut_out", type: "number" }, { key: "f0", type: "number", computed: true }, { key: "n", type: "number", computed: true }] },
    task: { key: "task", fields: [{ key: "bid", type: "number" }, { key: "due", type: "date" }, { key: "shot", type: "entity", targets: ["shot"] }, ...Array.from({ length: 8 }, (_, i) => ({ key: `f${i + 1}`, type: "number" as const, computed: true }))] },
  };
  const sources = new Map<string, string>([
    ["shot.f0", "cut_out - cut_in"],
    ["task.f1", "bid * 2"],
    ["task.f2", "f1 + 1"],
    ["task.f3", "shot.f0"],
    ["task.f4", "days_between(today(), due)"],
  ]);
  const check = (id: string) => {
    const [type, key] = id.split(".") as [string, string];
    const r = checkFormula(sources.get(id)!, schema, type);
    assert.ok(r.ok, id);
    return { type, key, formula: r.formula };
  };
  const lookup = (owner: string, key: string) => (sources.has(`${owner}.${key}`) ? check(`${owner}.${key}`).formula : undefined);
  const info = (id: string) => {
    const c = check(id);
    const a = analyzeFormula(c.formula, c.type, { type: c.type, key: c.key }, lookup);
    assert.ok(a.ok, id);
    return a.info;
  };
  assert.deepEqual([info("task.f1").local, info("task.f2").local, info("task.f3").local, info("task.f4").local], [true, true, false, false]);
  assert.deepEqual(info("task.f2").reads, [{ type: "task", field: "f1" }, { type: "task", field: "bid" }]);
  assert.deepEqual(info("task.f3").hops, ["shot"]);
  assert.ok(info("task.f3").reads.some((r) => r.type === "shot" && r.field === "cut_in"));
  assert.equal(info("task.f4").volatile, true);
  // A query field read makes a formula non-local.
  const q = checkFormula("n + 1", schema, "shot");
  assert.ok(q.ok);
  assert.equal((analyzeFormula(q.formula, "shot", null, () => undefined) as { ok: true; info: { local: boolean } }).info.local, false);
  // A cycle through f2 back to f1, reported on the reference and with the chain.
  const cyc = checkFormula("f2 * 2", schema, "task");
  assert.ok(cyc.ok);
  const a = analyzeFormula(cyc.formula, "task", { type: "task", key: "f1" }, lookup);
  assert.ok(!a.ok);
  assert.equal(a.errors[0]!.code, "formula.error.cycle");
  assert.deepEqual([a.errors[0]!.at, a.errors[0]!.length, a.errors[0]!.params.chain], [0, 2, "f1 → f2 → f1"]);
  // A nested formula that no longer checks.
  const broken = analyzeFormula(cyc.formula, "task", null, (o, k) => (k === "f2" ? null : undefined));
  assert.ok(!broken.ok && broken.errors[0]!.code === "formula.error.brokenFormula");
  // Depth: a chain of five nested formulas is allowed, a sixth is not.
  const chain = new Map<string, string>([["f1", "bid"], ["f2", "f1"], ["f3", "f2"], ["f4", "f3"], ["f5", "f4"], ["f6", "f5"]]);
  const chainLookup = (_o: string, k: string) => {
    const s = chain.get(k);
    if (s === undefined) return undefined;
    const r = checkFormula(s, schema, "task");
    return r.ok ? r.formula : null;
  };
  const top = (src: string) => {
    const r = checkFormula(src, schema, "task");
    assert.ok(r.ok);
    return analyzeFormula(r.formula, "task", { type: "task", key: "f7" }, chainLookup);
  };
  assert.equal(top("f5").ok, true);
  const deep = top("f6");
  assert.ok(!deep.ok && deep.errors[0]!.code === "formula.error.nestedTooDeep");
  // Size: nested parts count where they are read.
  const big = Array.from({ length: 120 }, () => "bid").join(" + ");
  const wide = new Map<string, string>([["f1", big], ["f2", Array.from({ length: 20 }, () => "f1").join(" + ")]]);
  const wideLookup = (_o: string, k: string) => {
    const s = wide.get(k);
    if (s === undefined) return undefined;
    const r = checkFormula(s, schema, "task");
    return r.ok ? r.formula : null;
  };
  const r = checkFormula("f2", schema, "task");
  assert.ok(r.ok);
  const sized = analyzeFormula(r.formula, "task", null, wideLookup);
  assert.ok(!sized.ok && sized.errors[0]!.code === "formula.error.expandedTooLarge" && sized.errors[0]!.params.max === FORMULA_EXPANDED_NODES);
});

test("a computed link (ADR-0097) is tested with isblank but is no path hop", () => {
  const schema: Schema = {
    shot: { key: "shot", fields: [{ key: "latest", type: "entity", targets: ["version"], computed: true }] },
    version: { key: "version", fields: [{ key: "code", type: "text" }] },
  };
  assert.ok(checkFormula("isblank({latest})", schema, "shot").ok);
  const hop = checkFormula("{latest.code}", schema, "shot");
  assert.ok(!hop.ok);
  assert.equal(hop.errors[0]!.code, "formula.error.computedLink");
});
