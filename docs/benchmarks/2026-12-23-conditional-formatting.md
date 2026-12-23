# Conditional formatting: scroll frame time on 100,000 rows, 2026-12-23

ADR-0089. Headless Chromium (Playwright, 1440 × 900, software rendering), cloud sandbox with 4 vCPU, local server
and PostgreSQL 16 with 100,000 tasks in one project. The task grid in compact density, the default columns
(about 44 rows drawn per frame).

## Method

The rows 0–6,000 were scrolled through once so their records were loaded (no network inside the measurement). Then,
for each setting, 3 passes over 5,000 rows in steps of 640 px: set `scrollTop`, draw the window synchronously
(`table.win.draw()`), force layout, and time it. 750 frames per setting, two rounds in alternating order.

## Results (ms per frame)

| Rules | p50 | p95 | p99 |
|---|---|---|---|
| none | 20.4 / 20.5 | 35.1 / 37.1 | 48.9 / 56.6 |
| 6 rules (2 row, 4 cell, one relative date, one "me") | 21.0 / 20.7 | 39.3 / 37.8 | 52.9 / 52.8 |
| 20 rules, none matching (each evaluated on every row) | 20.7 / 20.3 | 53.1 / 36.2 | 60.9 / 51.1 |

The rules' own cost, measured apart: `marksFor` on loaded records with 20 rules is 1.2 µs per row, so about 0.05 ms per
frame of 44 rows. The differences in the table are run-to-run noise of the draw itself, which is the same with and
without rules. The absolute frame times are those of a headless browser without GPU in a shared sandbox (the draw
rebuilds the window's rows); they are a baseline for comparison, not a laptop's frame time.

Realtime: a status change written through `/api/batch` recoloured the open grid's row in 76 ms.

Script: `tools/bench/web/conditional-formatting.mjs` (needs a running server with local sign-in and a project of 100,000
tasks).
