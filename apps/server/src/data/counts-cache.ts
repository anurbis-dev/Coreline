// A cache of the Filters panel's section counts (ADR-0048), keyed by what decides the answer and kept valid by the
// journal: an entry holds until a record of a type it depends on changes. Readers share entries only when their
// effective permissions are the same, so a count never crosses from one rule set to another (rule 3).

import type pg from "pg";
import type { ResolvedFilter } from "@coreline/shared";
import type { Access } from "../auth/permissions.ts";
import type { LoadedSchema } from "../meta/meta.ts";

export interface CountsCacheOptions {
  /** How long an entry may be used at most, whatever the journal says; relative dates move within it. Default 60 s. */
  ttlMs?: number;
  /** Most entries kept; the oldest go first. Default 5,000. */
  maxEntries?: number;
}

/** Journal events read at once to catch up; a larger gap drops every entry instead. */
const MAX_CATCH_UP = 10_000;

export class CountsCache {
  private readonly db: pg.Pool;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  /** Journal position read up to, and the position before which nothing is known (entries all start after it). */
  private processed = -1;
  private base = 0;
  /** The last journal position at which a record of each type changed, since `base`. */
  private readonly lastChange = new Map<string, number>();
  private readonly entries = new Map<string, { pos: number; at: number; deps: readonly string[]; value: unknown }>();
  private readonly fingerprints = new WeakMap<Access, string>();
  private catchingUp: Promise<number> | null = null;
  /** Lookups answered from the cache and not, since the start (tests and benchmarks read them). */
  hits = 0;
  misses = 0;

  constructor(db: pg.Pool, options: CountsCacheOptions = {}) {
    this.db = db;
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 5_000;
  }

  /**
   * The current journal position, after reading which types changed since the last call: one one-row query, plus the
   * new events (by primary key) when the journal moved. Entries computed now are stored at this position.
   */
  async position(): Promise<number> {
    // One catch-up at a time; concurrent requests wait for it rather than read the same events again.
    while (this.catchingUp) await this.catchingUp;
    const p = this.catchUp();
    this.catchingUp = p;
    try {
      return await p;
    } finally {
      this.catchingUp = null;
    }
  }

  private async catchUp(): Promise<number> {
    const seq = Number((await this.db.query("SELECT seq FROM journal_counter")).rows[0].seq);
    if (this.processed < 0 || seq - this.processed > MAX_CATCH_UP || seq < this.processed) {
      // First use, a long gap, or a restored database: nothing cached is trusted, and changes count from here.
      this.entries.clear();
      this.lastChange.clear();
      this.processed = seq;
      this.base = seq;
      return seq;
    }
    if (seq > this.processed) {
      const rows = (await this.db.query("SELECT seq, entity_type FROM events WHERE seq > $1 AND seq <= $2", [this.processed, seq])).rows;
      for (const r of rows) {
        const s = Number(r.seq);
        if (s > (this.lastChange.get(r.entity_type as string) ?? 0)) this.lastChange.set(r.entity_type as string, s);
      }
      this.processed = seq;
    }
    return seq;
  }

  /** An entry, if none of the types it depends on changed after it was computed and it is not too old. */
  get<T>(key: string): T | undefined {
    const e = this.entries.get(key);
    const changed = e && e.deps.some((t) => (this.lastChange.get(t) ?? this.base) > e.pos);
    if (!e || changed || Date.now() - e.at > this.ttlMs) {
      if (e) this.entries.delete(key);
      this.misses++;
      return undefined;
    }
    this.hits++;
    return e.value as T;
  }

  /** Stores an entry computed from data read after `position()` returned `pos`. */
  set(key: string, deps: Iterable<string>, pos: number, value: unknown): void {
    if (pos < this.base) return;
    this.entries.delete(key);
    this.entries.set(key, { pos, at: Date.now(), deps: [...new Set(deps)], value });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
  }

  /**
   * What decides which records and fields a reader counts: the schema version, the visible types and fields, the
   * row conditions, the reader's linked record (what `me` means) and projects. Readers with the same rules share entries.
   */
  fingerprint(access: Access, schema: LoadedSchema): string {
    let fp = this.fingerprints.get(access);
    if (fp === undefined) {
      const types = [...access.schema.types.values()].map((t) => [t.key, [...t.fields.keys()].sort(), access.rows(t.key, "view")]);
      fp = JSON.stringify([schema.version, access.user.person ?? null, access.myProjects, types]);
      this.fingerprints.set(access, fp);
    }
    return fp;
  }

  /** Every type whose records can change an answer about these types: path hops, and row conditions' hops, closed. */
  static dependencies(access: Access | undefined, start: Iterable<string>, filters: Iterable<ResolvedFilter>): Set<string> {
    const out = new Set(start);
    for (const f of filters) collectTypes(f, out);
    if (!access) return out;
    const todo = [...out];
    while (todo.length) {
      const t = todo.pop()!;
      const rows = access.rows(t, "view");
      if (!rows || rows === "deny") continue;
      const more = new Set<string>();
      collectTypes(rows, more);
      for (const m of more)
        if (!out.has(m)) {
          out.add(m);
          todo.push(m);
        }
    }
    return out;
  }

  /** For tests and benchmarks: forget every entry. */
  clear(): void {
    this.entries.clear();
  }
}

function collectTypes(f: ResolvedFilter, out: Set<string>): void {
  if (f.kind === "condition") for (const s of f.steps) out.add(s.to);
  else if (f.kind === "not") collectTypes(f.child, out);
  else for (const c of f.children) collectTypes(c, out);
}
