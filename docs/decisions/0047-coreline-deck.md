# ADR-0047: Coreline Deck, one tray app on Tauri

- Status: accepted; shell choice superseded by ADR-0049 (Electron on every OS), after the Linux check failed on Rocky 9 (see "Linux check result")
- Date: 2026-12-02
- Supersedes: the shell choice and the agent's lifetime in ADR-0033; everything else in ADR-0033 stays

## Context

On a workstation, Coreline is two programs today: the Electron window `apps/desktop` (sign in, projects, start software with project variables, ADR-0033) and the windowless agent `apps/agent` (local cache, localhost API for the DCC plugins, ADR-0011, ADR-0032). The window starts the agent, which runs detached and outlives it. There is no tray icon and no start with the system.

The owner's product model: people work in the web client in a browser; on the workstation one app sits in the tray and connects the software. It shows which programs are connected, which projects the person can use, and what they can start in each project's environment. Tasks are opened and work is published from the plugins inside the software, through this app.

Operating systems: mostly Windows, some macOS, and Linux must be supported because some studios run on it entirely.

Electron costs, for an app that is always running on a machine where memory belongs to Maya, Houdini or Nuke: an installer and each update over 100 MB (a whole Chromium), tens of MB in the background and 150 to 300 MB with the window open, and Chromium security releases to follow.

## Options considered

1. **Keep Electron.** One runtime (the agent runs on Electron's own Node). Costs above.
2. **Tauri 2.** A Rust shell on the system web view (WebView2 on Windows, WKWebView on macOS, WebKitGTK 4.1 on Linux). About 10 MB, 20 to 40 MB of memory; official plugins for tray, start with the system, single instance, updater; the OS credential store for secrets. Needs a Rust toolchain in CI. On Linux it depends on WebKitGTK 4.1: present on Rocky / RHEL 9 and Ubuntu 22.04 and later, not packaged on RHEL 8, which the VFX Reference Platform still allows.
3. **Wails (Go).** The same idea as Tauri with a smaller ecosystem.
4. **Electrobun (Bun and the system web view).** TypeScript all the way, but too young to ship to studios.
5. **A native app per OS.** Three code bases.

Rewriting the agent in Rust or Go was rejected for every option: the agent evaluates the filter language in JavaScript, and AGENTS.md rule 4 allows one implementation shared with the server (`packages/shared`).

## Decision

**Name.** The workstation app is **Coreline Deck** ("Deck"). In docs and talk: *web* is the browser client, *Deck* is the tray app, *plugins* are the panels inside the software. In code, `apps/agent` keeps its name as Deck's background service (users never see it); the Electron `apps/desktop` is replaced by `apps/deck`.

**Shell: Tauri 2** (option 2), with the agent unchanged in TypeScript, shipped next to the shell as a Node single executable application (Node SEA; `node:sqlite` is built in). The shell is thin Rust:

- tray icon with status (online, offline, signed out) and a menu: open Deck, the active task, start a program per project, sign out, quit;
- the window, in the same vanilla JavaScript and i18n catalogs as the web client: connected programs, the person's projects, and per project the software it allows, with launch;
- start with the system (on by default, a switch in the window), one instance per user session, the updater;
- the API key in the OS credential store (Windows Credential Manager, macOS Keychain, Secret Service on Linux) instead of `agent.json`, handed to the agent when the shell starts it. The local token for plugins stays in `agent.json` (mode 600), because plugins read it there.

**Agent lifetime.** Deck is the long-lived process now, so the agent is Deck's child: it starts with Deck and stops when Deck quits from the tray (an explicit "disconnect the software"). This replaces ADR-0033's detached agent, which existed only because the window was closed after a program started. Settled in implementation: Deck starts the agent with `--child`, hands the API key over as a JSON line on the agent's stdin (never on the command line or in the environment, where other processes and launched programs could see it), and keeps that pipe open; the agent stops when the pipe closes, which works the same on every OS when Deck quits or is killed. The agent reports readiness as JSON lines on stdout. The contract is in `apps/agent/README.md`.

**Connected programs.** Plugins report themselves to the agent (program, version, project, task) and keep the connection alive; the agent lists them on its localhost API for the window. New in the agent and in `integrations/common`. The registry is in memory (plugins register again after an agent restart): a plugin repeats `POST /programs` every 15 s, the interval the agent answers with, and an entry silent for three intervals is dropped, so a crashed program disappears without a goodbye. Changes reach the window over the agent's existing `/events` stream. Routes in `docs/API.md`.

**Web to Deck.** Buttons in the web client that act on the workstation (open a task in a program, start software) go through the server: the web client sends the command, the server delivers it to that person's Deck over the agent's WebSocket. The browser never calls the agent on localhost (ADR-0011 refuses requests with an `Origin`; browsers also put localhost behind a permission prompt).

**Linux check, before any Deck feature work.** A CI job builds Deck for Windows, macOS and Linux and starts the Linux build headless (Xvfb) on Rocky 9 and Ubuntu 22.04 (start, tray, open the window, agent answers), and tries the AppImage on Rocky 8. If Rocky 9 or Ubuntu fail, this ADR is reopened. If only Rocky 8 fails, the supported Linux baseline is RHEL 9 class and later, written in the install docs, unless the owner names a studio that needs RHEL 8.

**Linux check result (2026-12-02, PR #117, `.github/workflows/deck.yml`).** Windows, macOS and Ubuntu 22.04 pass: build, start, tray, window, page script, the agent (a Node single executable, in child mode) reports `ready` and answers `GET /status`, and exits by itself when Deck closes its stdin. Ubuntu 22.04 passes from the `.deb` with only its declared runtime dependencies under Xvfb. **Rocky 9 fails, so this decision was reopened; ADR-0049 replaces the shell with Electron.** RHEL 9 does not package WebKitGTK 4.1 at all: BaseOS, AppStream, CRB and EPEL have only `webkit2gtk3` (the 4.0 API, libsoup 2), so the `.rpm` cannot install (`nothing provides libwebkit2gtk-4.1.so.0`). The AppImage, which carries its own WebKitGTK 4.1, cannot start either: it is built on Ubuntu 22.04, the oldest system that has WebKitGTK 4.1, and its libraries need glibc 2.35 and GLIBCXX_3.4.30, while RHEL 9 has glibc 2.34. Rocky 8 fails the same way (glibc 2.28). Installer sizes: Windows NSIS 23 MB, macOS dmg 37 MB, Linux deb and rpm 44 MB, AppImage 114 MB. Idle memory on Ubuntu 22.04 under Xvfb with software rendering (PSS): Deck with its WebKit processes about 245 MB, the agent about 53 MB.

**Migration.** `apps/desktop` (Electron) stays working until Deck covers its features (sign in, projects, software, launch, offline start), then it is removed in one PR. Config paths (`~/.coreline`, `agent.json`, `users/<hash>/`) and the plugins do not change.

## Consequences

- Smaller installs and updates, less memory on artists' machines, secrets out of a file, a visible status in the tray, and the software connection available as soon as the machine starts.
- CI gains a Rust toolchain and per-OS builds; installers need code signing on Windows and macOS (also true for Electron).
- Two runtimes in one install (the Tauri shell and the agent's Node), about 60 to 80 MB in total: the gain is memory, updates and security rather than size.
- Web view differences (Chromium on Windows, WebKit on macOS and Linux) apply to Deck's window only, which is small and uses plain HTML, CSS and JavaScript.
- Order of work: the IndexedDB cache of the web client (ADR-0046 next step), then the Linux check, then Deck.
