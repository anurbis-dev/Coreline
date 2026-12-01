// Coreline's own declarations for Sight's vendored compare.js (not a copy); only what Coreline calls (ADR-0043).

export interface SightCompareAsset {
  id: string;
  kind: string;
  name: string;
  ext: string;
  width?: number;
  height?: number;
  duration?: number;
  status?: string;
}

export interface SightCompare {
  open(ids: string[], focusId: string, session?: unknown): Promise<boolean>;
  close(): void;
  isOpen(): boolean;
  onKey(e: KeyboardEvent): boolean;
  pause(): void;
  [member: string]: unknown;
}

export function createCompare(host: Record<string, unknown>): SightCompare;
export function comparable(asset: SightCompareAsset | null | undefined): boolean;
