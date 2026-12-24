// Tree sections of the Filters panel (ADR-0094): a hierarchy such as Episode > Sequence > Shot, read from link fields,
// that narrows a page by plain conditions of the filter language. One module for the server (validation, counts) and
// the web client (the panel, the filter a tick compiles to), so both read a tree the same way.
//
// A tree is named by a key: the leaf link path, then each parent field going up, joined by ">":
//   "entity:shot>sequence>episode"  a task page: Episode > Sequence > Shot, only tasks on shots
//   "entity:asset>asset_type"       a task page: Asset type > Asset
//   "sequence>episode"              a shot page: Episode > Sequence
// A parent is a field of the record one level down, so each level's path is the level below plus one segment. The
// leaf may end with a type (`entity:shot`): its level then groups by the link itself (`entity`) and the whole tree is
// limited to records whose link is of that type.

import type { Filter } from "./types.ts";

export const TREE_SEPARATOR = ">";
/** Levels of a tree, the leaf included. */
export const MIN_TREE_LEVELS = 2;
export const MAX_TREE_LEVELS = 4;
/** Field types the top level may group by; every level below it is a link. */
export const TREE_TOP_TYPES: readonly string[] = ["entity", "status", "enum", "checkbox"];

const SEGMENT = /^[a-z][a-z0-9_]{0,39}(:[a-z][a-z0-9_]{0,39})?$/;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;

export interface Tree {
  key: string;
  /** The field path each level groups by, top first; the leaf's type is left out (it is `scope`). */
  fields: string[];
  /** The leaf's link type, when the key names one. */
  leafType: string | null;
  /** The condition every node of the tree carries: the leaf's link is of `leafType`; null without one. */
  scope: Filter | null;
}

/** A ticked node: its level (0 is the top) and its value at that level (a link, a choice key, or null for "none"). */
export interface TreeTick {
  level: number;
  value: unknown;
}

/** Whether a section key names a tree rather than a field. */
export function isTreeKey(key: unknown): key is string {
  return typeof key === "string" && key.includes(TREE_SEPARATOR);
}

/** Reads a tree key; null when it is not one or is malformed. Fields are checked against a schema by the caller. */
export function parseTree(key: string): Tree | null {
  if (!isTreeKey(key)) return null;
  const [leaf = "", ...parents] = key.split(TREE_SEPARATOR);
  if (parents.length + 1 < MIN_TREE_LEVELS || parents.length + 1 > MAX_TREE_LEVELS) return null;
  const segments = leaf.split(".");
  // Every segment may name a link type (a hop through a polymorphic link, or the leaf's own type); parents are keys.
  if (!segments.every((s) => SEGMENT.test(s)) || !parents.every((p) => KEY.test(p))) return null;
  const last = segments[segments.length - 1]!;
  const [lastKey = "", leafType = null] = last.split(":");
  const leafField = [...segments.slice(0, -1), lastKey].join(".");
  // Bottom up: the leaf, then the leaf's path (with its type) and each parent appended.
  const up = [leafField];
  let path = leaf;
  for (const p of parents) {
    path = `${path}.${p}`;
    up.push(path);
  }
  return { key, fields: up.reverse(), leafType, scope: leafType ? { field: leafField, op: "type_is", value: leafType } : null };
}

/** Builds a tree key from the leaf path and the parent fields going up. */
export function treeKey(leaf: string, parents: readonly string[]): string {
  return [leaf, ...parents].join(TREE_SEPARATOR);
}

/** Joins conditions with AND, dropping nulls; null when nothing is left. */
function and(parts: Array<Filter | null>): Filter | null {
  const kept = parts.filter((p): p is Filter => p !== null);
  return kept.length === 0 ? null : kept.length === 1 ? kept[0]! : { and: kept };
}

/**
 * The records under one node: those whose value at the node's level is the node's value. A link names one record, so
 * a node of a lower level needs no condition from the levels above; "none" carries the tree's scope, since a record
 * of another link type also has no value there.
 */
export function treeNodeCondition(tree: Tree, level: number, value: unknown): Filter {
  const field = tree.fields[level]!;
  if (value === null || value === undefined) return and([tree.scope, { field, op: "is_null" }])!;
  return { field, op: "is", value } as Filter;
}

/** Whether a stored tick is one this tree can read. */
export function isTreeTick(tree: Tree, tick: unknown): tick is TreeTick {
  if (tick === null || typeof tick !== "object" || Array.isArray(tick)) return false;
  const t = tick as Record<string, unknown>;
  return Number.isInteger(t.level) && (t.level as number) >= 0 && (t.level as number) < tree.fields.length && "value" in t;
}

/**
 * The ticks of a tree section as one condition: any of the ticked nodes (OR), each level's values in one `in`.
 * Null when no tick can be read, so a damaged link filters nothing rather than everything.
 */
export function treeCondition(tree: Tree, ticks: readonly unknown[]): Filter | null {
  const parts: Filter[] = [];
  tree.fields.forEach((field, level) => {
    const mine = ticks.filter((t): t is TreeTick => isTreeTick(tree, t) && t.level === level);
    const values = mine.map((t) => t.value).filter((v) => v !== null && v !== undefined);
    // A checkbox takes "is" only (not "in"): Yes and No are two conditions.
    if (values.length > 1 && values.every((v) => typeof v === "boolean")) for (const v of new Set(values)) parts.push({ field, op: "is", value: v });
    else if (values.length === 1) parts.push({ field, op: "is", value: values[0] } as Filter);
    else if (values.length > 1) parts.push({ field, op: "in", value: values } as Filter);
    if (mine.some((t) => t.value === null || t.value === undefined)) parts.push(treeNodeCondition(tree, level, null));
  });
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0]! : { or: parts };
}
