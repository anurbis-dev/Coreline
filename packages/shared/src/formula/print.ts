// Prints a formula tree back to source (ADR-0093): canonical spacing, parentheses and braces only where needed, so
// printing a parsed formula and parsing the result gives the same tree.

import { KEYWORDS, type BinaryOp, type FormulaNode, type PathSegment } from "./parse.ts";

const PRECEDENCE: Readonly<Record<BinaryOp, number>> = {
  or: 1,
  and: 2,
  "=": 4,
  "!=": 4,
  "<": 4,
  "<=": 4,
  ">": 4,
  ">=": 4,
  "&": 5,
  "+": 6,
  "-": 6,
  "*": 7,
  "/": 7,
};
const NOT = 3;
const UNARY_MINUS = 8;
const ATOM = 9;

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function printFormula(node: FormulaNode): string {
  return print(node).text;
}

function print(node: FormulaNode): { text: string; prec: number } {
  switch (node.kind) {
    case "number":
      return { text: numberLiteral(node.value), prec: ATOM };
    case "string":
      return { text: `"${node.value.replace(/[\\"]/g, (c) => `\\${c}`)}"`, prec: ATOM };
    case "boolean":
      return { text: String(node.value), prec: ATOM };
    case "null":
      return { text: "null", prec: ATOM };
    case "ref":
      return { text: refText(node.path), prec: ATOM };
    case "call":
      return { text: `${node.name}(${node.args.map((a) => print(a).text).join(", ")})`, prec: ATOM };
    case "unary": {
      if (node.op === "not") return { text: `not ${wrap(node.arg, NOT)}`, prec: NOT };
      return { text: `-${wrap(node.arg, UNARY_MINUS)}`, prec: UNARY_MINUS };
    }
    case "binary": {
      const p = PRECEDENCE[node.op];
      const cmp = p === 4;
      // Left-associative: the right side needs parentheses at equal precedence; comparisons do not chain at all.
      const left = wrap(node.left, cmp ? p + 1 : p);
      const right = wrap(node.right, p + 1);
      return { text: `${left} ${node.op} ${right}`, prec: p };
    }
  }
}

function wrap(node: FormulaNode, min: number): string {
  const { text, prec } = print(node);
  return prec < min ? `(${text})` : text;
}

function numberLiteral(n: number): string {
  if (Number.isInteger(n)) return BigInt(n).toString();
  // No exponent in the grammar: write the shortest exact decimal digits out.
  const s = String(n);
  if (!/e/i.test(s)) return s;
  const [mantissa = "", exp = "0"] = s.split(/e/i);
  const e = Number(exp);
  const digits = mantissa.replace(".", "");
  const point = (mantissa.indexOf(".") === -1 ? mantissa.length : mantissa.indexOf(".")) + e;
  return point <= 0 ? `0.${"0".repeat(-point)}${digits}` : `${digits.slice(0, point)}.${digits.slice(point)}`;
}

function refText(path: readonly PathSegment[]): string {
  const text = path.map((s) => (s.hint !== undefined ? `${s.key}:${s.hint}` : s.key)).join(".");
  const needsBraces = path.some((s) => !KEY_RE.test(s.key) || (s.hint !== undefined && !KEY_RE.test(s.hint))) || KEYWORDS.has(path[0]!.key.toLowerCase());
  return needsBraces ? `{${text}}` : text;
}
