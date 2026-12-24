// Where an entity type's thumbnails come from (ADR-0028): an ordered list of sources, the first with a picture wins.

import { FILE_TYPES, validateFilter, type ResolvedCondition } from "@coreline/shared";
import type { EntityTypeMeta, LoadedSchema } from "./meta.ts";

export type ThumbnailSource =
  /** An image or file field of the record itself. */
  | { field: string }
  /** An image or file field up single links, written like a filter path: "entity.thumbnail". */
  | { path: string }
  /** The thumbnail a record behind a single link shows (a task shows its shot's). */
  | { link: string }
  /** The field of the latest record linking to this one (ADR-0020 `latest`). */
  | { latest: { type: string; via: string; field: string; filter?: unknown; sort?: Array<{ field: string; dir?: "asc" | "desc" }> } };

export const MAX_THUMBNAIL_SOURCES = 5;

/** The sources a type uses: its own list, else its field "thumbnail", else its first image field. */
export function thumbnailSources(type: EntityTypeMeta): ThumbnailSource[] {
  if (type.thumbnail) return type.thumbnail;
  const own = type.fields.get("thumbnail");
  if (own && FILE_TYPES.has(own.def.type)) return [{ field: "thumbnail" }];
  const image = [...type.fields.values()].find((f) => f.def.type === "image");
  return image ? [{ field: image.def.key }] : [];
}

/** Checks a list against the full schema; returns error messages (empty when valid). */
export function checkThumbnailSources(schema: LoadedSchema, typeKey: string, sources: unknown): string[] {
  if (!Array.isArray(sources)) return ["thumbnail must be a list of sources or null"];
  if (sources.length > MAX_THUMBNAIL_SOURCES) return [`at most ${MAX_THUMBNAIL_SOURCES} thumbnail sources`];
  const type = schema.types.get(typeKey);
  if (!type) return [`unknown entity type "${typeKey}"`];
  const errors: string[] = [];
  sources.forEach((s: unknown, i) => {
    const at = `thumbnail source ${i}`;
    const o = s as Record<string, unknown> | null;
    const keys = o && typeof o === "object" ? Object.keys(o) : [];
    if (keys.length !== 1) return errors.push(`${at}: expected one of { field }, { path }, { link }, { latest }`);
    if (typeof o!.field === "string") {
      const f = type.fields.get(o!.field);
      if (!f || !FILE_TYPES.has(f.def.type)) errors.push(`${at}: "${o!.field}" is not an image or file field of "${typeKey}"`);
    } else if (typeof o!.path === "string") {
      const v = validateFilter({ field: o!.path, op: "is_null" }, schema.schema, typeKey);
      if (!v.ok) errors.push(`${at}: ${v.errors.map((e) => e.message).join("; ")}`);
      else {
        const c = v.filter as ResolvedCondition;
        if (!c.steps.length) errors.push(`${at}: "${o!.path}" is a field of the record itself; use { field }`);
        else if (!FILE_TYPES.has(c.field.type)) errors.push(`${at}: "${o!.path}" does not end in an image or file field`);
      }
    } else if (typeof o!.link === "string") {
      const f = type.fields.get(o!.link);
      if (!f || f.def.type !== "entity") errors.push(`${at}: "${o!.link}" is not a single link of "${typeKey}"`);
    } else if (o!.latest && typeof o!.latest === "object") {
      const l = o!.latest as Record<string, unknown>;
      const child = schema.types.get(String(l.type));
      const via = child?.fields.get(String(l.via));
      const field = child?.fields.get(String(l.field));
      if (!child) errors.push(`${at}: unknown entity type "${String(l.type)}"`);
      // A computed link (a query field's latest record, ADR-0097) has no stored value to look records up by.
      else if (!via || via.def.computed || (via.def.type !== "entity" && via.def.type !== "multi_entity") || !via.def.targets?.includes(typeKey))
        errors.push(`${at}: "${String(l.type)}.${String(l.via)}" is not a link to "${typeKey}"`);
      else if (!field || !FILE_TYPES.has(field.def.type)) errors.push(`${at}: "${String(l.field)}" is not an image or file field of "${String(l.type)}"`);
      else if (l.filter !== undefined) {
        const v = validateFilter(l.filter, schema.schema, child.key);
        if (!v.ok) errors.push(`${at}: filter: ${v.errors.map((e) => e.message).join("; ")}`);
      }
      if (l.sort !== undefined && (!Array.isArray(l.sort) || l.sort.some((k) => !child?.fields.has((k as { field?: string })?.field ?? ""))))
        errors.push(`${at}: sort must list fields of "${String(l.type)}"`);
      const extra = Object.keys(l).filter((k) => !["type", "via", "field", "filter", "sort"].includes(k));
      if (extra.length) errors.push(`${at}: unknown keys ${extra.join(", ")}`);
    } else errors.push(`${at}: expected one of { field }, { path }, { link }, { latest }`);
  });
  return errors;
}
