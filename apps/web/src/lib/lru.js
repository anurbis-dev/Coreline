// A map that keeps only the most recently used entries, for caches that would otherwise grow with every record
// scrolled past.

/**
 * @template K, V
 */
export class LruMap {
  /** @type {Map<K, V>} */
  map = new Map();

  /** @param {number} max */
  constructor(max) {
    this.max = max;
  }

  get size() {
    return this.map.size;
  }

  /**
   * The value, which counts as used now.
   * @param {K} key
   * @returns {V | undefined}
   */
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = /** @type {V} */ (this.map.get(key));
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  /**
   * @param {K} key
   * @param {V} value
   */
  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) this.map.delete(/** @type {K} */ (this.map.keys().next().value));
    return this;
  }

  /** @param {K} key */
  delete(key) {
    return this.map.delete(key);
  }

  keys() {
    return this.map.keys();
  }

  clear() {
    this.map.clear();
  }
}
