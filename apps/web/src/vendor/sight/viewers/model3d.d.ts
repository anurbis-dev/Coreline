// Coreline's own declarations for Sight's vendored viewers/model3d.js (not a copy; ADR-0040).

export interface Model3dMount {
  kind: "model3d";
  asset: unknown;
  /** The 3D host element: the canvas and the annotator's layer go in it. */
  surface: HTMLElement;
  destroy(): void;
}

/** Sight's 3D viewer over a frame's hooks (see the comment at the top of model3d.js for `host`). */
export function createModel3d(host: Record<string, any>): {
  mountModel3d(stage: HTMLElement, asset: { id: string; ext: string; [member: string]: unknown }): Model3dMount;
  dispose3d(elId: string, defer?: boolean): (() => void) | null;
  [member: string]: unknown;
};

export const MODEL_EXT_LOADERS: Set<string>;
export const SPLAT_EXT: Set<string>;
