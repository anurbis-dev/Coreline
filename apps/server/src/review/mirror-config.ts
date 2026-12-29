// The review note mirror's configuration (ADR-0042): which entity type and fields mirror review notes, how Sight's
// note states map to its statuses, and who is told. Schema keys are data here, never code (rule 1).

import type { EntityTypeMeta, FieldMeta, LoadedSchema } from "../meta/meta.ts";

export interface NoteMirrorConfig {
  enabled: boolean;
  /** The entity type of mirrored notes. */
  type: string;
  fields: {
    body: string;
    replyTo: string;
    subject?: string | null;
    status?: string | null;
    author?: string | null;
    to?: string | null;
    /** The whole-number field holding the note's frame (ADR-0123); left out: the default, null: off. */
    frame?: string | null;
    /** The whole-number field holding the last frame of a range (ADR-0123). */
    frameEnd?: string | null;
  };
  /**
   * Reviewed record type → its number field holding the media's first frame, so a note's frame is the source frame
   * (ADR-0123). Left out: the default; a type not listed (or a missing field) starts at 0.
   */
  startFrame?: Record<string, string>;
  /** Links that hang a note on the reviewed record, first that can point at its type wins. */
  anchors: string[];
  /** Sight note state → status key. */
  states: Record<string, string>;
  /** Status keys with no Sight state of their own → the Sight state they stand for (closed → done). */
  extraStates: Record<string, string>;
  /** Reviewed record type → its person link fields whose people a new note is addressed to. */
  notify: Record<string, string[]>;
  /** Constant values of new mirrored notes. */
  set: Record<string, unknown>;
}

export const DEFAULT_NOTE_MIRROR: NoteMirrorConfig = {
  enabled: true,
  type: "note",
  fields: { body: "body", subject: "subject", status: "status", author: "author", replyTo: "reply_to", to: "to", frame: "frame", frameEnd: "frame_end" },
  startFrame: { version: "first_frame" },
  anchors: ["about"],
  states: { open: "open", progress: "in_progress", done: "done" },
  extraStates: { closed: "done" },
  notify: { version: ["artist"], task: ["assignees"] },
  set: {},
};

/** Sight's note states (annotate.js): a missing state is open. */
export const SIGHT_STATES = ["open", "progress", "done"] as const;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const isKey = (v: unknown): v is string => typeof v === "string" && KEY.test(v);
const optKey = (v: unknown) => v === undefined || v === null || isKey(v);
const keyMap = (v: unknown) => isObj(v) && Object.entries(v).every(([k, x]) => k.length > 0 && k.length <= 40 && isKey(x));

/** The configuration's shape, without the schema: null when it is fine, otherwise what is wrong. */
export function checkMirrorShape(v: unknown): string | null {
  if (!isObj(v)) return "expected an object";
  const allowed = new Set(["enabled", "type", "fields", "startFrame", "anchors", "states", "extraStates", "notify", "set"]);
  const extra = Object.keys(v).find((k) => !allowed.has(k));
  if (extra) return `unknown key "${extra}"`;
  if (typeof v.enabled !== "boolean") return "enabled must be true or false";
  if (!isKey(v.type)) return "type must be an entity type key";
  if (!isObj(v.fields) || !isKey(v.fields.body) || !isKey(v.fields.replyTo)) return "fields needs body and replyTo";
  for (const k of Object.keys(v.fields)) if (!["body", "replyTo", "subject", "status", "author", "to", "frame", "frameEnd"].includes(k)) return `unknown field role "${k}"`;
  for (const k of ["subject", "status", "author", "to", "frame", "frameEnd"]) if (!optKey(v.fields[k])) return `fields.${k} must be a field key or null`;
  if (v.startFrame !== undefined && !(isObj(v.startFrame) && Object.entries(v.startFrame).every(([k, x]) => isKey(k) && isKey(x)))) return "startFrame must map entity types to number fields";
  if (!Array.isArray(v.anchors) || v.anchors.length > 20 || !v.anchors.every(isKey)) return "anchors must be a list of field keys";
  if (!keyMap(v.states)) return "states must map Sight note states to status keys";
  for (const k of Object.keys(v.states as object)) if (!(SIGHT_STATES as readonly string[]).includes(k)) return `unknown Sight note state "${k}" (${SIGHT_STATES.join(", ")})`;
  if (!keyMap(v.extraStates)) return "extraStates must map status keys to Sight note states";
  for (const x of Object.values(v.extraStates as Record<string, string>)) if (!(SIGHT_STATES as readonly string[]).includes(x)) return `unknown Sight note state "${x}"`;
  if (!isObj(v.notify) || !Object.entries(v.notify).every(([k, x]) => isKey(k) && Array.isArray(x) && x.length <= 20 && x.every(isKey))) return "notify must map entity types to lists of link fields";
  if (!isObj(v.set) || !Object.keys(v.set).every(isKey)) return "set must map field keys to values";
  return null;
}

