// Names of linked records (a task's shot, step, assignees), cached by (type, id) and fetched in batches (ADR-0026).

import { api } from "./api.js";
import { onSessionChange } from "./session.js";

/** Fired on `links` when names arrived; grids redraw their visible rows. */
export const NAMES_EVENT = "names";

class LinkNames extends EventTarget {
  /** @type {Map<string, string | null>} "type:id" → name; null while loading or when the record is not visible */
  names = new Map();
  /** @type {Map<string, Set<number>>} */
  queue = new Map();
  /** @type {Record<string, string | null>} display field per type */
  displayFields = {};
  scheduled = false;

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
    this.names.set(key, null);
    if (!this.queue.has(ref.type)) this.queue.set(ref.type, new Set());
    this.queue.get(ref.type)?.add(ref.id);
    if (!this.scheduled) {
      this.scheduled = true;
      setTimeout(() => void this.flush(), 0);
    }
    return undefined;
  }

  /**
   * Remembers a name known from elsewhere, for example a record the page just loaded.
   * @param {string} type
   * @param {number} id
   * @param {string} name
   */
  remember(type, id, name) {
    this.names.set(`${type}:${id}`, name);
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
          // Records the user may not see (or a whole hidden type) are named "#id".
          for (const id of chunk) this.names.set(`${type}:${id}`, `#${id}`);
          try {
            const { records } = await api("POST", "/query", { type, filter: { field: "id", op: "in", value: chunk }, limit: chunk.length });
            for (const r of records) {
              const value = field ? r.fields[field] : null;
              if (value !== null && value !== undefined && value !== "") this.names.set(`${type}:${r.id}`, String(value));
            }
          } catch {
            // Keep "#id": the type is hidden from this user or the server is unreachable.
          }
        }
      }),
    );
    this.dispatchEvent(new Event(NAMES_EVENT));
  }
}

export const links = new LinkNames();

onSessionChange(() => links.names.clear());
