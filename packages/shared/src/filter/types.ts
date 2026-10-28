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
export type Filter = AndNode | OrNode | NotNode | Condition;

const NULL_OPS = ["is_null", "is_not_null"] as const;
const TEXT_OPS = ["is", "is_not", "in", "not_in", "contains", "not_contains", "starts_with", "ends_with", ...NULL_OPS] as const;
const ORDERED_OPS = ["is", "is_not", "in", "not_in", "gt", "gte", "lt", "lte", "between", ...NULL_OPS] as const;
const CHOICE_OPS = ["is", "is_not", "in", "not_in", ...NULL_OPS] as const;
const LIST_OPS = ["contains", "not_contains", "contains_any", ...NULL_OPS] as const;

export const OPERATORS_BY_TYPE: Readonly<Record<FieldType, readonly Operator[]>> = {
  text: TEXT_OPS,
  longtext: TEXT_OPS,
  url: TEXT_OPS,
  number: ORDERED_OPS,
  percent: ORDERED_OPS,
  duration: ORDERED_OPS,
  date: ORDERED_OPS,
  datetime: ORDERED_OPS,
  checkbox: ["is", "is_not", ...NULL_OPS],
  enum: CHOICE_OPS,
  status: CHOICE_OPS,
  entity: CHOICE_OPS,
  multi_entity: LIST_OPS,
  tags: LIST_OPS,
  file: NULL_OPS,
  email: TEXT_OPS,
  color: CHOICE_OPS,
  currency: ORDERED_OPS,
  timecode: ORDERED_OPS,
  multi_enum: LIST_OPS,
  image: NULL_OPS,
};

/** Operators whose result is the exact complement of a positive operator, so they match empty values. */
export const NEGATIVE_OF: Readonly<Partial<Record<Operator, Operator>>> = {
  is_not: "is",
  not_in: "in",
  not_contains: "contains",
  is_not_null: "is_null",
};

export const isAnd = (f: Filter): f is AndNode => "and" in f;
export const isOr = (f: Filter): f is OrNode => "or" in f;
export const isNot = (f: Filter): f is NotNode => "not" in f;
export const isCondition = (f: Filter): f is Condition => "field" in f;