/** The configuration resolved against a schema. */
export interface ResolvedMirror {
  config: NoteMirrorConfig;
  type: EntityTypeMeta;
  body: string;
  replyTo: string;
  subject: string | null;
  status: string | null;
  author: string | null;
  to: string | null;
  /** The note's frame fields (ADR-0123): null when off, missing or not a whole-number field. */
  frame: string | null;
  frameEnd: string | null;
}

/** Number field kinds a frame can live in (whole frames). */
const FRAME_KINDS = new Set(["number", "timecode"]);

/**
 * The note frame roles resolved against a schema (ADR-0123): the note type's frame fields and, per reviewed type, the
 * field holding its first frame. A key left out takes its default; one that is missing or not a number field is off,
 * never a reason to stop the mirror (servers set up before ADR-0123 have no frame fields).
 */
export function resolveFrames(schema: LoadedSchema, config: NoteMirrorConfig): { frame: string | null; frameEnd: string | null; startFrame: Record<string, string> } {
  const type = schema.types.get(config.type);
  const role = (k: "frame" | "frameEnd") => {
    const key = config.fields[k] === undefined ? DEFAULT_NOTE_MIRROR.fields[k] : config.fields[k];
    const m = key ? type?.fields.get(key) : undefined;
    return m && !m.def.computed && FRAME_KINDS.has(m.def.type) ? m.def.key : null;
  };
  const frame = role("frame");
  const frameEnd = frame ? role("frameEnd") : null;
  const startFrame: Record<string, string> = {};
  for (const [t, k] of Object.entries(config.startFrame ?? DEFAULT_NOTE_MIRROR.startFrame ?? {})) {
    const m = schema.types.get(t)?.fields.get(k);
    if (m && FRAME_KINDS.has(m.def.type)) startFrame[t] = k;
  }
  return { frame, frameEnd: frameEnd === frame ? null : frameEnd, startFrame };
}

