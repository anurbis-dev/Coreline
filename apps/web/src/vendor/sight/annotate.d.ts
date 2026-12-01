// Coreline's own declarations for Sight's vendored annotate.js (not a copy; ADR-0037, ADR-0038). TypeScript reads
// this file instead of the script, so Sight's code is not type-checked here. The host contract is Sight's
// docs/ARCHITECTURE.md "Annotator store".

/** The annotator's public API (annotate.js createAnnotator's return value); only what Coreline calls is typed. */
export interface SightAnnotator {
  mount(light: HTMLElement): void;
  unmount(): void;
  setAsset(asset: { id: string; kind: string; name?: string; width?: number; height?: number; ext?: string }): void;
  bind(viewer: unknown): void;
  toggle(force?: boolean): void;
  onKey(e: KeyboardEvent): boolean;
  applyRows(rows: unknown[]): string[];
  isOn(): boolean;
  /** Re-reads host.can (Sight R0f); absent before that pin. */
  refreshCaps?(): void;
  can?(cap: string): boolean;
  /** Opens the notes panel on a note, or on a reply's note scrolled to the reply (Sight 0.152.0); waits for the rows. */
  focusNote?(id: string, assetId?: string): Promise<boolean>;
  [member: string]: unknown;
}

export function createAnnotator(host: Record<string, unknown>): SightAnnotator;
