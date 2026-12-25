// Client site branding (ADR-0101): the studio's name and accent colour, checked the same way on the server, in the
// CLI and in the admin screen's preview. Pure code: the browser loads it through /shared/.

/** Longest studio name, in characters. */
export const MAX_BRAND_NAME = 80;

/** Text drawn on an accent fill: one of these two, whichever reads better. Pure black, not near-black: only then does
 * the better of the two reach 4.5:1 (WCAG AA) on every accent; the worst case, a mid-tone, gets about 4.58:1. */
export const LIGHT_TEXT = "#ffffff";
export const DARK_TEXT = "#000000";

const HEX6 = /^#[0-9a-f]{6}$/;

/**
 * A colour as stored: `#rrggbb` in lower case. Accepts `#rgb` and `#rrggbb` in any case, with surrounding spaces;
 * anything else (names, rgb(), alpha) is null.
 */
export function normalizeColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  return HEX6.test(v) ? v : null;
}

/** Whether a value is a stored colour (`#rrggbb`, lower case). */
export const isStoredColor = (value: unknown): value is string => typeof value === "string" && HEX6.test(value);

/** WCAG 2.x relative luminance of `#rrggbb`. */
export function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG contrast ratio of two `#rrggbb` colours, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The text colour for an accent fill: white or near-black, whichever has the higher contrast with it. */
export function textColorOn(accent: string): string {
  return contrastRatio(accent, LIGHT_TEXT) >= contrastRatio(accent, DARK_TEXT) ? LIGHT_TEXT : DARK_TEXT;
}

/**
 * A studio name as stored: trimmed, inner runs of white space made one space; null when empty. Throws on control
 * characters or a name longer than `MAX_BRAND_NAME`.
 */
export function normalizeBrandName(value: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value.replace(/[\t\n\r ]+/g, " "))) throw new Error("the studio name must not contain control characters");
  const v = value.replace(/\s+/g, " ").trim();
  if ([...v].length > MAX_BRAND_NAME) throw new Error(`the studio name is at most ${MAX_BRAND_NAME} characters`);
  return v || null;
}

/** What the client site reads (ADR-0101), also on its public pages: nothing else is ever in it. */
export interface PublicBranding {
  name: string | null;
  color: string | null;
  colorText: string | null;
  logo: string | null;
}
