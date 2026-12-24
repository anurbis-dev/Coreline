// English texts of formula errors (ADR-0093). The code is the i18n key; the web client's locale files hold the same
// keys (a test keeps apps/web/src/locales/en.json equal to this table), the API returns this English text beside it.

export const FORMULA_MESSAGES = {
  "formula.error.tooLong": "A formula can be at most {max} characters long.",
  "formula.error.tooManyNodes": "A formula can have at most {max} parts.",
  "formula.error.tooDeep": "A formula can nest at most {max} levels deep.",
  "formula.error.unexpectedChar": "Unexpected character “{char}”.",
  "formula.error.unexpectedToken": "Unexpected “{token}”.",
  "formula.error.unexpectedEnd": "The formula ends too early.",
  "formula.error.expected": "Expected “{token}”.",
  "formula.error.unterminatedString": "Text is missing its closing quote.",
  "formula.error.badEscape": "Inside text, a backslash can only come before \" or \\.",
  "formula.error.badNumber": "“{text}” is not a number: write digits, with an optional decimal point followed by digits.",
  "formula.error.numberRange": "Numbers must be less than 1,000,000,000,000,000 in size.",
  "formula.error.chainedComparison": "Comparisons cannot be chained: join them with “and”.",
  "formula.error.unknownFunction": "There is no function “{name}”.",
  "formula.error.argCountExact": "{name}() takes {count} arguments.",
  "formula.error.argCountRange": "{name}() takes {min} to {max} arguments.",
  "formula.error.argCountMin": "{name}() takes at least {min} arguments.",
  "formula.error.unknownField": "“{type}” has no field “{field}”.",
  "formula.error.notALink": "“{field}” is not a single link, so the path cannot continue past it.",
  "formula.error.computedLink": "“{field}” is a computed link, so the path cannot continue past it.",
  "formula.error.linkNeedsType": "“{field}” links to several types: write “{field}:<type>”.",
  "formula.error.linkTarget": "“{field}” cannot link to “{type}”.",
  "formula.error.typeHintLast": "“:{type}” can only follow a link in the middle of a path.",
  "formula.error.tooManyHops": "A path can go through at most {max} links.",
  "formula.error.listValue": "“{field}” is a list: use it in count(), has() or isblank().",
  "formula.error.linkValue": "“{field}” is a link: follow it to a field (“{field}.<field>”) or use it in isblank().",
  "formula.error.fileValue": "“{field}” can only be used in isblank().",
  "formula.error.operand": "“{op}” needs {expected}, not {actual}.",
  "formula.error.argument": "Argument {index} of {name}() must be {expected}, not {actual}.",
  "formula.error.mixedTypes": "Values of different types cannot be mixed here: {left} and {right}.",
  "formula.error.concatNumber": "“&” joins text: turn a number into text with text(number, digits).",
  "formula.error.compareNull": "Nothing equals null: use isblank() to test for an empty value.",
  "formula.error.unordered": "Values of type “{type}” cannot be compared with <, <=, > or >=.",
  "formula.error.notComparable": "Values of type “{type}” cannot be compared.",
  "formula.error.unknownChoice": "“{value}” is not a choice of “{field}”.",
  "formula.error.dateLiteral": "date() takes a date in quotes, like date(\"2026-12-24\").",
  "formula.error.hasLinks": "has() works on tags and multiple choices, not on links.",
  "formula.error.resultType": "The result of a formula must be a number, text, a checkbox, a date or a date and time, not {type}.",
  "formula.error.resultNull": "The formula always gives an empty value, so its type cannot be told.",
  "formula.error.cycle": "The formula reads itself: {chain}.",
  "formula.error.nestedTooDeep": "Formulas can read other formulas at most {max} levels deep.",
  "formula.error.expandedTooLarge": "With the formulas it reads, the formula has more than {max} parts.",
  "formula.error.brokenFormula": "“{field}” is a formula that no longer checks; fix it first.",
  "formula.error.targetType": "A formula that gives {result} cannot be written into a field of type {type}.",
  "formula.error.targetFinance": "“{field}” is a finance field: a formula that reads it can be written only into a finance field.",
} as const;

export type FormulaErrorCode = keyof typeof FORMULA_MESSAGES;
export type FormulaErrorParams = Readonly<Record<string, string | number>>;

/** The English text of an error, with its parameters filled in. */
export function formulaMessage(code: FormulaErrorCode, params: FormulaErrorParams = {}): string {
  return FORMULA_MESSAGES[code].replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}

/** A static error with its place in the source: a character offset and a length, for the editor to underline. */
export interface FormulaError {
  at: number;
  length: number;
  code: FormulaErrorCode;
  params: FormulaErrorParams;
  message: string;
}

export function formulaError(at: number, length: number, code: FormulaErrorCode, params: FormulaErrorParams = {}): FormulaError {
  return { at, length: Math.max(length, 0), code, params, message: formulaMessage(code, params) };
}
