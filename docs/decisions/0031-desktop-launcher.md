# ADR-0031: Desktop launcher window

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
- The main process starts the existing agent (`apps/agent`) as a child, or uses one that is already listening with the same local token. Plugins are unchanged: they still read `agent.json` and call the localhost API.
- The window lists `GET /api/me/projects`, then the agent's `GET /software?project=ID`, and starts a program with `POST /launch`. Project variables are the `env` map on that software entry. They are shown in the window and passed through on launch, including when the executable path comes from `apps` in the agent config (the path and explicit args stay as configured).
- UI strings go through the same translation rules as the web client. English only for now.
- The page is served on the `cuetrack://` scheme, not `file://`. Otherwise every file is a different origin, the content security policy blocks the modules, and the window stays blank.

## Consequences

- An artist signs in, picks a project they belong to, and starts the programs that project allows, with that project's variables.
- `npm ci` downloads Electron. `Dockerfile` installs only the server and worker workspaces, so the image does not gain Chromium.
- A second agent already bound to the configured port must be stopped before a different user can sign in on that machine. The window says so.
- Signing out revokes the `desktop` API key when the server is reachable, and removes it from `agent.json`.
