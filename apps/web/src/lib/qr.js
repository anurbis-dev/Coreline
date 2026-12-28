// A small QR code encoder (ISO/IEC 18004): byte mode, error correction level M, versions 1 to 10 (up to 213 bytes),
// enough for an otpauth:// URI (ADR-0114). It runs in the browser so the TOTP secret never goes to a QR service.
// Pure: tested without a browser, and checked against a real decoder.

/** Error correction codewords per block and number of blocks for level M, by version (index 0 unused). */
const ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
export const MAX_VERSION = 10;
/** Format bits of level M. */
const ECL_FORMAT = 0;

/**
 * An array element that must exist (the tables and grids here are indexed within their bounds).
 * @template T
 * @param {readonly T[]} a
 * @param {number} i
 * @returns {T}
 */
const at = (a, i) => /** @type {T} */ (a[i]);

/** @param {number} version */
function rawDataModules(version) {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    result -= (25 * align - 10) * align - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

/** @param {number} version */
const dataCodewords = (version) => Math.floor(rawDataModules(version) / 8) - at(ECC_PER_BLOCK, version) * at(BLOCKS, version);

/** @param {number} version */
function alignmentPositions(version) {
  if (version === 1) return [];
  const size = version * 4 + 17;
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < count; pos -= step) result.splice(1, 0, pos);
  return result;
}

/** @param {number} x @param {number} y */
function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

/** @param {number} degree */
function rsDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

/** @param {number[]} data @param {number[]} divisor */
function rsRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ /** @type {number} */ (result.shift());
    result.push(0);
    divisor.forEach((coef, i) => (result[i] ^= gfMul(coef, factor)));
  }
  return result;
}

/** @param {number} x @param {number} y @param {number} mask */
function masked(x, y, mask) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

/**
 * Encodes text (UTF-8) as a QR code; returns its modules as rows of booleans (true = dark), without the quiet zone.
 * Throws when the text does not fit version 10.
 * @param {string} text
 * @param {{ mask?: number }} [options] a fixed mask (0-7); by default the one with the lowest penalty
 * @returns {boolean[][]}
 */
