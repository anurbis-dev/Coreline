// The client channel's keyed views (ADR-0098, slice 5). A client view (home, one shared container, the feedback on one
// item) is the body its REST route returns. Both ends cut it into keyed parts the same way, so the server sends only
// the parts that changed and the browser applies them by key (AGENTS.md rule 5). Pure code: the server and the client
// site run this module (the browser through /shared/).

export const CLIENT_LIVE_VIEWS = ["home", "container", "feedback"] as const;
export type ClientLiveView = (typeof CLIENT_LIVE_VIEWS)[number];

/** A view as keyed parts plus the order of its list keys. */
export interface LiveParts {
  parts: Record<string, unknown>;
  order: string[];
}

/** What changed between two cuts: parts to set, parts to drop, and the new order when it moved. */
export interface LiveDelta {
  set: Record<string, unknown>;
  del: string[];
  order?: string[];
}

type AnyRecord = Record<string, any>;

const obj = (v: unknown): AnyRecord => (v && typeof v === "object" && !Array.isArray(v) ? (v as AnyRecord) : {});
const list = (v: unknown): AnyRecord[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

/**
 * Cuts a view's body into parts. `meta` holds what is not a list entry; list entries are keyed by id. The body's `seq`
 * (the journal position it was read at) is not a part.
 */
export function splitView(view: ClientLiveView, body: unknown): LiveParts {
  const b = obj(body);
  const parts: Record<string, unknown> = {};
  const order: string[] = [];
  if (view === "home") {
    parts.meta = { user: b.user ?? null, types: b.types ?? {} };
    for (const p of list(b.projects)) {
      const { shared, ...rest } = p;
      const key = `project:${p.id}`;
      parts[key] = rest;
      order.push(key);
      for (const c of list(shared)) {
        const k = `shared:${c.type}:${c.id}`;
        parts[k] = { ...c, project: p.id };
        order.push(k);
      }
    }
  } else if (view === "container") {
    parts.meta = { types: b.types ?? {}, container: b.container ?? null, project: b.project ?? null };
    for (const item of list(b.items)) {
      const key = `item:${item.id}`;
      parts[key] = item;
      order.push(key);
    }
  } else {
    parts.meta = { decision: b.decision ?? null, notes: Array.isArray(b.notes) };
    for (const n of list(b.notes)) {
      const key = `note:${n.id}`;
      parts[key] = n;
      order.push(key);
    }
  }
  return { parts, order };
}

/** Puts a view's body together again from its parts (the inverse of `splitView`, without `seq`). */
export function joinView(view: ClientLiveView, live: LiveParts): AnyRecord {
  const meta = obj(live.parts.meta);
  const of = (prefix: string) => live.order.filter((k) => k.startsWith(prefix) && k in live.parts).map((k) => live.parts[k] as AnyRecord);
  if (view === "home") {
    const shared = of("shared:");
    return {
      user: meta.user ?? null,
      types: meta.types ?? {},
      projects: of("project:").map((p) => ({
        ...p,
        shared: shared.filter((c) => c.project === p.id).map(({ project: _project, ...c }) => c),
      })),
    };
  }
  if (view === "container") return { types: meta.types ?? {}, container: meta.container ?? null, project: meta.project ?? null, items: of("item:") };
  return { decision: meta.decision ?? null, notes: meta.notes ? of("note:") : null };
}

/** Signed URL parameters (ADR-0024) move every hour; a part whose only change is a fresh signature has not changed. */
const SIGNATURE = /([?&])exp=\d+&sig=[^&"\\]+/g;

/**
 * Moved by every write of a record, including writes of fields a client cannot see: a part whose only change is this
 * is no change, so a socket does not tell when the studio edited something hidden.
 */
const VOLATILE = "updated_at";

/** A comparison key for a part: its JSON without URL signatures and without `updated_at`. */
export function partKey(value: unknown): string {
  return JSON.stringify(value ?? null, (k, v) => (k === VOLATILE ? undefined : v)).replace(SIGNATURE, "$1");
}

/**
 * The delta from `before` (comparison keys by part, as `keysOf` gives) to `after`; null when nothing changed. A new
 * subscription (`before` null) gets every part.
 */
export function diffParts(before: HeldKeys | null, after: LiveParts, options: { exact?: boolean } = {}): LiveDelta | null {
  const set: Record<string, unknown> = {};
  const del: string[] = [];
  let changed = false;
  for (const [k, v] of Object.entries(after.parts)) {
    // `exact`: a fresh signature counts too (the held URLs are getting old and must be replaced before they expire).
    if (before && (options.exact ? before.raw.get(k) === JSON.stringify(v ?? null) : before.keys.get(k) === partKey(v))) continue;
    set[k] = v;
    changed = true;
  }
  if (before) for (const k of before.keys.keys()) if (!(k in after.parts)) (del.push(k), (changed = true));
  const orderMoved = !before || before.order.length !== after.order.length || before.order.some((k, i) => k !== after.order[i]);
  if (!changed && !orderMoved) return null;
  return { set, del, ...(orderMoved ? { order: after.order } : {}) };
}

/** What the sender keeps of a cut it sent: comparison keys, exact JSON, and the order. */
export interface HeldKeys {
  keys: Map<string, string>;
  raw: Map<string, string>;
  order: string[];
}

/** The comparison keys of a cut, for the next `diffParts`. */
export function keysOf(live: LiveParts): HeldKeys {
  const entries = Object.entries(live.parts);
  return { keys: new Map(entries.map(([k, v]) => [k, partKey(v)])), raw: new Map(entries.map(([k, v]) => [k, JSON.stringify(v ?? null)])), order: [...live.order] };
}

/** Applies a delta to parts held by the client; returns new parts and the keys it touched. */
export function applyDelta(live: LiveParts, delta: LiveDelta): { live: LiveParts; changed: Set<string> } {
  const parts = { ...live.parts };
  const changed = new Set<string>();
  for (const [k, v] of Object.entries(obj(delta.set))) {
    parts[k] = v;
    changed.add(k);
  }
  for (const k of Array.isArray(delta.del) ? delta.del : []) {
    if (k in parts) changed.add(k);
    delete parts[k];
  }
  const order = Array.isArray(delta.order) ? delta.order.filter((k) => typeof k === "string") : live.order.filter((k) => k in parts);
  return { live: { parts, order }, changed };
}
