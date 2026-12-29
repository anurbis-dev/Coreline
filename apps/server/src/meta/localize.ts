// Schema display names in the reader's language (ADR-0119). A localized copy of the loaded schema replaces only the
// label-bearing objects (types, fields, choices, status lists, statuses) and shares everything else, so every path that
// reads `access.schema` (REST, CSV export, search, the client site, realtime, notifications) shows the reader's names.

import { hasNames, nameIn, type UiLanguage } from "@coreline/shared";
import type { EntityTypeMeta, FieldMeta, LoadedSchema, StatusListMeta } from "./meta.ts";

/** Copies per loaded schema and language; a schema without translations for a language maps to itself. */
const copies = new WeakMap<LoadedSchema, Map<UiLanguage, LoadedSchema>>();

/**
 * The schema with labels in `language`: each translation where there is one, else the primary name. Memoized per
 * loaded schema; the stored schema itself when nothing in it is translated to that language (so permission caches and
 * readers of other languages share it). A schema already localized is localized from scratch only if needed.
 */
export function localizeSchema(schema: LoadedSchema, language: UiLanguage | null): LoadedSchema {
  if (language === null || schema.language === language) return schema;
  if (schema.language) throw new Error("localize the stored schema, not a localized copy");
  let byLanguage = copies.get(schema);
  if (!byLanguage) copies.set(schema, (byLanguage = new Map()));
  const held = byLanguage.get(language);
  if (held) return held;
  const made = translates(schema, language) ? localized(schema, language) : schema;
  byLanguage.set(language, made);
  return made;
}

/** Whether anything in the schema has a translation to `language`. */
function translates(schema: LoadedSchema, language: UiLanguage): boolean {
  for (const t of schema.types.values()) {
    if (t.names?.[language] || t.pluralNames?.[language]) return true;
    for (const f of t.fields.values()) if (f.names?.[language] || choicesTranslate(f.settings.values, language)) return true;
  }
  for (const l of schema.statusLists.values()) if (l.names?.[language] || l.statuses.some((s) => s.names?.[language])) return true;
  return false;
}

function choicesTranslate(values: unknown, language: UiLanguage): boolean {
  return Array.isArray(values) && values.some((v) => hasNames(v?.names) && !!v.names[language]);
}

function localized(schema: LoadedSchema, language: UiLanguage): LoadedSchema {
  const statusLists = new Map<string, StatusListMeta>();
  for (const [key, l] of schema.statusLists)
    statusLists.set(key, { ...relabel(l, nameIn(l.label, l.names, language)), statuses: l.statuses.map((s) => relabel(s, nameIn(s.label, s.names, language))) });
  const types = new Map<string, EntityTypeMeta>();
  for (const [key, t] of schema.types) {
    const fields = new Map<string, FieldMeta>();
    for (const [fk, f] of t.fields) fields.set(fk, localizedField(f, language));
    types.set(key, { ...relabel(t, nameIn(t.label, t.names, language)), labelPlural: nameIn(t.labelPlural, t.pluralNames, language), fields });
  }
  return { ...schema, types, statusLists, language };
}

function localizedField(f: FieldMeta, language: UiLanguage): FieldMeta {
  const label = nameIn(f.label, f.names, language);
  const values = f.settings.values;
  if (!choicesTranslate(values, language)) return relabel(f, label);
  const translated = (values as Array<{ label: string; names?: Record<string, string> }>).map((v) => (v?.names?.[language] ? relabel(v, v.names[language]) : v));
  return { ...relabel(f, label), settings: { ...f.settings, values: translated } };
}

/**
 * The item with `label` in the reader's language; when that is a translation, `primaryLabel` keeps the stored name, so
 * a name typed in any language still matches (CSV import headers and choice values).
 */
function relabel<T extends { label: string }>(item: T, label: string): T & { primaryLabel?: string } {
  return label === item.label ? item : { ...item, label, primaryLabel: item.label };
}
