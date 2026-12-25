// What a client sees (ADR-0098): which records can be shared with client groups (containers), which records their list
// field shares along (items), and which fields of each a client reads. Schema keys are data, never code (rule 1).

import { PROJECT_TYPE, type FieldMeta, type LoadedSchema } from "../meta/meta.ts";

export { checkSharingShape, DEFAULT_CLIENT_SHARING, type ClientSharing } from "./sharing-setting.ts";
import type { ClientSharing } from "./sharing-setting.ts";

export interface ResolvedContainer {
  type: string;
  /** The ordered list field whose records are shared along. */
  items: string;
  itemType: string;
  fields: ReadonlySet<string>;
}

/** The setting resolved against a schema; anything that no longer qualifies is left out, never widened. */
export interface ResolvedSharing {
  containers: ReadonlyMap<string, ResolvedContainer>;
  items: ReadonlyMap<string, ReadonlySet<string>>;
  project: ReadonlySet<string>;
  /** What was left out, for administrators. */
  problems: string[];
}

/**
 * Whether a client may read a field: stored data only. A link names records outside the share, and a query or formula
 * field (or a finance one) could read hidden data (ADR-0098). Built-ins are always readable and never listed.
 */
export function clientReadable(f: FieldMeta): boolean {
  if (f.builtin) return false;
  if (f.storage.kind !== "json" && f.storage.kind !== "column") return false;
  // A finance field (ADR-0088); not imported from permissions.ts, which reads settings, which read this module.
  if (f.def.computed || f.settings.finance === true) return false;
  return f.def.type !== "entity" && f.def.type !== "multi_entity";
}

export function resolveSharing(schema: LoadedSchema, config: ClientSharing): ResolvedSharing {
  const problems: string[] = [];
  const fieldsOf = (typeKey: string, keys: string[]): Set<string> => {
    const type = schema.types.get(typeKey)!;
    const out = new Set<string>();
    for (const k of keys) {
      const f = type.fields.get(k);
      if (!f) problems.push(`${typeKey}.${k}: no such field`);
      else if (!clientReadable(f)) problems.push(`${typeKey}.${k}: a ${f.def.type} field of this kind is never shown to clients`);
      else out.add(k);
    }
    return out;
  };
  const items = new Map<string, Set<string>>();
  for (const [t, x] of Object.entries(config.items)) {
    const type = schema.types.get(t);
    if (!type || !type.projectScoped) {
      problems.push(`items.${t}: no project entity type "${t}"`);
      continue;
    }
    items.set(t, fieldsOf(t, x.fields));
  }
  const containers = new Map<string, ResolvedContainer>();
  for (const c of config.containers) {
    const type = schema.types.get(c.type);
    if (!type || !type.projectScoped) {
      problems.push(`containers: no project entity type "${c.type}"`);
      continue;
    }
    if (containers.has(c.type)) {
      problems.push(`containers: "${c.type}" is listed twice; the first counts`);
      continue;
    }
    const list = type.fields.get(c.items);
    const targets = list?.def.targets ?? [];
    if (!list || list.def.type !== "multi_entity" || list.def.computed || targets.length !== 1) {
      problems.push(`${c.type}.${c.items}: not a stored list of links to one type`);
      continue;
    }
    if (!items.has(targets[0]!)) {
      problems.push(`${c.type}.${c.items}: its type "${targets[0]}" is not listed in items`);
      continue;
    }
    containers.set(c.type, { type: c.type, items: c.items, itemType: targets[0]!, fields: fieldsOf(c.type, c.fields) });
  }
  const project = schema.types.has(PROJECT_TYPE) ? fieldsOf(PROJECT_TYPE, config.project.fields) : new Set<string>();
  return { containers, items, project, problems };
}
