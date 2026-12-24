// Formula language (ADR-0093): lexer and parser. The tree keeps each node's place in the source (`at`, `length`), so
// the type checker can point the admin editor at the exact characters of an error.

import { formulaError, type FormulaError } from "./messages.ts";

/** Limits checked on parse (ADR-0093). */
export const FORMULA_LIMITS = { length: 2000, nodes: 500, depth: 32, hops: 3 } as const;
/** Numbers in formulas stay below this magnitude (the number domain, see runtime.ts). */
export const NUMBER_LIMIT = 1e15;

export type BinaryOp = "or" | "and" | "=" | "!=" | "<" | "<=" | ">" | ">=" | "&" | "+" | "-" | "*" | "/";
export const COMPARISON_OPS: ReadonlySet<BinaryOp> = new Set(["=", "!=", "<", "<=", ">", ">="]);

/** One segment of a field path: a key, and on a link of several types the target type (`entity:shot`). */
export interface PathSegment {
  key: string;
  hint?: string;
  at: number;
  length: number;
}

interface Span {
  at: number;
  length: number;
}
export type FormulaNode = Span &
  (
    | { kind: "number"; value: number }
    | { kind: "string"; value: string }
    | { kind: "boolean"; value: boolean }
    | { kind: "null" }
    | { kind: "ref"; path: readonly PathSegment[]; braced: boolean }
    | { kind: "unary"; op: "-" | "not"; arg: FormulaNode }
    | { kind: "binary"; op: BinaryOp; left: FormulaNode; right: FormulaNode }
    | { kind: "call"; name: string; args: readonly FormulaNode[] }
  );

export type ParseResult = { ok: true; node: FormulaNode } | { ok: false; errors: FormulaError[] };

export const KEYWORDS: ReadonlySet<string> = new Set(["and", "or", "not", "true", "false", "null"]);

type TokenKind = "number" | "string" | "name" | "op" | "end";
interface Token extends Span {
  kind: TokenKind;
  text: string;
  value?: number | string;
}

const OPS = ["!=", "<=", ">=", "(", ")", ",", ".", ":", "{", "}", "+", "-", "*", "/", "&", "=", "<", ">"];

class ParseError extends Error {
  readonly error: FormulaError;
  constructor(error: FormulaError) {
    super(error.message);
    this.error = error;
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const fail = (at: number, length: number, code: Parameters<typeof formulaError>[2], params = {}) => {
    throw new ParseError(formulaError(at, length, code, params));
  };
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9]+(\.[0-9]*)?[A-Za-z0-9_.]*/.exec(source.slice(i))![0];
      if (!/^[0-9]+(\.[0-9]+)?$/.test(m)) fail(i, m.length, "formula.error.badNumber", { text: m });
      const value = Number(m);
      if (!(Math.abs(value) < 1e15)) fail(i, m.length, "formula.error.numberRange");
      tokens.push({ kind: "number", text: m, value, at: i, length: m.length });
      i += m.length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i))![0];
      tokens.push({ kind: "name", text: m, at: i, length: m.length });
      i += m.length;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let value = "";
      for (;;) {
        if (j >= source.length) fail(i, source.length - i, "formula.error.unterminatedString");
        const d = source[j]!;
        if (d === '"') break;
        if (d === "\\") {
          const e = source[j + 1];
          if (e !== '"' && e !== "\\") fail(j, e === undefined ? 1 : 2, "formula.error.badEscape");
          value += e;
          j += 2;
          continue;
        }
        value += d;
        j++;
      }
      tokens.push({ kind: "string", text: source.slice(i, j + 1), value, at: i, length: j + 1 - i });
      i = j + 1;
      continue;
    }
    const op = OPS.find((o) => source.startsWith(o, i));
    if (!op) {
      const ch = String.fromCodePoint(source.codePointAt(i)!);
      fail(i, ch.length, "formula.error.unexpectedChar", { char: ch });
    }
    tokens.push({ kind: "op", text: op!, at: i, length: op!.length });
    i += op!.length;
  }
  tokens.push({ kind: "end", text: "", at: source.length, length: 0 });
  return tokens;
}

/** Parses formula source to a tree, or the first syntax error with its position. */
export function parseFormula(source: string): ParseResult {
  if (source.length > FORMULA_LIMITS.length)
    return { ok: false, errors: [formulaError(FORMULA_LIMITS.length, source.length - FORMULA_LIMITS.length, "formula.error.tooLong", { max: FORMULA_LIMITS.length })] };
  try {
    const parser = new Parser(tokenize(source));
    const node = parser.parse();
    return { ok: true, node };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, errors: [e.error] };
    throw e;
  }
}

class Parser {
  private pos = 0;
  private nodes = 0;
  private depth = 0;
  private readonly tokens: Token[];
  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  parse(): FormulaNode {
    const node = this.expr();
    const t = this.peek();
    if (t.kind !== "end") this.unexpected(t);
    return node;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }
  private next(): Token {
    const t = this.peek();
    if (t.kind !== "end") this.pos++;
    return t;
  }
  private isOp(text: string, t = this.peek()): boolean {
    return t.kind === "op" && t.text === text;
  }
  private keyword(word: string): boolean {
    const t = this.peek();
    return t.kind === "name" && t.text.toLowerCase() === word;
  }
  private expect(text: string): Token {
    const t = this.peek();
    if (!this.isOp(text, t)) {
      if (t.kind === "end") throw new ParseError(formulaError(t.at, 0, "formula.error.expected", { token: text }));
      throw new ParseError(formulaError(t.at, t.length, "formula.error.expected", { token: text }));
    }
    return this.next();
  }
  private unexpected(t: Token): never {
    if (t.kind === "end") throw new ParseError(formulaError(t.at, 0, "formula.error.unexpectedEnd"));
    throw new ParseError(formulaError(t.at, t.length, "formula.error.unexpectedToken", { token: t.text }));
  }
  private make<N extends FormulaNode>(node: N): N {
    if (++this.nodes > FORMULA_LIMITS.nodes) throw new ParseError(formulaError(node.at, node.length, "formula.error.tooManyNodes", { max: FORMULA_LIMITS.nodes }));
    return node;
  }
  private enter(t: Token): void {
    if (++this.depth > FORMULA_LIMITS.depth) throw new ParseError(formulaError(t.at, t.length, "formula.error.tooDeep", { max: FORMULA_LIMITS.depth }));
  }
  private leave(): void {
    this.depth--;
  }
  private span(left: Span, right: Span): Span {
    return { at: left.at, length: right.at + right.length - left.at };
  }

