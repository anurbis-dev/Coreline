// Shared formula cases (ADR-0093). The JavaScript evaluator (packages/shared tests) and the SQL compiler (server
// tests, against PostgreSQL) must both give exactly `expect` for every case, after `formulaValue`. A case that cannot
// be made to agree means the function or operator is dropped, not that the two sides may differ.

import type { EntityRecord, FieldDef, Schema } from "../schema.ts";
import { CASE_RECORDS, CASE_SCHEMA } from "../filter/cases.ts";
import type { FormulaErrorCode } from "./messages.ts";

/** The filter cases' schema and records (ADR-0006), with fields that the filter cases do not need. */
const EXTRA_FIELDS: Readonly<Record<string, readonly FieldDef[]>> = {
  task: [
    { key: "logged", type: "duration" },
    { key: "ratio", type: "number" },
    { key: "code", type: "text" },
    { key: "stage", type: "enum", values: ["anim", "comp", "fx"] },
    { key: "kinds", type: "multi_enum", values: ["a", "b", "c"] },
    { key: "finished_at", type: "datetime" },
    { key: "attachment", type: "file" },
  ],
  shot: [{ key: "cut_out", type: "number" }],
};
/** The status list of tasks, so a literal can be checked against it. */
const STATUS_VALUES = ["wtg", "ip", "rev", "fin"];

export const FORMULA_SCHEMA: Schema = Object.fromEntries(
  Object.entries(CASE_SCHEMA).map(([key, def]) => [
    key,
    {
      ...def,
      fields: [...def.fields.map((f) => (key === "task" && f.key === "status" ? { ...f, values: STATUS_VALUES } : f)), ...(EXTRA_FIELDS[key] ?? [])],
    },
  ]),
);

const EXTRA_VALUES: Readonly<Record<string, Record<string, unknown>>> = {
  "task:1": { logged: 3600, ratio: 0.1, code: "A", stage: "anim", kinds: ["a", "b"], finished_at: "2026-10-21T09:00:00.000001Z", attachment: { id: 5, name: "a.png" } },
  "task:2": { logged: 5400.5, ratio: 0.2, code: "", stage: "comp", kinds: [], finished_at: "2026-10-26T00:00:00Z", attachment: null },
  "task:3": { logged: null, ratio: 1e-200, code: "Ёлка", stage: "fx", kinds: ["c"], finished_at: "2026-10-20T09:00Z" },
  "task:4": { logged: 0, ratio: -2.5, code: "😀x", stage: null },
  "task:5": { logged: 1e14, ratio: 2.675, code: null },
  "task:6": { logged: -7.25, ratio: 1.005, code: 'a"b' },
  "shot:1": { cut_out: 1100 },
  "shot:2": { cut_out: 1050 },
};

export const FORMULA_RECORDS: readonly EntityRecord[] = CASE_RECORDS.map((r) => {
  const extra = EXTRA_VALUES[`${r.type}:${r.id}`];
  return extra ? { ...r, fields: { ...r.fields, ...extra } } : r;
});

/** today() in the cases. */
export const FORMULA_TODAY = "2026-10-28";

export interface FormulaCase {
  name: string;
  formula: string;
  /** The formula field the value is served for (its type and decimals); default: the result type's first field type. */
  field?: Pick<FieldDef, "type" | "decimals">;
  /** Values for tasks 1 to 7, after formulaValue. */
  expect: readonly unknown[];
}

const N = null;

