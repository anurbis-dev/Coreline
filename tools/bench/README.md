# Benchmark tools

Test data generator and the ADR-0001 storage benchmark.

```bash
# PostgreSQL from deploy/docker-compose.dev.yml, or any empty database
export DATABASE_URL=postgres://cuetrack:cuetrack_dev@localhost:5432/cuetrack

npm run generate -w @cuetrack/bench                 # 10M records, 500 people, 2M events (~4 min)
npm run generate -w @cuetrack/bench -- --scale 0.01 # 100k records for a quick check
npm run bench -w @cuetrack/bench -- --out report.md # reads, writes, adding a filterable field
npm run bench -w @cuetrack/bench -- --promote       # also promote two JSONB fields to columns (~10 min)
```

The generator drops and recreates the benchmark tables in the target database. Never point it at real data.

Run the benchmark twice after generating: the first run after a bulk load can be distorted while PostgreSQL settles statistics and hint bits. Results are in `docs/benchmarks/`.
