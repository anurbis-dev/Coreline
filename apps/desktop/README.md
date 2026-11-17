# Cuetrack desktop

The artist window (ADR-0031): sign in, pick a project you belong to, and start the software that project uses, with that project's variables (`env` on the software entry in the pipeline configuration).

The window is Electron. The API key stays in the main process. Plugins still talk to the agent on localhost; this app starts that agent.

The server has to be running.

```bash
npm start -w @cuetrack/desktop
```

Sign-in writes `~/.cuetrack/agent.json` (the password is not stored) and keeps any `views` and `apps` already there. Quit a manually started agent first if it is already using the port (7801 unless the file says otherwise).
