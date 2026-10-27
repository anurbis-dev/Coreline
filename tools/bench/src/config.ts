// Dataset size. Scale 1.0 is the Stage 0 target: 10M records across entity types, 500 people.

export interface DatasetCounts {
  project: number;
  person: number;
  asset: number;
  shot: number;
  task: number;
  version: number;
  note: number;
  events: number;
}

const BASE: DatasetCounts = {
  project: 20,
  person: 500,
  asset: 200_000,
  shot: 800_000,
  task: 6_000_000,
  version: 2_500_000,
  note: 499_480,
  events: 2_000_000,
};

/** Scales record counts; projects and people stay fixed because they shape the data, not its volume. */
export function datasetCounts(scale: number): DatasetCounts {
  const n = (v: number) => Math.max(1, Math.round(v * scale));
  return {
    project: BASE.project,
    person: BASE.person,
    asset: n(BASE.asset),
    shot: n(BASE.shot),
    task: n(BASE.task),
    version: n(BASE.version),
    note: n(BASE.note),
    events: n(BASE.events),
  };
}

export function parseScale(argv: string[]): number {
  const i = argv.indexOf("--scale");
  if (i === -1) return 1;
  const value = Number(argv[i + 1]);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--scale must be a positive number, got ${argv[i + 1]}`);
  return value;
}