export function encodeQr(text, options = {}) {
  const bytes = [...new TextEncoder().encode(text)];
  let version = 1;
  for (; version <= MAX_VERSION; version++) {
    const countBits = version < 10 ? 8 : 16;
    if (4 + countBits + bytes.length * 8 <= dataCodewords(version) * 8) break;
  }
  if (version > MAX_VERSION) throw new Error("text too long for a QR code here");
  const size = version * 4 + 17;

  // Data bits: byte mode, count, bytes, terminator, padding.
  /** @type {number[]} */
  const bits = [];
  /** @param {number} value @param {number} length */
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(version) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  /** @type {number[]} */
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));

  // Error correction, blocks interleaved.
  const numBlocks = at(BLOCKS, version);
  const eccLen = at(ECC_PER_BLOCK, version);
  const rawCodewords = Math.floor(rawDataModules(version) / 8);
  const numShort = numBlocks - (rawCodewords % numBlocks);
  const shortLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(eccLen);
  /** @type {number[][]} */
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, divisor);
    if (i < numShort) dat.push(0);
    blocks.push(dat.concat(ecc));
  }
  /** @type {number[]} */
  const codewords = [];
  for (let i = 0; i < at(blocks, 0).length; i++) {
    blocks.forEach((block, j) => {
      if (i !== shortLen - eccLen || j >= numShort) codewords.push(at(block, i));
    });
  }

  // Function patterns.
  /** @type {boolean[][]} */
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  /** @type {boolean[][]} */
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
  /** @param {number} x @param {number} y @param {boolean} dark */
  const fn = (x, y, dark) => {
    at(modules, y)[x] = dark;
    at(isFunction, y)[x] = true;
  };
  /** @param {number} x @param {number} y */
  const isFn = (x, y) => at(at(isFunction, y), x);
  for (let i = 0; i < size; i++) {
    fn(6, i, i % 2 === 0);
    fn(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of /** @type {[number, number][]} */ ([[3, 3], [size - 4, 3], [3, size - 4]])) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) fn(x, y, dist !== 2 && dist !== 4);
      }
    }
  }
  const align = alignmentPositions(version);
  const last = align.length - 1;
  align.forEach((ax, i) =>
    align.forEach((ay, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) fn(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }),
  );
  /** @param {number} mask */
  const drawFormat = (mask) => {
    const d = (ECL_FORMAT << 3) | mask;
    let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const f = ((d << 10) | rem) ^ 0x5412;
    const bit = (/** @type {number} */ i) => ((f >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) fn(8, i, bit(i));
    fn(8, 7, bit(6));
    fn(8, 8, bit(7));
    fn(7, 8, bit(8));
    for (let i = 9; i < 15; i++) fn(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) fn(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) fn(8, size - 15 + i, bit(i));
    fn(8, size - 8, true);
  };
  drawFormat(0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const v = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((v >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      fn(a, b, dark);
      fn(b, a, dark);
    }
  }

  // Codewords in the zigzag.
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFn(x, y) && i < codewords.length * 8) {
          at(modules, y)[x] = ((at(codewords, i >>> 3) >>> (7 - (i & 7))) & 1) !== 0;
          i++;
        }
      }
    }
  }

  /** @param {number} mask */
  const applyMask = (mask) => {
    for (let y = 0; y < size; y++) {
      const row = at(modules, y);
      for (let x = 0; x < size; x++) if (!isFn(x, y) && masked(x, y, mask)) row[x] = !row[x];
    }
  };
  let chosen = options.mask ?? -1;
  if (chosen < 0) {
    let best = Infinity;
    for (let m = 0; m < 8; m++) {
      applyMask(m);
      drawFormat(m);
      const p = penalty(modules);
      if (p < best) {
        best = p;
        chosen = m;
      }
      applyMask(m);
    }
  }
  applyMask(chosen);
  drawFormat(chosen);
  return modules;
}

/**
 * The standard's mask penalty: runs of one colour, 2x2 blocks, finder-like patterns, and dark/light balance.
 * @param {boolean[][]} m
 */
function penalty(m) {
  const size = m.length;
  let score = 0;
  const line = (/** @type {(k: number) => boolean} */ at) => {
    let run = 1;
    for (let k = 1; k < size; k++) {
      if (at(k) === at(k - 1)) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
    const s = Array.from({ length: size }, (_, k) => (at(k) ? "1" : "0")).join("");
    for (const pattern of ["10111010000", "00001011101"]) for (let k = s.indexOf(pattern); k >= 0; k = s.indexOf(pattern, k + 1)) score += 40;
  };
  const c = (/** @type {number} */ x, /** @type {number} */ y) => at(at(m, y), x);
  for (let y = 0; y < size; y++) line((x) => c(x, y));
  for (let x = 0; x < size; x++) line((y) => c(x, y));
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) if (c(x, y) === c(x + 1, y) && c(x, y) === c(x, y + 1) && c(x, y) === c(x + 1, y + 1)) score += 3;
  const dark = m.reduce((n, row) => n + row.filter(Boolean).length, 0);
  const total = size * size;
  score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return score;
}

/**
 * The modules as one SVG path ("M x y h1 v1 h-1 z" per dark run), with a four-module quiet zone; for an <svg>
 * with viewBox `0 0 n n` where n is `size`.
 * @param {boolean[][]} modules
 * @returns {{ path: string, size: number }}
 */
export function qrPath(modules) {
  const quiet = 4;
  let path = "";
  modules.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x++;
        continue;
      }
      let end = x;
      while (end < row.length && row[end]) end++;
      path += `M${x + quiet} ${y + quiet}h${end - x}v1h${x - end}z`;
      x = end;
    }
  });
  return { path, size: modules.length + quiet * 2 };
}
