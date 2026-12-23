// Filter language (ADR-0006): a JSON tree of and / or / not nodes and conditions.

import type { FieldType } from "../schema.ts";

export const OPERATORS = [
  "is",
  "is_not",
  "in",
  "not_in",
  "contains",
  "not_contains",
  "contains_any",
  "starts_with",
  "ends_with",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "is_null",
  "is_not_null",
  // Relative dates (resolved to fixed ranges when the filter is validated, see dates.ts).
  "in_last",
  "not_in_last",
  "in_next",
  "not_in_next",
  "in_calendar",
  "not_in_calendar",
  // The type of the linked record(s).
  "type_is",
  "type_is_not",
] as const;
export type Operator = (typeof OPERATORS)[number];

export interface Condition {
  field: string;
  op: Operator;
  value?: unknown;
}
export interface AndNode {
  and: Filter[];
}
export interface OrNode {
  or: Filter[];
}
export interface NotNode {
  not: Filter;
}
/**
 * Text search: every whitespace-separated part must appear (case-insensitive substring) in at least one of the
 * fields; by default the type's own text, url, and email fields. Paths such as "entity.code" are allowed.
 */
export interface SearchNode {
  search: string;
  fields?: string[];
}
/** How a related node compares the records linking to a record (ADR-0087). */
export const RELATED_MATCHES = ["any", "all", "none"] as const;
export type RelatedMatch = (typeof RELATED_MATCHES)[number];
/** Comparisons a related node's `count` takes. */
export const COUNT_OPS = ["is", "is_not", "gt", "gte", "lt", "lte"] as const;
export type CountOp = (typeof COUNT_OPS)[number];
/**
 * Records of another type that link to the record (ADR-0087): `related` is "<type>.<link>", the link being a single or
 * multi link of that type that can point at the record. With `match`: any / none / all of them (all needs at least
 * one) match `where`; with `count`: how many match `where`. Accepted only where the validator's caller allows it.
 */
export interface RelatedNode {
  related: string;
  match?: RelatedMatch;
  count?: { op: CountOp; value: number };
  where?: Filter;
}
export type Filter = AndNode | OrNode | NotNode | SearchNode | RelatedNode | Condition;

const NULL_OPS = ["is_null", "is_not_null"] as const;
const TEXT_OPS = ["is", "is_not", "in", "not_in", "contains", "not_contains", "starts_with", "ends_with", ...NULL_OPS] as const;
const ORDERED_OPS = ["is", "is_not", "in", "not_in", "gt", "gte", "lt", "lte", "between", ...NULL_OPS] as const;
export const RELATIVE_DATE_OPS = ["in_last", "not_in_last", "in_next", "not_in_next", "in_calendar", "not_in_calendar"] as const;
const DATE_OPS = [...ORDERED_OPS, ...RELATIVE_DATE_OPS] as const;
const CHOICE_OPS = ["is", "is_not", "in", "not_in", ...NULL_OPS] as const;
const LIST_OPS = ["contains", "not_contains", "contains_any", ...NULL_OPS] as const;

export const OPERATORS_BY_TYPE: Readonly<Record<FieldType, readonly Operator[]>> = {
  text: TEXT_OPS,
  longtext: TEXT_OPS,
  url: TEXT_OPS,
  number: ORDERED_OPS,
  percent: ORDERED_OPS,
  duration: ORDERED_OPS,
  date: DATE_OPS,
  datetime: DATE_OPS,
  checkbox: ["is", "is_not", ...NULL_OPS],
  enum: CHOICE_OPS,
  status: CHOICE_OPS,
  entity: [...CHOICE_OPS, "type_is", "type_is_not"],
  multi_entity: [...LIST_OPS, "type_is", "type_is_not"],
  tags: LIST_OPS,
  file: NULL_OPS,
  email: TEXT_OPS,
  color: CHOICE_OPS,
  currency: ORDERED_OPS,
  timecode: ORDERED_OPS,
  multi_enum: LIST_OPS,
  image: NULL_OPS,
  date_ranges: NULL_OPS,
  link_terms: NULL_OPS,
};

/** Operators whose result is the exact complement of a positive operator, so they match empty values. */
export const NEGATIVE_OF: Readonly<Partial<Record<Operator, Operator>>> = {
  is_not: "is",
  not_in: "in",
  not_contains: "contains",
  is_not_null: "is_null",
  type_is_not: "type_is",
};

export const isAnd = (f: Filter): f is AndNode => "and" in f;
export const isOr = (f: Filter): f is OrNode => "or" in f;
export const isNot = (f: Filter): f is NotNode => "not" in f;
export const isCondition = (f: Filter): f is Condition => "field" in f;
export const isSearch = (f: Filter): f is SearchNode => "search" in f;
export const isRelated = (f: Filter): f is RelatedNode => "related" in f;
