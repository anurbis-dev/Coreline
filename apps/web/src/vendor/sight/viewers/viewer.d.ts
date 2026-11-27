// Coreline's own declarations for Sight's vendored viewers/viewer.js (not a copy).

export const VIEWER_KINDS: string[];
/** The viewer module for an asset ("image" | "video"), or null when none shows it. */
export function viewerFor(asset: { kind?: string | null; ext?: string } | null | undefined): "image" | "video" | null;
