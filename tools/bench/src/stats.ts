export interface Summary {
  runs: number;
  p50: number;
  p95: number;
  max: number;
}

/** Nearest-rank percentile of an unsorted sample; p in (0, 100]. */
export function percentile(sample: readonly number[], p: number): number {
  if (sample.length === 0) throw new Error("empty sample");
  const sorted = [...sample].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export function summarize(sample: readonly number[]): Summary {
  return { runs: sample.length, p50: percentile(sample, 50), p95: percentile(sample, 95), max: percentile(sample, 100) };
}
