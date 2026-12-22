# Regenerate previews: server-side timings

100,000 files, each held by one version (60 % in project 1). PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu. Node v22.24.0. 10 runs after 2 warm-up runs.

| Case | Files | p50 | p95 |
|---|---|---|---|
| Count: project 1 (60k files), admin | 60,000 | 199.2 ms | 206.6 ms |
| Count: processed before a date (50k), admin | 50,000 | 92.0 ms | 96.0 ms |
| Count: project 1 and a date (30k), admin | 30,000 | 207.3 ms | 214.5 ms |
| Count: 5,000 selected versions, row condition | 5,000 | 53.1 ms | 54.5 ms |
| Count: 5,000 file ids, row condition | 5,000 | 77.6 ms | 81.8 ms |
| Count: one version, row condition | 1 | 0.6 ms | 1.3 ms |
| Holders of 100k announced files (hub shape) | 100,000 | 333.8 ms | 359.7 ms |

Queueing project 1 for real (mark, job rows, journal event, pg-boss inserts in batches of 1,000, notifications): 60,000 files in 2.61 s.
