---
name: backlog
description: Work through the owner's Coreline backlog, kept as notes in the project "Cuetrack" on the local server. Use when the owner says "work the backlog", "разбери бэклог", "посмотри заметки" or similar.
---

# Work the backlog

1. Read `AGENTS.md`, `docs/STATUS.md` and `docs/backlog.md` (the loop, statuses, CLI commands).
2. Check the local server answers at http://localhost:3000/health; if not, ask the owner to run `start-coreline.cmd` (`start-cuetrack.cmd` is its old name and works too).
3. Run `node tools/dev/setup-backlog.mjs` once if `deploy/data/claude-api-key` is missing. If the CLI says a `@coreline/` package is missing, run `npm install` once (a checkout from before the rename to Coreline).
4. List open items and read their threads as `docs/backlog.md` shows, then tell the owner (in Russian) which items you will take now and in what order. Unclear items get a question as a reply and stay open.
5. For each item: set in_progress, do the work in a small PR (self-review with `/code-review`, green CI, merge), reply on the note with what changed, how to try it and the PR link, set done.
6. Never set closed, never delete or rewrite notes. Update `docs/STATUS.md` at the end.
