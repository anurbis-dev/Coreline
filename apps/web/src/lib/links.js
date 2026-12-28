// Names of linked records (a task's shot, step, assignees), cached by (type, id) and fetched in batches (ADR-0026).
// Names are kept in the browser's store (ADR-0057): after a reload they show at once and are checked once in the
// background, so a renamed record corrects itself.

import { ApiError, api } from "./api.js";
import { store } from "./local-store.js";
import { onSessionChange } from "./session.js";

/** Names kept in the store, the most recently learned. */
const STORED_NAMES = 5000;

/** Fired on `links` when names arrived; grids redraw their visible rows. */
export const NAMES_EVENT = "names";

class LinkNames extends EventTarget {
  /** @type {Map<string, string | null>} "type:id" → name; null while loading or when the record is not visible */
  names = new Map();
  /**
   * "type:id" of records the server did not return to this reader (a hidden record or type, or a deleted one): told
   * apart from records shown as "#id" because their name is empty or the request failed (ADR-0113).
   * @type {Set<string>}
   */
  hidden = new Set();
  /** @type {Map<string, Set<number>>} */
  queue = new Map();
  /** @type {Record<string, string | null>} display field per type */
  displayFields = {};
  scheduled = false;
  persistTimer = /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined);

  /** @param {{ key: string, displayField: string | null }[]} types */
  setTypes(types) {
    for (const t of types) this.displayFields[t.key] = t.displayField;
  }

  /**
   * The cached name, or undefined (then it is fetched and NAMES_EVENT fires).
   * @param {{ type: string, id: number }} ref
   * @returns {string | undefined}
   */
  name(ref) {
    const key = `${ref.type}:${ref.id}`;
    if (this.names.has(key)) return this.names.get(key) ?? undefined;
    const kept = /** @type {Record<string, string> | undefined} */ (store.doc("names"))?.[key];
    // A stored name shows now and is asked for again; until the answer it stays.
    this.names.set(key, kept ?? null);
    this.enqueue(ref);
    return kept;
  }

  /**
   * Loads the names not known yet and waits for them, for text that must be whole at once (copied rows).
   * @param {Iterable<{ type: string, id: number }>} refs
   */
  async load(refs) {
    let asked = false;
    for (const ref of refs) {
      const key = `${ref.type}:${ref.id}`;
      if (typeof this.names.get(key) === "string") continue;
      if (!this.names.has(key)) this.names.set(key, /** @type {Record<string, string> | undefined} */ (store.doc("names"))?.[key] ?? null);
      this.enqueue(ref);
      asked = true;
    }
    if (asked) await this.flush();
  }

  /** @param {{ type: string, id: number }} ref */
  enqueue(ref) {
    if (!this.queue.has(ref.type)) this.queue.set(ref.type, new Set());
    this.queue.get(ref.type)?.add(ref.id);
    if (!this.scheduled) {
      this.scheduled = true;
      setTimeout(() => void this.flush(), 0);
    }
  }

  /**
   * Remembers a name known from elsewhere, for example a record the page just loaded.
   * @param {string} type
   * @param {number} id
   * @param {string} name
   */
  remember(type, id, name) {
    this.names.set(`${type}:${id}`, name);
    this.hidden.delete(`${type}:${id}`);
    this.persist();
  }

  /** Writes the names learned to the store, once a burst is over. */
  persist() {
    if (this.persistTimer !== undefined) return;
    const generation = store.generation;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      /** @type {Record<string, string>} */
      const kept = {};
      const entries = [...this.names].filter(([, v]) => typeof v === "string" && !v.startsWith("#"));
      for (const [k, v] of entries.slice(-STORED_NAMES)) kept[k] = /** @type {string} */ (v);
      store.putDoc("names", kept, generation);
    }, 1000);
  }

  /** Forgets every name, for another person or after their access changed. */
  /**
   * Forgets the names of some types (their display field may have changed, ADR-0060); they are asked for again.
   * @param {Set<string>} types
   */
  forgetTypes(types) {
    for (const key of [...this.names.keys()]) if (types.has(key.slice(0, key.indexOf(":")))) this.names.delete(key);
    for (const key of [...this.hidden]) if (types.has(key.slice(0, key.indexOf(":")))) this.hidden.delete(key);
  }

  /**
   * Whether the server answered that this reader may not see the record (not merely that its name is unknown).
   * @param {{ type: string, id: number }} ref
   */
  isHidden(ref) {
    return this.hidden.has(`${ref.type}:${ref.id}`);
  }

  clear() {
    this.names.clear();
    this.hidden.clear();
    this.queue.clear();
    clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
  }

  async flush() {
    this.scheduled = false;
    const queue = this.queue;
    this.queue = new Map();
    await Promise.all(
      [...queue].map(async ([type, ids]) => {
        const field = this.displayFields[type];
        const list = [...ids];
        for (let i = 0; i < list.length; i += 500) {
          const chunk = list.slice(i, i + 500);
          const generation = store.generation;
          /** @type {Map<number, string>} */
          const found = new Map();
          /** @type {Set<number>} records the answer held, named or not */
          const returned = new Set();
          let failed = false;
          try {
            const { records } = await api("POST", "/query", { type, filter: { field: "id", op: "in", value: chunk }, limit: chunk.length });
            for (const r of records) {
              returned.add(r.id);
              const value = field ? r.fields[field] : null;
              if (value !== null && value !== undefined && value !== "") found.set(r.id, String(value));
            }
          } catch (e) {
            // The type is hidden from this user (the server says it does not know it): none of these records is
            // visible. Otherwise the server is unreachable, and a stored name stays.
            if (!(e instanceof ApiError && [400, 403, 404].includes(e.status))) failed = true;
          }
          // Asked before this person's access changed: the answer is not kept.
          if (generation !== store.generation) continue;
          // Records the user may not see (or a whole hidden type) are named "#id".
          for (const id of chunk) {
            const key = `${type}:${id}`;
            const held = this.names.get(key);
            this.names.set(key, found.get(id) ?? (failed && held ? held : `#${id}`));
            if (!failed && !returned.has(id)) this.hidden.add(key);
            else if (!failed) this.hidden.delete(key);
          }
        }
      }),
    );
    this.persist();
    this.dispatchEvent(new Event(NAMES_EVENT));
  }
}

export const links = new LinkNames();

onSessionChange(() => links.clear());
store.onClear(() => links.clear());
store.onDropTypes((types) => links.forgetTypes(types));
