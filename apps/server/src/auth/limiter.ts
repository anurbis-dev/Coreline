// In-memory attempt limits for sign-in, passwords and second factors (ADR-0009, ADR-0114).

/**
 * Failed sign-ins per login and per address; blocks for the rest of the window after too many.
 * The address limit is much higher: a whole studio often shares one public address.
 */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly max: number;
  private readonly maxPerAddress: number;
  private readonly windowMs: number;

  constructor(max = 10, windowMs = 15 * 60 * 1000, maxPerAddress = 200) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxPerAddress = maxPerAddress;
  }

  blocked(keys: string[], now = Date.now()): boolean {
    return keys.some((k) => this.recent(k, now).length >= (k.startsWith("ip:") ? this.maxPerAddress : this.max));
  }

  fail(keys: string[], now = Date.now()): void {
    for (const k of keys) this.failures.set(k, [...this.recent(k, now), now]);
    if (this.failures.size > 100_000) this.failures.clear();
  }

  clear(key: string): void {
    this.failures.delete(key);
  }

  private recent(key: string, now: number): number[] {
    return (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
  }
}

