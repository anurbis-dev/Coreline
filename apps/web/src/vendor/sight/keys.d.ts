// Coreline's own declarations for Sight's vendored keys.js (not a copy); only what Coreline calls (ADR-0111).

/** Whether the key event is this combo (e.g. "KeyA", "Shift+KeyH"), modifiers matched exactly. */
export function hotkey(e: KeyboardEvent, combo: string): boolean;
export function runHotkeys(e: KeyboardEvent, table: unknown): boolean;
