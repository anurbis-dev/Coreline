# CSV export: server-side timings

100,000 tasks, 10 columns (name, status, assignees, shot, shot.code, bid, start, due, description, project): links by name, a path column through the shot, a long text with commas and quotes. PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. Node v22.24.0. 5 runs after 1 warm-up run; the keyset column 2 runs.

The export reads the generator the route streams (`exportCsv`) as fast as it can: the network is not in these numbers. Memory is the largest growth over the run's start, after a garbage collection (`--expose-gc`).

| Case | Rows | File | First bytes p50 | Total p50 | Total p95 | Rows/s | Live heap growth | RSS growth | Keyset pages of 1,000 (rows only) p50 |
|---|---|---|---|---|---|---|---|---|---|
| admin, no sort (id order) | 100,000 | 12.4 MB | 8.8 ms | 1.54 s | 1.66 s | 64,937 | 2.8 MB | 0.4 MB | 378.8 ms |
| admin, sort by due then name (no index) | 100,000 | 12.4 MB | 111.3 ms | 1.72 s | 1.78 s | 58,231 | 2.9 MB | 0.4 MB | 2.61 s |
| reader with row conditions, sort by due | 71,436 | 8.4 MB | 73.1 ms | 1.24 s | 1.30 s | 57,761 | 2.6 MB | 0.3 MB | 1.79 s |
