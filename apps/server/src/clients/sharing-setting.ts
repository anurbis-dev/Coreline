// The client sharing setting's shape and default (ADR-0098). No imports: settings.ts reads it at load time, and the
// schema-aware part (config.ts) imports modules that read settings.

/** The field a client's decision writes, and its two values (ADR-0099): an enum or status field of the item type. */
export interface DecisionSetting {
  field: string;
  approve: string;
  changes: string;
}

/**
 * Client notes (ADR-0099): records of a note type, hung on the item by `anchor`, marked client-visible by `audience`
 * holding `client`. Every other value of the audience field, or none, is internal.
 */
export interface ClientNotesSetting {
  type: string;
  anchor: string;
  body: string;
  subject: string | null;
  replyTo: string | null;
  audience: string;
  client: string;
  /**
   * The file field a client's drawing is stored in (ADR-0099 amendment, slice 4b): a flattened picture of the frame
   * and the drawing. Missing or null: clients cannot attach drawings.
   */
  attachment?: string | null;
}

export interface ClientSharing {
  /**
   * Container types a client can be shown (ADR-0098): `flag` is a stored checkbox of the container; a live container
   * with it on is on the client site for every client group of its project (amendment of 2026-12-25).
   */
  containers: Array<{ type: string; items: string; flag: string; fields: string[] }>;
  items: Record<string, { fields: string[]; decision?: DecisionSetting | null }>;
  project: { fields: string[] };
  notes?: ClientNotesSetting | null;
}

export const DEFAULT_CLIENT_SHARING: ClientSharing = {
  containers: [{ type: "playlist", items: "versions", flag: "client_review", fields: ["code", "date", "description"] }],
  items: {
    version: {
      fields: ["code", "description", "media", "thumbnail", "version_number", "frames", "first_frame", "last_frame", "fps"],
      decision: { field: "client_status", approve: "approved", changes: "changes_requested" },
    },
  },
  project: { fields: ["name"] },
  notes: { type: "note", anchor: "about", body: "body", subject: "subject", replyTo: "reply_to", audience: "note_type", client: "client", attachment: "attachment" },
};

const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const isKey = (v: unknown): v is string => typeof v === "string" && KEY.test(v);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** A choice's key (enum value or status key). */
const isValue = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;
const keyList = (v: unknown, max = 100) => Array.isArray(v) && v.length <= max && v.every(isKey);

/** The setting's shape, without the schema: null when it is fine, otherwise what is wrong. */
export function checkSharingShape(v: unknown): string | null {
  if (!isObj(v)) return "expected an object";
  const extra = Object.keys(v).find((k) => !["containers", "items", "project", "notes"].includes(k));
  if (extra) return `unknown key "${extra}"`;
  if (!Array.isArray(v.containers) || v.containers.length > 20) return "containers must be a list of at most 20";
  for (const [i, c] of v.containers.entries()) {
    if (!isObj(c) || Object.keys(c).some((k) => !["type", "items", "flag", "fields"].includes(k))) return `containers[${i}] must be { type, items, flag, fields }`;
    if (!isKey(c.type) || !isKey(c.items) || !isKey(c.flag) || !keyList(c.fields)) return `containers[${i}] needs a type, an items field, a flag field and a list of fields`;
  }
  if (!isObj(v.items) || Object.keys(v.items).length > 20) return "items must map item types to { fields }";
  for (const [t, x] of Object.entries(v.items)) {
    if (!isKey(t) || !isObj(x) || Object.keys(x).some((k) => k !== "fields" && k !== "decision") || !keyList(x.fields)) return `items.${t} must be { fields: [field keys], decision? }`;
    const d = x.decision;
    if (d !== undefined && d !== null) {
      const ok = isObj(d) && Object.keys(d).every((k) => ["field", "approve", "changes"].includes(k)) && isKey(d.field) && isValue(d.approve) && isValue(d.changes) && d.approve !== d.changes;
      if (!ok) return `items.${t}.decision must be { field, approve, changes } with two different values`;
    }
  }
  if (!isObj(v.project) || Object.keys(v.project).some((k) => k !== "fields") || !keyList(v.project.fields)) return "project must be { fields: [field keys] }";
  const n = v.notes;
  if (n !== undefined && n !== null) {
    const keys = ["type", "anchor", "body", "subject", "replyTo", "audience", "client", "attachment"];
    const ok =
      isObj(n) &&
      Object.keys(n).every((k) => keys.includes(k)) &&
      isKey(n.type) &&
      isKey(n.anchor) &&
      isKey(n.body) &&
      isKey(n.audience) &&
      isValue(n.client) &&
      (n.subject === null || isKey(n.subject)) &&
      (n.replyTo === null || isKey(n.replyTo)) &&
      (n.attachment === undefined || n.attachment === null || isKey(n.attachment));
    if (!ok) return "notes must be { type, anchor, body, subject, replyTo, audience, client, attachment? } (subject, replyTo and attachment may be null)";
  }
  return null;
}