export const FORMULA_CASES: readonly FormulaCase[] = [
  // Arithmetic and the number domain
  { name: "add", formula: "bid + 1", expect: [4, 2.5, 6, 1, N, N, N] },
  { name: "subtract fields", formula: "bid - logged", expect: [-3597, -5399, N, 0, N, N, N] },
  { name: "multiply and divide", formula: "bid * 2 / 4", expect: [1.5, 0.75, 2.5, 0, N, N, N] },
  { name: "division by zero is null", formula: "1 / bid", expect: [1 / 3, 1 / 1.5, 0.2, N, N, N, N] },
  { name: "dividing by a zero literal", formula: "bid / 0", expect: [N, N, N, N, N, N, N] },
  { name: "negation never gives -0", formula: "-bid", expect: [-3, -1.5, -5, 0, N, N, N] },
  { name: "double negation", formula: "- -bid", expect: [3, 1.5, 5, 0, N, N, N] },
  { name: "float sums keep their bits", formula: "ratio + 0.2", expect: [0.1 + 0.2, 0.4, 0.2, -2.5 + 0.2, 2.675 + 0.2, 1.005 + 0.2, N] },
  { name: "tiny stored numbers count as 0", formula: "ratio * 1", expect: [0.1, 0.2, 0, -2.5, 2.675, 1.005, N] },
  { name: "overflow is null", formula: "logged * logged", expect: [12960000, 29165400.25, N, 0, N, 52.5625, N] },
  { name: "the domain ends below 10^15", formula: "logged * 10", expect: [36000, 54005, N, 0, N, -72.5, N] },
  { name: "underflow is 0", formula: `ratio${" / 100000000000000".repeat(11)}`, expect: [0, 0, 0, 0, 0, 0, N] },
  { name: "small numbers keep their bits", formula: "ratio / 100000000000000 / 100000000000000 / 100000000000000", expect: [0.1 / 1e14 / 1e14 / 1e14, 0.2 / 1e14 / 1e14 / 1e14, 0, -2.5 / 1e14 / 1e14 / 1e14, 2.675 / 1e14 / 1e14 / 1e14, 1.005 / 1e14 / 1e14 / 1e14, N] },
  { name: "precedence of arithmetic", formula: "1 + 2 * 3 - 4 / 2", expect: [5, 5, 5, 5, 5, 5, 5] },
  { name: "unary minus binds tighter than *", formula: "-2 * -3", expect: [6, 6, 6, 6, 6, 6, 6] },
  { name: "parentheses", formula: "(1 + 2) * 3", expect: [9, 9, 9, 9, 9, 9, 9] },
  // Number functions
  { name: "round to 2 digits", formula: "round(ratio, 2)", expect: [0.1, 0.2, 0, -2.5, 2.68, 1, N] },
  { name: "round half away from zero", formula: "round(ratio)", expect: [0, 0, 0, -3, 3, 1, N] },
  { name: "round of a negative half", formula: "round(-bid / 2)", expect: [-2, -1, -3, 0, N, N, N] },
  { name: "round digits clamp and truncate", formula: "round(1 / 3, 12.9) * 3", expect: Array(7).fill(0.3333333333 * 3) },
  { name: "round of a nested expression", formula: "round(round(bid / 7, 3) * 100, 1)", expect: [42.9, 21.4, 71.4, 0, N, N, N] },
  { name: "floor", formula: "floor(ratio)", expect: [0, 0, 0, -3, 2, 1, N] },
  { name: "ceil", formula: "ceil(ratio)", expect: [1, 1, 0, -2, 3, 2, N] },
  { name: "abs", formula: "abs(logged)", expect: [3600, 5400.5, N, 0, 1e14, 7.25, N] },
  { name: "min skips nulls", formula: "min(bid, 2)", expect: [2, 1.5, 2, 0, 2, 2, 2] },
  { name: "max of nulls is null", formula: "max(bid, logged)", expect: [3600, 5400.5, 5, 0, 1e14, -7.25, N] },
  { name: "min of dates", formula: 'min(due, date("2026-11-10"))', expect: ["2026-11-01", "2026-11-10", "2026-10-01", "2026-11-10", "2026-11-10", "2026-11-10", "2026-11-10"] },
  { name: "max of date-times", formula: "max(started_at, finished_at)", expect: ["2026-10-21T09:00:00.000001Z", "2026-10-26T00:00:00Z", "2026-10-20T09:00:00Z", N, N, N, N] },
  // Rounding to the field's decimals
  { name: "decimals of the field", formula: "bid / 3", field: { type: "number", decimals: 2 }, expect: [1, 0.5, 1.67, 0, N, N, N] },
  { name: "decimals round half away from zero", formula: "-bid / 4", field: { type: "number", decimals: 1 }, expect: [-0.8, -0.4, -1.3, 0, N, N, N] },
  { name: "whole numbers", formula: "logged / 60", field: { type: "duration", decimals: 0 }, expect: [60, 90, N, 0, 1666666666667, 0, N] },
  // Logic
  { name: "if takes else on a null condition", formula: 'if(bid > 2, "big", "small")', expect: ["big", "small", "big", "small", "small", "small", "small"] },
  { name: "if with a null branch", formula: "if(approved, bid, null)", expect: [N, 1.5, 5, N, N, N, N] },
  { name: "coalesce", formula: "coalesce(bid, logged, 0)", expect: [3, 1.5, 5, 0, 1e14, -7.25, 0] },
  { name: "coalesce keeps empty text", formula: 'coalesce(code, "none")', expect: ["A", N, "Ёлка", "😀x", "none", 'a"b', "none"] },
  { name: "false and null is false", formula: "approved and bid > 2", expect: [false, false, true, false, false, false, false] },
  { name: "true or null is true", formula: "bid > 2 or approved", expect: [true, true, true, false, N, N, N] },
  { name: "null spreads through and", formula: "bid > 2 and not approved", expect: [true, false, false, false, N, N, N] },
  { name: "not of null is null", formula: "not (bid > 2)", expect: [false, true, false, true, N, N, N] },
  { name: "not binds looser than comparisons", formula: "not bid = 3", expect: [false, true, true, true, N, N, N] },
  { name: "keywords ignore case", formula: "IF(bid > 2 AND TRUE, 1, 0)", expect: [1, 0, 1, 0, 0, 0, 0] },
  // Comparisons
  { name: "status is", formula: 'status = "ip"', expect: [true, false, false, true, N, false, false] },
  { name: "status is not", formula: 'status != "ip"', expect: [false, true, true, false, N, true, true] },
  { name: "checkbox equals", formula: "approved = true", expect: [false, true, true, false, false, false, false] },
  { name: "empty text equals empty text", formula: 'code = ""', expect: [false, true, false, false, N, false, N] },
  { name: "text equality is exact", formula: 'name = "anim sh010"', expect: [false, false, false, false, false, false, false] },
  { name: "numbers compare after the domain", formula: "ratio + 0.2 = 0.3", expect: [false, false, false, false, false, false, N] },
  { name: "dates order", formula: "due < today()", expect: [false, false, true, N, N, N, N] },
  { name: "date-times compare to the microsecond", formula: "started_at < finished_at", expect: [true, true, N, N, N, N, N] },
  { name: "date-times equal across formats", formula: 'finished_at = max(finished_at, started_at)', expect: [true, true, true, N, N, N, N] },
  { name: "choice of a list", formula: 'stage = "fx"', expect: [false, false, true, N, N, N, N] },
  // Text
  { name: "join with nulls as empty text", formula: 'name & " / " & status', expect: ["Anim sh010 / ip", "Comp sh010 / rev", "Anim sh020 / fin", "Model hero / ip", "model Ship / ", "Layout sh030 / wtg", "Orphan task / wtg"] },
  { name: "empty text is served as null", formula: 'code & ""', expect: ["A", N, "Ёлка", "😀x", N, 'a"b', N] },
  { name: "len counts code points", formula: "len(code)", expect: [1, 0, 4, 2, N, 3, N] },
  { name: "left", formula: "left(name, 4)", expect: ["Anim", "Comp", "Anim", "Mode", "mode", "Layo", "Orph"] },
  { name: "left truncates its count", formula: "left(name, 2.9)", expect: ["An", "Co", "An", "Mo", "mo", "La", "Or"] },
  { name: "left of a negative count is empty", formula: "left(code, -1) & \"|\"", expect: ["|", "|", "|", "|", "|", "|", "|"] },
  { name: "right", formula: "right(code, 1)", expect: ["A", N, "а", "x", N, "b", N] },
  { name: "right past the start", formula: "right(code, 10)", expect: ["A", N, "Ёлка", "😀x", N, 'a"b', N] },
  { name: "right of zero is empty", formula: "right(name, 0)", expect: [N, N, N, N, N, N, N] },
  { name: "contains ignores case", formula: 'contains(name, "MODEL")', expect: [false, false, false, true, true, false, false] },
  { name: "contains in Cyrillic", formula: 'contains(notes, "правки")', expect: [false, true, N, false, N, N, N] },
  { name: "contains treats % and _ literally", formula: 'contains(notes, "% done_")', expect: [false, false, N, true, N, N, N] },
  { name: "contains folds Greek and Cyrillic by one table", formula: 'contains("ΟΔΟΣ Ёлка", "οδοσ ёл") and contains("ὀδός", "ὀδόσ")', expect: Array(7).fill(true) },
  { name: "contains does not fold outside the table", formula: 'contains("İstanbul", "i") or contains("ǅ", "ǆ")', expect: Array(7).fill(false) },
  { name: "contains of an empty part", formula: 'contains(name, "")', expect: Array(7).fill(true) },
  { name: "contains of an expression", formula: "contains(name, left(code, 1))", expect: [true, true, false, false, N, true, N] },
  { name: "text of a number", formula: "text(bid, 2)", expect: ["3.00", "1.50", "5.00", "0.00", N, N, N] },
  { name: "text rounds half away from zero", formula: "text(ratio, 1)", expect: ["0.1", "0.2", "0.0", "-2.5", "2.7", "1.0", N] },
  { name: "text has no minus for zero", formula: "text(-ratio / 100, 2)", expect: ["0.00", "0.00", "0.00", "0.03", "-0.03", "-0.01", N] },
  { name: "text of whole numbers", formula: "text(logged, 0)", expect: ["3600", "5401", N, "0", "100000000000000", "-7", N] },
  { name: "text past 15 digits is null", formula: "text(logged, 10)", expect: ["3600.0000000000", "5400.5000000000", N, "0.0000000000", N, "-7.2500000000", N] },
  { name: "text joins", formula: 'name & ": " & text(bid, 1)', expect: ["Anim sh010: 3.0", "Comp sh010: 1.5", "Anim sh020: 5.0", "Model hero: 0.0", "model Ship: ", "Layout sh030: ", "Orphan task: "] },
  // Dates
  { name: "today", formula: "today()", expect: Array(7).fill(FORMULA_TODAY) },
  { name: "days between", formula: "days_between(today(), due)", expect: [4, 18, -27, N, N, N, N] },
  { name: "add days", formula: "add_days(due, 7)", expect: ["2026-11-08", "2026-11-22", "2026-10-08", N, N, N, N] },
  { name: "add days truncates", formula: "add_days(due, -bid)", expect: ["2026-10-29", "2026-11-14", "2026-09-26", N, N, N, N] },
  { name: "add days across a leap day", formula: 'add_days(date("2024-02-28"), 1)', expect: Array(7).fill("2024-02-29") },
  { name: "add days past year 9999 is null", formula: 'add_days(date("9999-12-31"), 1)', expect: Array(7).fill(N) },
  { name: "add days before year 1 is null", formula: 'add_days(date("0001-01-01"), -1)', expect: Array(7).fill(N) },
  { name: "add days of a huge count is null", formula: 'add_days(date("2026-01-01"), 900000000000000)', expect: Array(7).fill(N) },
  { name: "add days to the last day", formula: 'add_days(date("0001-01-01"), 3652058)', expect: Array(7).fill("9999-12-31") },
  { name: "year, month and day", formula: "year(due) * 10000 + month(due) * 100 + day(due)", expect: [20261101, 20261115, 20261001, N, N, N, N] },
  { name: "date literal compares", formula: 'due = date("2026-11-01")', expect: [true, false, false, N, N, N, N] },
  { name: "seconds between truncate toward zero", formula: "seconds_between(started_at, finished_at)", expect: [86400, 0, N, N, N, N, N] },
  { name: "seconds between backwards", formula: "seconds_between(finished_at, started_at)", expect: [-86400, 0, N, N, N, N, N] },
  { name: "date-time result is canonical", formula: "coalesce(finished_at, started_at)", expect: ["2026-10-21T09:00:00.000001Z", "2026-10-26T00:00:00Z", "2026-10-20T09:00:00Z", N, N, N, N] },
  // Lists, blanks and links
  { name: "count links", formula: "count(assignees)", expect: [1, 2, 1, 0, 0, 1, 0] },
  { name: "count tags", formula: "count(tags)", expect: [2, 1, 0, 0, 1, 0, 0] },
  { name: "has a tag", formula: 'has(tags, "urgent")', expect: [true, false, false, false, true, false, false] },
  { name: "has a choice", formula: 'has(kinds, "a")', expect: [true, false, false, false, false, false, false] },
  { name: "has of a null value is false", formula: "has(tags, code)", expect: [false, false, false, false, false, false, false] },
  { name: "isblank of text", formula: "isblank(notes)", expect: [false, false, true, false, true, true, true] },
  { name: "isblank of empty text", formula: "isblank(code)", expect: [false, true, false, false, true, false, true] },
  { name: "isblank of a list", formula: "isblank(assignees)", expect: [false, false, false, true, true, false, true] },
  { name: "isblank of a link", formula: "isblank(entity)", expect: [false, false, false, false, false, false, true] },
  { name: "isblank of a file", formula: "isblank(attachment)", expect: [false, true, true, true, true, true, true] },
  { name: "isblank of a path", formula: "isblank(entity:shot.cut_in)", expect: [false, false, false, true, true, true, true] },
  { name: "isblank of an expression", formula: "isblank(bid + 1)", expect: [false, false, false, false, true, true, true] },
  { name: "path through a link", formula: "entity:shot.cut_out - entity:shot.cut_in + 1", expect: [100, 100, 42, N, N, N, N] },
  { name: "path to a status", formula: 'entity:shot.status = "fin"', expect: [false, false, true, N, N, N, N] },
  { name: "two hops", formula: "entity:shot.project.name & \"/\" & name", expect: ["Moon/Anim sh010", "Moon/Comp sh010", "Moon/Anim sh020", "/Model hero", "/model Ship", "Moon/Layout sh030", "/Orphan task"] },
  { name: "path to another target", formula: "entity:asset.code", expect: [N, N, N, "hero", "Ship", N, N] },
  { name: "braced references", formula: "{bid} + {entity:shot.cut_in}", expect: [1004, 1002.5, 1014, N, N, N, N] },
];

