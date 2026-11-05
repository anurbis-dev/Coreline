// Color arithmetic for the theme studio and the color picker. Pure, so it is tested without a browser.

/**
 * @param {number} h hue, 0 to 360
 * @param {number} s saturation, 0 to 1
 * @param {number} v value, 0 to 1
 * @returns {string} #rrggbb
 */
export function hsvToHex(h, s, v) {
  const f = (/** @type {number} */ n) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(Math.min(k, 4 - k, 1), 0);
  };
  const hex = (/** @type {number} */ x) =>
    Math.round(x * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${hex(f(5))}${hex(f(3))}${hex(f(1))}`;
}

/** @param {unknown} value */
export function isHex(value) {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

/**
 * @param {string} hex #rrggbb
 * @returns {{ h: number, s: number, v: number }}
 */
export function hexToHsv(hex) {
  const [r, g, b] = channels(hex);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d + 6) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return { h: h * 60, s: max === 0 ? 0 : d / max, v: max };
}

/**
 * Relative luminance, 0 (black) to 1 (white).
 * @param {string} hex
 */
export function luminance(hex) {
  const [r, g, b] = channels(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * /** @type {number} */ (r) + 0.7152 * /** @type {number} */ (g) + 0.0722 * /** @type {number} */ (b);
}

/**
 * @param {string} hex
 * @returns {[number, number, number]} red, green, blue from 0 to 1
 */
function channels(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
