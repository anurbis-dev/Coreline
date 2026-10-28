// Path context (ADR-0016): the records around a starting record (usually a task), found by following its
// single links (task -> shot -> sequence -> episode, task -> step, ... -> project), turned into token values.

import type { EntityRecord, EntityRef, Schema } from "../schema.ts";
import { isEntityRef } from "../schema.ts";
import type { PathValues } from "./template.ts";

export const CONTEXT_DEPTH = 5;

/** Loads records by reference; records the reader may not see are simply left out. */
export type RecordLoader = (refs: EntityRef[]) => Promise<EntityRecord[]>;

/**
 * Collects the nearest record of each entity type reachable from `start` through entity (single) link fields,
 * breadth first, so a task's own shot wins over a shot found further away.
 */
export async function collectContext(schema: Schema, start: EntityRecord, load: RecordLoader, depth = CONTEXT_DEPTH): Promise<Map<string, EntityRecord>> {
  const byType = new Map<string, EntityRecord>([[start.type, start]]);
  let level: EntityRecord[] = [start];
  for (let d = 0; d < depth && level.length; d++) {
    const refs: EntityRef[] = [];
    for (const rec of level) {
      for (const f of schema[rec.type]?.fields ?? []) {
        if (f.type !== "entity") continue;
        const v = rec.fields[f.key];
        if (isEntityRef(v) && !byType.has(v.type) && !refs.some((r) => r.type === v.type)) refs.push({ type: v.type, id: v.id });
      }
    }
    if (!refs.length) break;
    level = [];
    for (const rec of await load(refs)) {
      if (byType.has(rec.type)) continue;
      byType.set(rec.type, rec);
      level.push(rec);
    }
  }
  return byType;
}

/** Token values ("shot.code", "shot.id", ...) from context records, for the given entity tokens. */
export function contextValues(context: ReadonlyMap<string, EntityRecord>, entityTokens: Iterable<string>): PathValues {
  const out: PathValues = {};
  for (const token of entityTokens) {
    const [type, field] = token.split(".") as [string, string];
    const rec = context.get(type);
    if (!rec) continue;
    const v = field === "id" ? rec.id : rec.fields[field];
    if (typeof v === "string" || typeof v === "number") out[token] = v;
  }
  return out;
}
