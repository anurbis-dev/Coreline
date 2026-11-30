// Coreline's own declarations for Sight's vendored viewers/video.js (not a copy; see viewer.js for the interface).
import type { SightViewer } from "./image.js";

export function mountVideo(stage: HTMLElement, asset: unknown, src: string, opts: Record<string, unknown>, host: Record<string, unknown>): SightViewer;
