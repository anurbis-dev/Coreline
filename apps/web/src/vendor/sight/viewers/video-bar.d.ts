// Coreline's own declarations for Sight's vendored viewers/video-bar.js (not a copy); only what Coreline calls.

export interface SightVideoBar {
  paintVBar(): void;
  bindVBarUi(bar: HTMLElement): void;
  bindVBar(el: HTMLVideoElement, seek: (t: number) => void, begin: () => void, end: () => void): void;
  vApplySnd(el: HTMLVideoElement): void;
  vApplyLoop(el: HTMLVideoElement): void;
  vMenuClose(): void;
  [member: string]: unknown;
}

export function createVideoBar(host: Record<string, unknown>): SightVideoBar;
