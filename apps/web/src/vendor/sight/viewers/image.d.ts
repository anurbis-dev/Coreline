// Coreline's own declarations for Sight's vendored viewers/image.js (not a copy; see viewer.js for the interface).

export interface SightViewer {
  kind: "image" | "video";
  asset: unknown;
  surface: HTMLElement;
  media: HTMLImageElement | HTMLVideoElement;
  fit(): void;
  zoom(n: number): void;
  destroy(): void;
  [member: string]: unknown;
}

export function mountImage(stage: HTMLElement, asset: unknown, src: string, opts: Record<string, unknown>, host: Record<string, unknown>): SightViewer;
