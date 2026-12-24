// Thumbnails (ADR-0028): the grid column, the field a picture is uploaded into, and the sources an administrator
// can choose from for a type.

import { ApiError, api } from "./api.js";

/**
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 * @typedef {{ field: string } | { path: string } | { link: string } | { latest: { type: string, via: string, field: string, filter?: unknown, sort?: unknown } }} ThumbnailSource
 * @typedef {{ file: number, url: string, width: number | null, height: number | null, scrub?: import("./scrub.js").ScrubSprite }} Thumbnail
 */

/** The column key the server returns thumbnails under. */
export const THUMBNAIL_KEY = "@thumbnail";
/** The column spec for queries and realtime views. */
export const THUMBNAIL_COLUMN = { thumbnail: true };

/**
 * A query field's latest record (ADR-0097): a computed single link, shown with the linked record's thumbnail.
 * @param {Field} field
 */
export const isLatestRecord = (field) => field.type === "entity" && Boolean(field.computed);

/** The column key the server returns a link's thumbnail under. @param {string} key the link field */
export const linkThumbnailKey = (key) => `${THUMBNAIL_KEY}:${key}`;

/**
 * The column spec for the thumbnail of the record a link points at, when the linked type has a thumbnail; else null.
 * @param {Schema} schema
 * @param {Field} field
 * @returns {{ thumbnail: true, link: string } | null}
 */
export function linkThumbnailColumn(schema, field) {
  const target = (field.targets ?? field.settings?.targets ?? [])[0];
  const type = schema.entityTypes.find((t) => t.key === target);
  return type?.thumbnailSources?.length ? { thumbnail: true, link: field.key } : null;
}

/**
 * The picture a link's thumbnail column holds for a record: undefined when the view did not fetch it (the link then
 * shows without one), null when the linked record has none.
 * @param {Map<number, Record<string, unknown>> | undefined} columns the view's column values by record id
 * @param {number} id
 * @param {string} key the link field
 * @returns {{ url?: string } | null | undefined}
 */
export function linkPicture(columns, id, key) {
  const values = columns?.get(id);
  const k = linkThumbnailKey(key);
  return values && k in values ? /** @type {{ url?: string } | null} */ (values[k] ?? null) : undefined;
}

const FILE_TYPES = new Set(["file", "image"]);

/**
 * The type's own field a picture is uploaded into: its first own-field source, when the reader sees and may change it.
 * @param {EntityType} type
 * @returns {Field | null}
 */
export function uploadField(type) {
  for (const s of type.thumbnailSources ?? []) {
    if (!("field" in s)) continue;
    const f = type.fields.find((x) => x.key === s.field);
    // Only when the reader may write it (rule 3) and the project uses it (ADR-0031).
    if (f && FILE_TYPES.has(f.type)) return f.editable === false || f.enabled === false ? null : f;
  }
  return null;
}

/**
 * Every source a type can use, labelled: its own file fields, the thumbnail of a linked record, file fields one link
 * up, and the file fields of the newest record that links to it.
 * @param {Schema} schema
 * @param {EntityType} type
 * @returns {{ source: ThumbnailSource, parts: string[] }[]}
 */
export function thumbnailCandidates(schema, type) {
  /** @type {{ source: ThumbnailSource, parts: string[] }[]} */
  const out = [];
  const files = (/** @type {EntityType} */ t) => t.fields.filter((f) => FILE_TYPES.has(f.type));
  for (const f of files(type)) out.push({ source: { field: f.key }, parts: [f.label] });
  const links = type.fields.filter((f) => f.type === "entity" && !f.builtin);
  for (const link of links) out.push({ source: { link: link.key }, parts: [link.label] });
  // Paths do not go through a computed link (a query field's latest record, ADR-0097); its own thumbnail does.
  for (const link of links.filter((f) => !f.computed)) {
    const targets = link.targets ?? [];
    for (const key of targets) {
      const target = schema.entityTypes.find((x) => x.key === key);
      if (!target) continue;
      const hop = targets.length > 1 ? `${link.key}:${key}` : link.key;
      for (const f of files(target)) out.push({ source: { path: `${hop}.${f.key}` }, parts: [link.label, target.label, f.label] });
    }
  }
  for (const child of schema.entityTypes) {
    for (const via of child.fields.filter((f) => (f.type === "entity" || f.type === "multi_entity") && !f.builtin && !f.computed && (f.targets ?? []).includes(type.key))) {
      for (const f of files(child)) out.push({ source: { latest: { type: child.key, via: via.key, field: f.key } }, parts: [child.label, via.label, f.label] });
    }
  }
  return out;
}

/**
 * Whether two sources read the same field the same way (a latest source's filter and sort are not compared).
 * @param {ThumbnailSource} a
 * @param {ThumbnailSource} b
 */
export function sameSource(a, b) {
  if ("field" in a && "field" in b) return a.field === b.field;
  if ("path" in a && "path" in b) return a.path === b.path;
  if ("link" in a && "link" in b) return a.link === b.link;
  if ("latest" in a && "latest" in b) return a.latest.type === b.latest.type && a.latest.via === b.latest.via && a.latest.field === b.latest.field;
  return false;
}

/**
 * Whether two lists hold the same sources in the same order.
 * @param {ThumbnailSource[]} a
 * @param {ThumbnailSource[]} b
 */
export function sameSources(a, b) {
  return a.length === b.length && a.every((s, i) => {
    const other = b[i];
    return other !== undefined && sameSource(s, other);
  });
}

/**
 * Uploads a file in chunks (docs/API.md "Files") and returns its id once it is stored.
 * @param {File} file
 * @param {(fraction: number) => void} [onProgress] called after each chunk with the share of bytes sent, 0 to 1
 * @returns {Promise<number>}
 */
export async function uploadFile(file, onProgress) {
  const upload = await api("POST", "/uploads", { name: file.name, size: file.size, mime: file.type || "application/octet-stream" });
  const size = Number(upload.chunkSize);
  for (let start = 0; start < file.size; start += size) {
    const end = Math.min(file.size, start + size) - 1;
    const res = await fetch(`/api/uploads/${upload.id}`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "application/octet-stream", "content-range": `bytes ${start}-${end}/${file.size}` },
      body: file.slice(start, end + 1),
    }).catch((e) => {
      throw new ApiError(0, "network", e instanceof Error ? e.message : String(e));
    });
    if (!res.ok) {
      const error = (await res.json().catch(() => null))?.error ?? {};
      throw new ApiError(res.status, String(error.code ?? "internal"), String(error.message ?? res.statusText));
    }
    onProgress?.((end + 1) / file.size);
  }
  const done = await api("POST", `/uploads/${upload.id}/complete`, {});
  return Number(done.id);
}
