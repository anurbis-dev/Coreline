// Coreline's types for Sight's review-core.js (ADR-0037). This file is Coreline's own, not a copy from Sight: it
// sits beside the vendored script so TypeScript reads it instead of type-checking the script, and it covers only what
// Coreline calls. The script defines no exports; it sets `globalThis.SightReviewCore` when imported for its effect:
//   import "<path>/vendor/sight/review-core.js"; const RC = globalThis.SightReviewCore;

/** One review row as Sight's docs/FORMAT.md v1 defines it; `deleted_at` is set on a tombstone. */
export interface ReviewRow {
  id: string;
  kind: string;
  shape_kind: string | null;
  x: number | null;
  y: number | null;
  w: number | null;
  h: number | null;
  rotation: number;
  z_index: number;
  color: string | null;
  locked: number;
  data: Record<string, unknown>;
  created_at: number;
  updated_at: number;
  deleted_at?: number | null;
}

export interface ReviewTombstone {
  id: string;
  deleted_at: number;
}

export interface MergeStats {
  added: number;
  updated: number;
  deleted: number;
  unchanged: number;
}

export interface MergeOptions {
  /** Tombstones of rows deleted on the sending side. */
  deleted?: readonly unknown[];
  /** The merge clock, ms (default Date.now()). */
  now?: number;
  /** Shot id renames, old → new. */
  shotMap?: Readonly<Record<string, string>>;
}

export interface SightReviewCoreApi {
  readonly FORMAT: "sight-review";
  readonly FORMAT_VERSION: 1;
  /** 16 random hex chars, the id shape of rows, replies, events and shots. */
  uid(): string;
  /** A stamp as the merge reads it: integer ms, 0 when missing or not a number. */
  stamp(v: unknown): number;
  /** When a row's own content last changed: a note's data.edited_at or data.created, else updated_at. */
  contentAt(kind: string, data: Record<string, unknown>, created: unknown, updated: unknown): number;
  /** Deep equality of JSON values. */
  same(a: unknown, b: unknown): boolean;
  /** Merges incoming rows and tombstones into the local rows of one asset; inputs are not changed. */
  mergeRows(local: readonly ReviewRow[], incoming: readonly unknown[], opts?: MergeOptions): { rows: ReviewRow[]; stats: MergeStats };
}

declare global {
  var SightReviewCore: SightReviewCoreApi;
}
