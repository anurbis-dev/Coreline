// The record page's roll-up (ADR-0062, plan A3), the pure part: which notes a record's page shows (its own and those
// about the records that link to it, such as a shot's versions and tasks), and how wide the page must be for the
// fields to sit in a panel beside the tabs.

/** From this width (px) the record page shows its fields in a panel beside the tabs. */
export const SIDE_PANEL_MIN = 900;
/** At most this many related records widen the notes filter (the walk itself stops at 2,000). */
export const MAX_ROLLUP_REFS = 500;

/**
 * The notes a record page shows: those whose anchor field points at the record, or at one of the related records it
 * can point at.
 * @param {{ key: string, targets?: string[] }} anchor the notes' field that hangs them on records
 * @param {{ type: string, id: number }} self
 * @param {{ type: string, id: number }[]} related
 */
export function noteRollupFilter(anchor, self, related) {
  const targets = new Set(anchor.targets ?? []);
  const refs = related.filter((r) => targets.has(r.type)).slice(0, MAX_ROLLUP_REFS);
  if (!refs.length) return { field: anchor.key, op: "is", value: self };
  return { field: anchor.key, op: "in", value: [self, ...refs] };
}

/**
 * Whether an event or note belongs to another record than the page's own (it came from the roll-up).
 * @param {{ type: string, id: number }} self
 * @param {{ type: string, id: number } | null | undefined} ref
 */
export function isRolledUp(self, ref) {
  return !!ref && (ref.type !== self.type || ref.id !== self.id);
}
