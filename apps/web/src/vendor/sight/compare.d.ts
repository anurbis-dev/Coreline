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
  /** What a note made now stores (FORMAT.md `compare`), or null. */
  session(): { ids: string[]; sel: string; [key: string]: unknown } | null;
  /** Moves the clip `id` to its own time `t` (seconds) on the shared clock. */
  seekLayer(id: string, t: number): void;
  selectedId(): string | null;
  /** The annotator asks first: a press on a swipe split or Alt+drag is the compare's. */
  wantsPress(e: PointerEvent): boolean;
  relayout(): void;
  setMarks(id: string, marks: { t: number; note?: boolean }[]): void;
  setDraws(id: string, items: unknown[], noteIds: Iterable<string>): void;
  selTime(): number | undefined;
  layersHaveDraws(): boolean;
  syncDraws(): void;
  captureView(dpr: number): unknown;
  /**
   * The host's own marks on the shared timeline (Sight 0.196): replaces the list, `[]` clears it; with `lane` (a layer's
   * asset id) `t` / `tEnd` are that clip's own seconds. A press seeks there and calls the host's `onHostMark(marks)`.
   */
  setHostMarks(marks: { id: unknown; t: number; tEnd?: number; label?: string; lane?: string; color?: string }[]): void;
  /** Resolves once the clips' frame rates are known. */
  ready(): Promise<unknown>;
  [member: string]: unknown;
}

export function createCompare(host: Record<string, unknown>): SightCompare;
export function comparable(asset: SightCompareAsset | null | undefined): boolean;
