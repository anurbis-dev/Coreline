# coreline CLI

Manages the whole system through the HTTP API (ADR-0012): sign-in and API keys, schema, users, groups, roles, records, live changes. Every command prints JSON; exit codes are stable, so scripts, the desktop agent, and AI agents can use it.

```bash
npx coreline login --server http://127.0.0.1:3000 --login admin --password-stdin   # then type the password, Ctrl+D
npx coreline schema add-type shot --label Shot
npx coreline schema add-field shot code --label Code --type text --filterable
npx coreline create shot --set 'project={"type":"project","id":1}' --set code=sh010
npx coreline query shot --filter '{"field":"code","op":"contains","value":"sh0"}' --sort code --pretty
npx coreline watch task --filter '{"field":"status","op":"is","value":"ip"}'
```

For automation, create an API key (`coreline keys create NAME`) and set `CORELINE_SERVER` and `CORELINE_TOKEN`. `coreline help` lists every command. `cuetrack` is the command's old name and still works; the old `CUETRACK_*` variables are read when the `CORELINE_*` ones are unset (ADR-0035).
