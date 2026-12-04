# ADR-0055: CI minutes budget: Deck builds on demand, one job for CI, no repeat runs

- Status: accepted
- Date: 2026-12-04
- Changes: ADR-0049 (Deck CI), ADR-0053 (release builds)

## Context

The repository is private, so GitHub Actions minutes are billed against the plan's 2000 minutes a month; macOS minutes count 10x and Windows 2x. The allowance ran out on 2026-12-04, four days into the month (November used about 550). Billed minutes for December 1 to 4, from job durations:

- `deck.yml`: about 1300 (macOS build 770, Windows 224, Linux build 152, four Linux smoke containers about 150). It ran on every push to a pull request or main that touched the agent, Deck, integrations, the shared package or the lockfile, about 34 times, and runs cancelled by a newer push were billed too.
- `ci.yml`: about 630 over 228 jobs. Type check and tests were two jobs, each with its own `npm ci` and its own rounded-up minute, and a run kept going after a newer push to the same pull request.
- `install.yml`: about 200. It ran on pull requests and again on every push to main.

## Options considered

1. **Make the repository public.** Actions minutes become free. A product decision for the owner, not taken here.
2. **Pay for overage.** Keeps everything, costs money each month.
3. **Run less (chosen).** Deck's code is already covered by its Node tests in `ci.yml`; the installer builds and packaged-app smoke tests matter before a release, not on every push.

## Decision

- `deck.yml` runs only by hand (`workflow_dispatch`, Actions tab), with the full matrix: before publishing a Deck release (its artifacts are what `coreline deck release publish` takes, ADR-0053), or when a change touches packaging, the Electron shell, or the plugins shipped in the installer.
- `ci.yml` checks types in the test job (one `npm ci`, one job), and a new push to a pull request cancels the run still in progress. Runs on main and the runs Sync Sight calls are never cancelled.
- `install.yml` runs on pull requests only (same paths as before), with the same cancellation; it no longer repeats on main after a merge.

## Consequences

- Expected spend is roughly 3 to 4 billed minutes per pull request push (CI) plus 2 when deploy-relevant files change, instead of 40 to 50 when Deck's paths were touched.
- A change that breaks the packaged Deck (electron-builder config, native modules, a plugin missing from the installer) is no longer caught automatically. Whoever changes those runs `deck.yml` by hand on the branch before merging, and every Deck release is built by a manual run anyway.
- The type check now waits for ffmpeg and the S3 server setup before it runs, so a type error is reported about a minute later.
- A merge that breaks the deploy scripts only in combination with another merged change is not caught on main; the next pull request touching those paths catches it.
