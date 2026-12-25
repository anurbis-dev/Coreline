// The client sharing setting's shape and default (ADR-0098). No imports: settings.ts reads it at load time, and the
// schema-aware part (config.ts) imports modules that read settings.

export interface ClientSharing {
  containers: Array<{ type: string; items: string; fields: string[] }>;
  items: Record<string, { fields: string[] }>;
  project: { fields: string[] };
}

export const DEFAULT_CLIENT_SHARING: ClientSharing = {
  containers: [{ type: "playlist", items: "versions", fields: ["code", "date", "description"] }],
  items: { version: { fields: ["code", "description", "media", "thumbnail", "version_number", "frames", "first_frame", "last_frame", "fps"] } },
  project: { fields: ["name"] },
};

const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const isKey = (v: unknown): v is string => typeof v === "string" && KEY.test(v);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const keyList = (v: unknown, max = 100) => Array.isArray(v) && v.length <= max && v.every(isKey);

/** The setting's shape, without the schema: null when it is fine, otherwise what is wrong. */
export function checkSharingShape(v: unknown): string | null {
  if (!isObj(v)) return "expected an object";
  const extra = Object.keys(v).find((k) => !["containers", "items", "project"].includes(k));
  if (extra) return `unknown key "${extra}"`;
  if (!Array.isArray(v.containers) || v.containers.length > 20) return "containers must be a list of at most 20";
  for (const [i, c] of v.containers.entries()) {
    if (!isObj(c) || Object.keys(c).some((k) => !["type", "items", "fields"].includes(k))) return `containers[${i}] must be { type, items, fields }`;
    if (!isKey(c.type) || !isKey(c.items) || !keyList(c.fields)) return `containers[${i}] needs a type, an items field and a list of fields`;
  }
  if (!isObj(v.items) || Object.keys(v.items).length > 20) return "items must map item types to { fields }";
  for (const [t, x] of Object.entries(v.items)) {
    if (!isKey(t) || !isObj(x) || Object.keys(x).some((k) => k !== "fields") || !keyList(x.fields)) return `items.${t} must be { fields: [field keys] }`;
  }
  if (!isObj(v.project) || Object.keys(v.project).some((k) => k !== "fields") || !keyList(v.project.fields)) return "project must be { fields: [field keys] }";
  return null;
}
