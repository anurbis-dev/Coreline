# ADR-0033: Desktop launcher window

- Status: accepted
- Date: 2026-11-17

## Context

ADR-0018 detects the software a project uses and starts it with that project's `env`. The window that shows those programs was left open, with the shell undecided (Electron or Tauri, `docs/STATUS.md`). The agent already refuses every request that carries an `Origin` header, so a page in the system browser cannot call it. The API key must stay as hard to read as `~/.cuetrack/agent.json` (mode 600).

## Options considered

1. **Electron.** A window and a main process. The renderer talks only over IPC, so the API key and the agent token never enter the page and no website can call the agent. MIT license, fine for a closed-source app. Cost: a Chromium download in development and CI install. The server image does not install this workspace.
2. **Tauri.** A smaller binary, but a Rust toolchain this repository does not have.
3. **The system browser, or Edge app mode, loading HTML from the agent.** No new runtime. It would have to relax the Origin rule for the agent's own page, and any local user who can open the port could read a token baked into that page. That is weaker than the file mode the agent uses today.

## Decision

Option 1. `apps/desktop` is the window.

- Sign-in is `POST /api/auth/login` with `returnToken`. The password is not stored. The app creates an API key named `desktop` (or reuses the stored one for the same user) and writes it into `~/.cuetrack/agent.json`, keeping `views`, `apps`, `port`, and `localToken`. The session token is logged out after that.
- The main process starts the existing agent (`apps/agent`), or uses one that is already listening with the same local token. Plugins are unchanged: they still read `agent.json` and call the localhost API. The window logic is `src/launcher.js`, without Electron, so tests drive it; `src/main.js` only connects it to the window.
- **The agent outlives the window.** DCC panels (ADR-0032) depend on the agent, and an artist closes the launcher once the program is open. So the agent is spawned detached, with its output in `agent.log` next to the config (a pipe would break when the window quits), and closing the window quits only the window. The next window finds the agent by probing `GET /status` with the local token and reuses it. A tray icon that keeps the window process alive was the alternative; it adds a second long-lived process and platform tray code for no gain, because the agent is already the long-lived part. One window per computer (`requestSingleInstanceLock`): a second copy focuses the first.
- The window stops the agent with `POST /shutdown` on the localhost API (token required), also an agent it did not start. That happens on sign-out and before every sign-in. Sign-out is refused while the agent does not stop.
- Every use of the agent first checks that it answers; one that stopped is started again. A failed connection to the agent is reported as `agent_down`, not as an unreachable server.
- **Local data is per user.** The agent keeps its cache and the active task (`context.json`) in `<config folder>/users/<hash>/`, the hash of the server origin and the user id (the server's `GET /api/auth/me` answer when reachable, else the user the window stored, else a hash of the API key). An agent for another user or server never opens the previous user's cache, which would otherwise serve their records and fields (only records missing from the cache are fetched, and catch-up sends only changes). On top of that, sign-out removes the user's folder, signing in as another user or on another server removes the previous user's folder, and both remove the shared `cache.sqlite` and `context.json` of agents before this decision. `cachePath` in the config still names a file explicitly; `context.json` then sits next to it. This replaces the `~/.cuetrack/context.json` location in ADR-0032; plugins never read that file directly.
- Only a 401 signs the window out. An unreachable server keeps the session, shows the window offline with a retry, and still starts the agent, which serves the cache. The window opens at once and loads the stored session in the background.
- The agent saves the last software configuration of each project in its cache. While the server cannot be reached, `GET /software?project=ID` and `POST /launch` use that copy, so programs start with the project's variables. A program set under `apps` in the agent config also starts when nothing is saved yet, without project variables, as before projects had software. A refusal from the server (403, 404) is never answered from the copy.
- The window lists `GET /api/me/projects`, then the agent's `GET /software?project=ID`, and starts a program with `POST /launch`. Project variables are the `env` map on that software entry. They are shown in the window and passed through on launch, including when the executable path comes from `apps` in the agent config (the path and explicit args stay as configured).
- UI strings go through the same translation rules as the web client. English only for now.
- The page is served on the `cuetrack://` scheme, not `file://`. Otherwise every file is a different origin, the content security policy blocks the modules, and the window stays blank.

## Consequences

- An artist signs in, picks a project they belong to, and starts the programs that project allows, with that project's variables.
- `npm ci` downloads Electron. `Dockerfile` installs only the server and worker workspaces, so the image does not gain Chromium.
- A second agent already bound to the configured port with another token must be stopped before a different user can sign in on that machine. The window says so.
- Signing out revokes the `desktop` API key when the server is reachable, and removes it from `agent.json`. Signing in as another user revokes the previous user's key with that key itself.
- `agent.json` and its folder are created with modes 600 and 700, never briefly readable by others.
- The agent keeps running after the window closes until sign-out, a sign-in, or the end of the operating-system session. Programs started from it keep their panels.
- Nobody has run the agent inside Electron's own Node yet (TypeScript type stripping and `node:sqlite` in that Node version). The tests run it with the repository's Node.
