// The review merge (ADR-0037): Sight's review-core.js, vendored unchanged from a pinned Sight commit
// (apps/web/src/vendor/sight/VERSION). It is a plain script, not a module: imported for its effect, it sets
// globalThis.SightReviewCore. Its types are Coreline's review-core.d.ts beside it.

import "../../../web/src/vendor/sight/review-core.js";
import type { SightReviewCoreApi } from "../../../web/src/vendor/sight/review-core.js";

export type { MergeStats, ReviewRow, ReviewTombstone } from "../../../web/src/vendor/sight/review-core.js";

export const RC: SightReviewCoreApi = globalThis.SightReviewCore;
if (typeof RC?.mergeRows !== "function") throw new Error("review-core.js did not define globalThis.SightReviewCore");

/** The columns of a FORMAT.md v1 row, plus `deleted_at` (a tombstone), in the order the format lists them. */
export const ROW_COLUMNS = ["id", "kind", "shape_kind", "x", "y", "w", "h", "rotation", "z_index", "color", "locked", "data", "created_at", "updated_at", "deleted_at"] as const;
