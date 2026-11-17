# Cuetrack desktop

The artist window (ADR-0033): sign in, pick a project you belong to, and start the software that project uses, with that project's variables (`env` on the software entry in the pipeline configuration).

The window is Electron. The API key stays in the main process. Plugins still talk to the agent on localhost; this app starts that agent.

The server has to be running.

```bash
npm start -w @cuetrack/desktop
```

Sign-in writes `~/.cuetrack/agent.json` (the password is not stored) and keeps any `views` and `apps` already there. Quit a manually started agent first if it is already using the port (7801 unless the file says otherwise).

The agent keeps running after the window closes, so panels in programs started from it keep working; its output is `~/.cuetrack/agent.log`. Sign-out stops it, drops the local token (every sign-in gets a new one), and removes this user's local copy (`~/.cuetrack/users/<hash>/`, or the file `cachePath` names). While the server is unreachable the window stays signed in and the agent serves what it has saved.

Tests: `npm test -w @cuetrack/desktop` (with `DATABASE_URL`, like the server tests). They drive `src/launcher.js` and the real agent with Node, not inside Electron.
