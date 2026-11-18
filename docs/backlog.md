# Working the backlog

The owner keeps the Coreline backlog in Coreline itself (ADR-0027): each item is a note in the project "Cuetrack" on the local server (http://localhost:3000). The project kept its name from before the product was renamed (ADR-0035): it is a record on that server, so the commands below look it up by that name. A session works through the open notes, replies on each, and marks it done. The owner checks and sets it to closed, or back to open with a reply saying what is still wrong.

## Statuses

| Status | Set by | Meaning |
|---|---|---|
| open | owner (new note, or a fix rejected) | to do |
| in_progress | agent, when starting | someone works on it |
| done | agent, after the fix is merged | waiting for the owner's check |
| closed | owner only | accepted; agents never set it and never reopen |

Only notes without `reply_to` are items; replies are the thread. Read the whole thread before working on an item: a reopened item's latest reply from the owner says what is wrong.

## Setup (once per machine)

The local server must run (`start-coreline.cmd`, or its old name `start-cuetrack.cmd`; ask the owner if `http://localhost:3000/health` does not answer). Then:

```bash
node tools/dev/setup-backlog.mjs --owner "Owner Name"
```

It is safe to run again. After pulling the rename to Coreline (ADR-0035), run `npm install` once if a command says a `@coreline/` package is missing (`start-coreline.cmd` does this by itself). It creates the project, the `claude` user (not an administrator, may only work with notes of that project), and its API key in `deploy/data/claude-api-key` (git-ignored, never commit or print it).

Every command below runs as `claude` with:

```bash
export CORELINE_SERVER=http://localhost:3000 CORELINE_TOKEN=$(cat deploy/data/claude-api-key)
P=$(node apps/cli/bin/coreline.js query project --filter '{"field":"name","op":"is","value":"Cuetrack"}' | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0)).records[0].id))')
ME=$(node apps/cli/bin/coreline.js whoami | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0)).user.person.id))')
ct() { node apps/cli/bin/coreline.js "$@"; }
```

## The loop

1. **List open items**, oldest first (a note without a status, for example one added in the grid, counts as open):
   ```bash
   ct query note --sort created_at --filter "{\"and\":[{\"field\":\"project\",\"op\":\"is\",\"value\":{\"type\":\"project\",\"id\":$P}},{\"or\":[{\"field\":\"status\",\"op\":\"is\",\"value\":\"open\"},{\"field\":\"status\",\"op\":\"is_null\"}]},{\"field\":\"reply_to\",\"op\":\"is_null\"}]}"
   ```
2. **Read each item's thread**:
   ```bash
   ct query note --sort created_at --filter "{\"field\":\"reply_to\",\"op\":\"is\",\"value\":{\"type\":\"note\",\"id\":ID}}"
   ```
   Pick the items to do now. If one is unclear, reply with a question (step 5) and leave it open; do not guess at product decisions.
3. **Start**: `ct update note ID --version V --set status=in_progress` (V is the note's current `version`; on exit code 4 query it again).
4. **Work** as AGENTS.md says: small PR per item or per closely related group, `/code-review`, green CI, merge, `docs/STATUS.md`.
5. **Reply** in English or, for the owner's convenience, in Russian (the owner reads it on the phone); say what changed, how to try it, and the PR link:
   ```bash
   ct create note --set "project={\"type\":\"project\",\"id\":$P}" --set "reply_to={\"type\":\"note\",\"id\":ID}" --set "author={\"type\":\"person\",\"id\":$ME}" --set "subject=Re: SUBJECT" --set "body=TEXT"
   ```
6. **Done**: `ct update note ID --version V --set status=done`. If the work could not be finished, reply why and set it back to open.

Never set `closed`, never delete notes, never edit the owner's notes other than their `status`.

## Safety

- The local database holds the owner's real notes. `start-coreline.cmd` dumps it on every start (`tools/dev/backup-local.ps1`, into `backups` in `%LOCALAPPDATA%\Coreline`, or in `%LOCALAPPDATA%\Cuetrack` while the data is still in the folder of the old name). Before anything risky on that database (a migration, a schema change), run the backup script by hand.
- Tests never use the local `cuetrack` database (the database keeps its name, ADR-0035): run them with `DATABASE_URL=postgres://cuetrack@localhost:5432/postgres`, they create and drop their own databases.
