# ADR-0055: CI minutes: public repository, cancel superseded runs, npm cache

- Status: accepted
- Date: 2026-12-04
- Related: ADR-0049 (Deck CI), ADR-0053 (release builds)

## Context

While the repository was private, GitHub Actions minutes were billed against the plan's 2000 minutes a month, with macOS minutes counted 10x and Windows 2x. The allowance ran out on 2026-12-04, four days into the month (November used about 550). Billed minutes for December 1 to 4, from job durations:

- `deck.yml`: about 1300 (macOS build 770, Windows 224, Linux build 152, four Linux smoke containers about 150), about 34 runs. Runs cancelled by a newer push were billed for the minutes they had used.
- `ci.yml`: about 630 over 228 jobs. A run kept going after a newer push to the same pull request.
- `install.yml`: about 200, on pull requests and again on every push to main.

## Options considered

1. **Run less** (Deck by hand only, type check merged into the test job, no Install on main). Fits the allowance but loses coverage: a broken installer or a broken deploy on main is no longer caught automatically.
2. **Pay for overage.** Keeps coverage, costs money each month.
3. **Make the repository public (chosen by the owner).** Standard GitHub-hosted runners, macOS and Windows included, are free for public repositories, so coverage stays as it was.

## Decision

The repository is public. Every check keeps running as before: `deck.yml` on pull requests and pushes to main that touch its paths, `ci.yml` with the type check and the tests as parallel jobs, `install.yml` on matching pull requests and on every push to main. On top of that, changes that cost no coverage:

- **Cancel superseded runs.** In `ci.yml`, `install.yml` and `deck.yml`, a newer push to a pull request cancels that pull request's run still in progress; only the newest commit can be merged anyway. Runs on main, and the CI runs Sync Sight calls, are never cancelled, so every commit on main is checked.
- **npm cache** in `ci.yml` (`actions/setup-node` `cache: npm`, keyed by `package-lock.json`), as `deck.yml` already had: `npm ci` downloads less.

## Consequences

- Faster feedback and less queueing when several commits are pushed in a row; runner time per pull request drops.
- Being public, the code is readable by anyone: secrets must never be committed (they never were: `.env` is git-ignored). Workflows triggered by pull requests from forks get a read-only token and no secrets; Sync Sight, the only workflow that writes, runs only on `repository_dispatch` and by hand from main.
- If the repository becomes private again, revisit option 1: Deck's macOS build alone costs about 80 billed minutes per run.
