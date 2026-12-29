// Connected programs in Deck's window (ADR-0047): the list the agent keeps of plugins that report themselves, kept
// live by the agent's `/events` stream. The stream is opened first and `GET /programs` read after it, so no change
// falls between the two; events that arrive before the list are applied on top of it. Entries are matched by id.

import { agentCall, tokenHeaders } from "./agent-process.js";

/**
 * @typedef {{ id: string, program: string, version: string | null, pid: number | null, project: number | null, task: { type: string, id: number } | null, startedAt: string, lastSeen: string }} Program
 * @typedef {{ upserted?: Program[], removed?: string[] }} ProgramChange
 */

/**
 * Applies one `event: programs` change: upserts replace the entry with the same id (or are added), removals drop
 * it. Returns a new list, oldest program first.
 * @param {Program[]} list
 * @param {ProgramChange} change
 * @returns {Program[]}
 */
export function applyProgramChange(list, change) {
  /** @type {Map<string, Program>} */
  const byId = new Map(list.map((p) => [p.id, p]));
  for (const id of change.removed ?? []) byId.delete(id);
  for (const p of change.upserted ?? []) {
    if (p && typeof p.id === "string") byId.set(p.id, p);
  }
  return [...byId.values()].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.id < b.id ? -1 : 1));
}

/**
 * Parses a server-sent event stream. `feed(text)` returns the complete events in it; a partial one waits for more.
 * Comment lines (`: ping`) are skipped.
 */
export function sseParser() {
  let rest = "";
  /**
   * @param {string} text
   * @returns {Array<{ event: string, data: string }>}
   */
  return (text) => {
    rest += text.replace(/\r\n?/g, "\n");
    /** @type {Array<{ event: string, data: string }>} */
    const events = [];
    let end;
    while ((end = rest.indexOf("\n\n")) !== -1) {
      const block = rest.slice(0, end);
      rest = rest.slice(end + 2);
      let event = "message";
      /** @type {string[]} */
      const data = [];
      for (const line of block.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      if (data.length) events.push({ event, data: data.join("\n") });
    }
    // A stream without blank lines is not SSE; do not let it grow without bound.
    if (rest.length > 1024 * 1024) rest = "";
    return events;
  };
}

/**
 * Follows the connected programs of one agent while Deck's window is open. `onList` gets the whole list after every
 * change; `onSoftware` hears that a project's pipeline configuration changed (ADR-0052; null: the studio's), so the
 * window reads that project's software again; `onSchema` hears that the agent dropped its schema copy (a schema change or
 * a new account language, ADR-0120), so type names are read again. Stops on `close()` or when the stream ends (the agent stopped); Deck
 * opens a new feed for the next agent.
 */
export class ProgramsFeed {
  /**
   * @param {{ base: string, token: string, onList: (list: Program[]) => void, onSoftware?: (project: number | null) => void, onSchema?: () => void, onEnd?: () => void }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.controller = new AbortController();
    /** @type {Program[] | null} null until GET /programs answered */
    this.list = null;
    /** @type {ProgramChange[]} */
    this.pending = [];
    this.closed = false;
  }

  /** Opens the stream, then reads the list. Resolves once the first list was delivered. */
  async start() {
    const { base, token } = this.opts;
    const signal = this.controller.signal;
    const res = await fetch(`${base}/events`, { headers: tokenHeaders(token), signal });
    if (!res.ok || !res.body) throw new Error(`the agent refused /events (${res.status})`);
    void this.read(res.body);
    const data = /** @type {{ programs?: Program[] }} */ (await agentCall(base, token, "GET", "/programs", undefined, signal));
    let list = applyProgramChange([], { upserted: data.programs ?? [] });
    for (const change of this.pending) list = applyProgramChange(list, change);
    this.pending = [];
    this.list = list;
    if (!this.closed) this.opts.onList(list);
  }

  /** @param {ReadableStream<Uint8Array>} body */
  async read(body) {
    const parse = sseParser();
    const decoder = new TextDecoder();
    try {
      for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (body))) {
        for (const { event, data } of parse(decoder.decode(chunk, { stream: true }))) {
          if (event === "software") {
            let project = null;
            try {
              const body = JSON.parse(data);
              if (Number.isInteger(body?.project)) project = body.project;
            } catch {
              // Not JSON: treat it as the studio's, so every project is read again.
            }
            if (!this.closed) this.opts.onSoftware?.(project);
            continue;
          }
          if (event === "schema") {
            if (!this.closed) this.opts.onSchema?.();
            continue;
          }
          if (event !== "programs") continue;
          /** @type {ProgramChange} */
          let change;
          try {
            change = JSON.parse(data);
          } catch {
            continue;
          }
          if (this.list === null) {
            this.pending.push(change);
            continue;
          }
          this.list = applyProgramChange(this.list, change);
          if (!this.closed) this.opts.onList(this.list);
        }
      }
    } catch {
      // Aborted by close(), or the agent went away.
    }
    if (!this.closed) {
      this.closed = true;
      this.opts.onEnd?.();
    }
  }

  close() {
    this.closed = true;
    this.controller.abort();
  }
}
