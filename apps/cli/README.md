# cuetrack CLI

Manages the whole system through the HTTP API (ADR-0012): sign-in and API keys, schema, users, groups, roles, records, live changes. Every command prints JSON; exit codes are stable, so scripts, the desktop agent, and AI agents can use it.

```bash
npx cuetrack login --server http://127.0.0.1:3000 --login admin --password-stdin   # then type the password, Ctrl+D
npx cuetrack schema add-type shot --label Shot
npx cuetrack schema add-field shot code --label Code --type text --filterable
npx cuetrack create shot --set 'project={"type":"project","id":1}' --set code=sh010
npx cuetrack query shot --filter '{"field":"code","op":"contains","value":"sh0"}' --sort code --pretty
npx cuetrack watch task --filter '{"field":"status","op":"is","value":"ip"}'
```

For automation, create an API key (`cuetrack keys create NAME`) and set `CUETRACK_SERVER` and `CUETRACK_TOKEN`. `cuetrack help` lists every command.
