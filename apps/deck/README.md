# Coreline Deck

The tray app on each workstation (ADR-0047, ADR-0049): it signs in, shows which programs are connected, lists your projects with the software each allows, and starts that software with the project's variables. It runs the agent (`apps/agent`) as its child, which serves the plugins inside the software over localhost.

Electron on every OS. The agent runs on Electron's own Node (`ELECTRON_RUN_AS_NODE`, child mode, see `apps/agent/README.md`): in development from `apps/agent/src/main.ts`, in the installer from one bundled file (`npm run bundle:agent`).

```bash
npm start -w @coreline/deck            # development; the server has to be running
npm run dist -w @coreline/deck         # bundle the agent and build the installers for this OS (dist/installers)
```

- **Tray.** The icon color shows the status (blue online, amber offline, grey signed out); the menu opens Deck, shows the active task, signs out, and quits. Closing the window destroys it; Deck keeps running in the tray. Quitting from the tray stops the agent (its stdin closes; it is killed only if it has not exited within 5 s).
- **Sign-in.** The password is sent once and never written. The API key is encrypted with the OS key store (Electron `safeStorage`) into `api-key.bin` in Deck's own folder; `~/.coreline/agent.json` keeps the server, the user, `keyHash`, the local token for plugins, `views` and `apps`. A key left in `agent.json` by the old window is moved on start. Sign-out stops the agent, revokes the key, and removes this user's local copy (`~/.coreline/users/<hash>/`, or the file `cachePath` names). While the server is unreachable Deck stays signed in and the agent serves what it has saved.
- **Agent.** Deck restarts a crashed agent (1 s, doubling to 30 s); an agent the server refuses (401) is not restarted and Deck shows signed out. Its stderr is `~/.coreline/agent.log`. An old detached agent holding the port is asked to stop.
- **Start with the system** is on by default in the installed app (login items on Windows and macOS, `~/.config/autostart/coreline-deck.desktop` on Linux), with a switch in the window. Started this way, Deck stays in the tray.
- **Smoke check:** `coreline-deck --smoke <result.json>` (or `CORELINE_DECK_SMOKE`) starts with a throwaway config and a dummy key, checks the tray, the window, the agent and its exit, records memory, and exits 0 or 1 with the failing step in the JSON. CI runs it on every OS (`.github/workflows/deck.yml`).

Tests: `npm test -w @coreline/deck`. The launcher tests need `DATABASE_URL`, like the server tests; they drive `src/launcher.js` and the real agent with Node, not inside Electron.
