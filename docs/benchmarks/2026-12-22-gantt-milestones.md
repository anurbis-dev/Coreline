# Gantt milestones save benchmark, 2026-12-22

`tools/bench/src/schedule.ts` (as in `2026-12-22-gantt-dependency-types.md`), now with `tasks.model.milestone` set, so every save runs `alignMilestones` (ADR-0075 amendment "milestone details"): the task model read once for it and `pruneLinkTerms`, and one query by id for the milestones among the updated tasks.

Dataset: 100,000 tasks, chains of four, a hub with 200 dependents of every link kind and lag. 30 runs after 3 warm-up runs. This machine is slower and noisier than the one of the dependency-types run, so main was measured on it too, interleaved (branch, main, branch, main, branch).

| Save | main p50 / p95 ms (2 runs) | branch p50 / p95 ms (3 runs) | Budget |
|---|---|---|---|
| Move one task | 34.2 / 41.0; 31.0 / 41.8 | 32.6 / 41.9; 31.7 / 41.1; 32.6 / 41.2 | 150 |
| Move one task with its 3 dependents | 40.4 / 45.0; 33.7 / 42.9 | 40.6 / 48.7; 35.4 / 44.5; 36.1 / 48.4 | 150 |
| Split, then join, with 3 dependents | 42.3 / 48.2; 37.6 / 46.3 | 38.5 / 51.1; 36.5 / 46.9; 35.3 / 47.2 | 150 |
| Move the hub task with its 200 dependents | 122.7 / 184.7; 115.5 / 184.4 | 133.2 / 194.5; 118.0 / 160.7; 116.6 / 148.1 | 300 |
| Move 50 selected tasks with their 150 dependents | 116.1 / 156.0; 111.9 / 138.7 | 106.9 / 178.5; 106.6 / 148.6; 112.1 / 163.3 | 300 |
| Hub with 200 dependents, working days | 126.5 / 171.4; 113.9 / 173.1 | 127.3 / 194.7; 123.9 / 167.4; 115.4 / 152.5 | 300 |
| 50 selected with 150 dependents, working days | 110.3 / 154.0; 116.5 / 149.0 | 121.0 / 173.5; 118.3 / 161.8; 99.9 / 141.6 | 300 |
| Push from the hub, 200 dependents, working days | 83.0 / 107.4; 77.1 / 119.3 | 83.0 / 120.9; 85.3 / 132.2; 70.8 / 106.3 | 300 |

The first branch run read every updated row; the second and third read only milestones and tasks being made milestones (the shipped code). Within this machine's noise there is no difference from main; every save stays within its budget.