export interface FormulaErrorCase {
  formula: string;
  code: FormulaErrorCode;
  at: number;
  length: number;
}

/** Static errors, with the place the editor underlines (checked in packages/shared). */
export const FORMULA_ERROR_CASES: readonly FormulaErrorCase[] = [
  { formula: "bid +", code: "formula.error.unexpectedEnd", at: 5, length: 0 },
  { formula: "bid + * 2", code: "formula.error.unexpectedToken", at: 6, length: 1 },
  { formula: "bid 2", code: "formula.error.unexpectedToken", at: 4, length: 1 },
  { formula: "(bid", code: "formula.error.expected", at: 4, length: 0 },
  { formula: '"abc', code: "formula.error.unterminatedString", at: 0, length: 4 },
  { formula: '"a\\n"', code: "formula.error.badEscape", at: 2, length: 2 },
  { formula: "1.5.2", code: "formula.error.badNumber", at: 0, length: 5 },
  { formula: "1e5", code: "formula.error.badNumber", at: 0, length: 3 },
  { formula: "bid * 1000000000000000", code: "formula.error.numberRange", at: 6, length: 16 },
  { formula: "@", code: "formula.error.unexpectedChar", at: 0, length: 1 },
  { formula: "1 < 2 < 3", code: "formula.error.chainedComparison", at: 6, length: 1 },
  { formula: "foo(1)", code: "formula.error.unknownFunction", at: 0, length: 3 },
  { formula: "round()", code: "formula.error.argCountRange", at: 0, length: 7 },
  { formula: "if(true, 1)", code: "formula.error.argCountExact", at: 0, length: 11 },
  { formula: "coalesce(1)", code: "formula.error.argCountMin", at: 0, length: 11 },
  { formula: "1 + nope", code: "formula.error.unknownField", at: 4, length: 4 },
  { formula: "{not}", code: "formula.error.unknownField", at: 1, length: 3 },
  { formula: "name.code", code: "formula.error.notALink", at: 0, length: 4 },
  { formula: "entity.cut_in", code: "formula.error.linkNeedsType", at: 0, length: 6 },
  { formula: "entity:person.name", code: "formula.error.linkTarget", at: 0, length: 13 },
  { formula: "bid:shot", code: "formula.error.typeHintLast", at: 0, length: 8 },
  { formula: "assignees + 1", code: "formula.error.listValue", at: 0, length: 9 },
  { formula: "entity", code: "formula.error.linkValue", at: 0, length: 6 },
  { formula: "attachment", code: "formula.error.fileValue", at: 0, length: 10 },
  { formula: '"a" + 1', code: "formula.error.operand", at: 0, length: 3 },
  { formula: "len(1)", code: "formula.error.argument", at: 4, length: 1 },
  { formula: 'if(true, 1, "a")', code: "formula.error.mixedTypes", at: 0, length: 16 },
  { formula: 'bid & "h"', code: "formula.error.concatNumber", at: 0, length: 3 },
  { formula: "bid = null", code: "formula.error.compareNull", at: 0, length: 10 },
  { formula: 'name < "b"', code: "formula.error.unordered", at: 0, length: 10 },
  { formula: "approved > false", code: "formula.error.unordered", at: 0, length: 16 },
  { formula: 'bid = "3"', code: "formula.error.mixedTypes", at: 0, length: 9 },
  { formula: 'status = "fni"', code: "formula.error.unknownChoice", at: 9, length: 5 },
  { formula: '"fni" != status', code: "formula.error.unknownChoice", at: 0, length: 5 },
  { formula: 'has(kinds, "z")', code: "formula.error.unknownChoice", at: 11, length: 3 },
  { formula: 'date("2026-02-30")', code: "formula.error.dateLiteral", at: 5, length: 12 },
  { formula: "date(due)", code: "formula.error.dateLiteral", at: 5, length: 3 },
  { formula: 'has(assignees, "x")', code: "formula.error.hasLinks", at: 4, length: 9 },
  { formula: "count(bid)", code: "formula.error.argument", at: 6, length: 3 },
  { formula: "null", code: "formula.error.resultNull", at: 0, length: 4 },
  { formula: 'min("a", "b")', code: "formula.error.unordered", at: 0, length: 13 },
  { formula: "year(started_at)", code: "formula.error.argument", at: 5, length: 10 },
];