  private expr(): FormulaNode {
    this.enter(this.peek());
    try {
      return this.or();
    } finally {
      this.leave();
    }
  }

  private binaryLeft(next: () => FormulaNode, match: () => BinaryOp | undefined): FormulaNode {
    let left = next();
    for (let op = match(); op; op = match()) {
      this.next();
      const right = next();
      left = this.make({ kind: "binary", op, left, right, ...this.span(left, right) });
    }
    return left;
  }

  private or(): FormulaNode {
    return this.binaryLeft(() => this.and(), () => (this.keyword("or") ? "or" : undefined));
  }
  private and(): FormulaNode {
    return this.binaryLeft(() => this.not(), () => (this.keyword("and") ? "and" : undefined));
  }
  private not(): FormulaNode {
    if (this.keyword("not")) {
      const t = this.next();
      this.enter(t);
      try {
        const arg = this.not();
        return this.make({ kind: "unary", op: "not", arg, ...this.span(t, arg) });
      } finally {
        this.leave();
      }
    }
    return this.cmp();
  }
  private cmpOp(): BinaryOp | undefined {
    const t = this.peek();
    return t.kind === "op" && COMPARISON_OPS.has(t.text as BinaryOp) ? (t.text as BinaryOp) : undefined;
  }
  private cmp(): FormulaNode {
    const left = this.concat();
    const op = this.cmpOp();
    if (!op) return left;
    this.next();
    const right = this.concat();
    const node = this.make({ kind: "binary", op, left, right, ...this.span(left, right) });
    const again = this.peek();
    if (this.cmpOp()) throw new ParseError(formulaError(again.at, again.length, "formula.error.chainedComparison"));
    return node;
  }
  private concat(): FormulaNode {
    return this.binaryLeft(() => this.add(), () => (this.isOp("&") ? "&" : undefined));
  }
  private add(): FormulaNode {
    return this.binaryLeft(() => this.mul(), () => (this.isOp("+") ? "+" : this.isOp("-") ? "-" : undefined));
  }
  private mul(): FormulaNode {
    return this.binaryLeft(() => this.unary(), () => (this.isOp("*") ? "*" : this.isOp("/") ? "/" : undefined));
  }
  private unary(): FormulaNode {
    if (this.isOp("-")) {
      const t = this.next();
      this.enter(t);
      try {
        const arg = this.unary();
        return this.make({ kind: "unary", op: "-", arg, ...this.span(t, arg) });
      } finally {
        this.leave();
      }
    }
    return this.primary();
  }

  private primary(): FormulaNode {
    const t = this.peek();
    if (t.kind === "number") {
      this.next();
      return this.make({ kind: "number", value: t.value as number, at: t.at, length: t.length });
    }
    if (t.kind === "string") {
      this.next();
      return this.make({ kind: "string", value: t.value as string, at: t.at, length: t.length });
    }
    if (this.isOp("(")) {
      this.next();
      const inner = this.expr();
      this.expect(")");
      return inner;
    }
    if (this.isOp("{")) {
      this.next();
      const path = this.path();
      const close = this.expect("}");
      return this.make({ kind: "ref", path, braced: true, ...this.span(t, close) });
    }
    if (t.kind === "name") {
      const lower = t.text.toLowerCase();
      if (lower === "true" || lower === "false") {
        this.next();
        return this.make({ kind: "boolean", value: lower === "true", at: t.at, length: t.length });
      }
      if (lower === "null") {
        this.next();
        return this.make({ kind: "null", at: t.at, length: t.length });
      }
      if (KEYWORDS.has(lower)) this.unexpected(t);
      if (this.isOp("(", this.peek(1))) return this.call();
      const path = this.path();
      const last = path[path.length - 1]!;
      return this.make({ kind: "ref", path, braced: false, ...this.span(t, last) });
    }
    return this.unexpected(t);
  }

  private call(): FormulaNode {
    const name = this.next();
    this.enter(name);
    try {
      this.expect("(");
      const args: FormulaNode[] = [];
      if (!this.isOp(")")) {
        for (;;) {
          args.push(this.expr());
          if (!this.isOp(",")) break;
          this.next();
        }
      }
      const close = this.expect(")");
      return this.make({ kind: "call", name: name.text.toLowerCase(), args, ...this.span(name, close) });
    } finally {
      this.leave();
    }
  }

  private path(): PathSegment[] {
    const path: PathSegment[] = [];
    for (;;) {
      const key = this.next();
      if (key.kind !== "name") this.unexpected(key);
      let segment: PathSegment = { key: key.text, at: key.at, length: key.length };
      if (this.isOp(":")) {
        this.next();
        const hint = this.next();
        if (hint.kind !== "name") this.unexpected(hint);
        segment = { key: key.text, hint: hint.text, ...this.span(key, hint) };
      }
      path.push(segment);
      if (!this.isOp(".")) return path;
      this.next();
    }
  }
}