/** Resolves the configuration against the schema: the mirror, or why it is not active. */
export function resolveMirror(schema: LoadedSchema, config: NoteMirrorConfig): { mirror: ResolvedMirror } | { problem: string | null } {
  if (!config.enabled) return { problem: null };
  const type = schema.types.get(config.type);
  if (!type) return { problem: `no entity type "${config.type}"` };
  const f = (key: string | null | undefined, kinds: readonly string[], role: string): FieldMeta | string | null => {
    if (key === null || key === undefined) return null;
    const m = type.fields.get(key);
    if (!m) return `no field "${key}" on ${type.key} (${role})`;
    if (!kinds.includes(m.def.type)) return `${type.key}.${key} is a ${m.def.type} field; ${role} needs ${kinds.join(" or ")}`;
    return m;
  };
  const body = f(config.fields.body, ["text", "longtext"], "body");
  const replyTo = f(config.fields.replyTo, ["entity"], "replyTo");
  const subject = f(config.fields.subject, ["text", "longtext"], "subject");
  const status = f(config.fields.status, ["status"], "status");
  const author = f(config.fields.author, ["entity"], "author");
  const to = f(config.fields.to, ["multi_entity"], "to");
  for (const x of [body, replyTo, subject, status, author, to]) if (typeof x === "string") return { problem: x };
  if (!body || !replyTo) return { problem: "body and replyTo are required" };
  if (!((replyTo as FieldMeta).def.targets ?? []).includes(type.key)) return { problem: `${type.key}.${config.fields.replyTo} cannot point at ${type.key}` };
  for (const a of config.anchors) {
    const m = type.fields.get(a);
    if (!m || m.def.type !== "entity") return { problem: `anchor "${a}" is not a single link of ${type.key}` };
  }
  if (status) {
    const values = new Set((status as FieldMeta).def.values ?? []);
    for (const v of [...Object.values(config.states), ...Object.keys(config.extraStates)]) if (!values.has(v)) return { problem: `"${v}" is not a status of ${type.key}.${config.fields.status}` };
  }
  for (const [t, fields] of Object.entries(config.notify)) {
    const rt = schema.types.get(t);
    if (!rt) return { problem: `notify: no entity type "${t}"` };
    for (const k of fields) {
      const m = rt.fields.get(k);
      if (!m || (m.def.type !== "entity" && m.def.type !== "multi_entity")) return { problem: `notify: ${t}.${k} is not a link field` };
    }
  }
  for (const k of Object.keys(config.set)) if (!type.fields.has(k)) return { problem: `set: no field "${k}" on ${type.key}` };
  // A required field the mirror does not fill (and that has no default) would refuse every mirrored note, and with it
  // the review write: such a schema leaves the mirror inactive instead.
  // Always filled: the body, subject, status and anchor. The author, addressees and reply link are filled only sometimes
  // (an author with no user, a record with nobody to tell, a note that is no reply), so a required one needs `set`.
  const filled = new Set([config.fields.body, config.fields.subject, config.fields.status, ...config.anchors, ...Object.keys(config.set)]);
  for (const f of type.fields.values()) {
    if (f.required && !f.builtin && !filled.has(f.def.key) && (f.settings.default === undefined || f.settings.default === null)) {
      return { problem: `${type.key}.${f.def.key} is required and the mirror does not fill it (add it to "set")` };
    }
  }
  const key = (m: FieldMeta | string | null) => (m && typeof m !== "string" ? m.def.key : null);
  const frames = resolveFrames(schema, config);
  return {
    mirror: {
      config,
      type,
      body: key(body)!,
      replyTo: key(replyTo)!,
      subject: key(subject),
      status: key(status),
      author: key(author),
      to: key(to),
      frame: frames.frame,
      frameEnd: frames.frameEnd,
    },
  };
}

/**
 * The link that hangs mirrored notes on records of a type: the first anchor that can point at it, else the one other
 * single link that can (the web client's noteAnchor rule, ADR-0036). Null: notes of that type are not mirrored.
 */
export function anchorFor(m: ResolvedMirror, recordType: string): string | null {
  for (const a of m.config.anchors) if ((m.type.fields.get(a)?.def.targets ?? []).includes(recordType)) return a;
  const skip = new Set([m.author, m.replyTo, "project", ...m.config.anchors]);
  const others = [...m.type.fields.values()].filter((f) => f.def.type === "entity" && !f.def.computed && !skip.has(f.def.key) && (f.def.targets ?? []).includes(recordType));
  return others.length === 1 ? others[0]!.def.key : null;
}

/** The Sight state a note row holds; a missing or unknown state is open. */
export function sightState(data: Record<string, unknown>): string {
  return typeof data.status === "string" && (SIGHT_STATES as readonly string[]).includes(data.status) ? data.status : "open";
}

/**
 * The status a note record takes for a Sight state. A status that stands for that state without being its own
 * (closed for done) is kept, so a note closed in Coreline stays closed.
 */
export function statusFor(config: NoteMirrorConfig, state: string, current: unknown): string | null {
  if (typeof current === "string" && config.extraStates[current] === state) return current;
  return config.states[state] ?? config.states.open ?? null;
}

/** The Sight state a status sends back to the review; null: the status stands for none (nothing changes there). */
export function stateFor(config: NoteMirrorConfig, status: unknown): string | null {
  if (typeof status !== "string") return null;
  const own = Object.entries(config.states).find(([, v]) => v === status);
  return own ? own[0] : (config.extraStates[status] ?? null);
}
