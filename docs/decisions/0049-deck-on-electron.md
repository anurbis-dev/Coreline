# ADR-0049: Coreline Deck on Electron

- Status: accepted
- Date: 2026-12-03
- Supersedes: the shell choice (Tauri 2) in ADR-0047; everything else in ADR-0047 stays

## Context

ADR-0047 chose Tauri 2 for Coreline Deck, the tray app on each workstation, on the condition that a Linux check passed: the built app must install and start headless on Rocky 9 and Ubuntu 22.04, and the AppImage was to be tried on Rocky 8.

The check failed (PR #117, recorded in ADR-0047, "Linux check result"):

- RHEL 9 and its rebuilds do not package WebKitGTK 4.1 at all. BaseOS, AppStream, CRB and EPEL have only `webkit2gtk3` (the 4.0 API on libsoup 2), so Tauri's `.rpm` cannot install (`nothing provides libwebkit2gtk-4.1.so.0`).
- The AppImage, which carries its own WebKitGTK 4.1, has to be built on Ubuntu 22.04, the oldest system that has it, and then needs glibc 2.35 and GLIBCXX_3.4.30. Rocky 9 has glibc 2.34, Rocky 8 has 2.28. Both fail.
- Most Linux VFX studios run Rocky or Alma 8 and 9 (the VFX Reference Platform still allows the RHEL 8 class).

The same check measured what Tauri would have saved: Deck with its WebKit processes used about 245 MB (PSS) idle on Ubuntu under Xvfb, and the agent as a Node single executable is about 85 MB on disk. The gains that motivated Tauri were small next to losing the studios' Linux.

## Options considered

1. **Tauri with WebKitGTK built for RHEL 9 by us.** Shipping and patching a browser engine for one OS family, still no RHEL 8.
2. **Tauri on Windows and macOS, something else on Linux.** Two shells and two sets of bugs for one small window.
3. **Electron on every OS.** Chromium inside the app, so no system web view is needed: Electron's Linux builds run on glibc 2.28 class systems. The agent runs on Electron's own Node, so there is no second runtime. Costs: installers over 100 MB, Chromium security updates to follow, more memory than a system web view.
4. **A native app per OS.** Three code bases for a tray icon and one window.

## Decision

**Electron on every OS** (option 3). The owner decided it once the Linux check failed.

- **The agent runs on Electron's Node.** Deck starts its own executable with `ELECTRON_RUN_AS_NODE=1` and `--child`; no Node executable is shipped. In development Deck runs `apps/agent/src/main.ts` (Electron's Node strips the types). Node strips types only outside `node_modules` and never inside an asar archive, so the installer carries the agent as one CommonJS bundle made with esbuild (`apps/deck/scripts/bundle-agent.mjs`, the bundling half of PR #117's build) in its resources folder, outside the asar.
- **Everything else from ADR-0047 stays.** Tray icon with status (online, offline, signed out) and a menu (open Deck, the active task, sign out, quit); start with the system, on by default, with a switch in the window; one instance per user session; the agent as Deck's child in child mode (the API key as one JSON line on stdin, JSON events on stdout, the agent stops when its stdin closes); the API key in the OS credential store; connected programs; web to Deck through the server.
- **Lifecycle.** Closing the window destroys it (not hides it), so an idle Deck runs no renderer; the tray opens a new one. Deck quits only from the tray menu, or when the system ends the session. Quitting closes the agent's stdin and kills it only if it has not exited within 5 s. An agent that crashes is started again after 1 s, doubling per crash in a row up to 30 s (an agent that ran a minute counts as healthy again). An agent that reports `unauthorized` is not restarted: Deck shows signed out and forgets the key.
- **Upgrade from the ADR-0033 window.** That window started the agent detached, and it may still hold the port. When Deck's child cannot take the port and an agent there answers with the config's local token, Deck asks it to stop (`POST /shutdown`) and starts its child again. Plugins keep finding the agent through `agent.json` as before.
- **The API key** is encrypted with Electron's `safeStorage` (DPAPI on Windows, the Keychain on macOS, the Secret Service or KWallet on Linux) and only the ciphertext is written, to Deck's own folder. A key found in `agent.json` is moved there on start and removed from the file (the other fields and mode 600 stay). On Linux without a Secret Service, `safeStorage` falls back to its "basic text" backend: Deck still works, logs a warning and shows a short notice in the window. The key is never put in argv, the environment, a log, or a plain-text file.
- **Start with the system.** Windows and macOS use the OS login items through Electron (`app.setLoginItemSettings`); Linux gets an XDG autostart entry (`~/.config/autostart/coreline-deck.desktop`; for an AppImage it points at `$APPIMAGE`). Started this way, Deck stays in the tray (`--hidden`).
- **Memory.** Hardware acceleration is off: the window is a small plain page, and without the GPU process an idle Deck used about 60 MB less on Windows.
- **Packaging** with electron-builder (MIT): NSIS on Windows (per user, no admin rights), dmg on macOS, AppImage, deb and rpm on Linux. `apps/desktop` is renamed to `apps/deck`; config paths (`~/.coreline`, `agent.json`, `users/<hash>/`) and the plugins do not change.
- **Verification.** `.github/workflows/deck.yml` builds the installers on Windows, macOS and Ubuntu 22.04 and runs `coreline-deck --smoke <result.json>`: a throwaway config with a dummy key in `agent.json`, then the key move, the tray, the window renders, the agent child reports `ready`, `GET /status` answers offline, memory with the window open and closed, and the agent exits by itself after Deck closes its stdin. On Linux the rpm is installed with only its declared dependencies and started under Xvfb on Rocky 9 and Rocky 8, the deb on Ubuntu 22.04, and the AppImage on Rocky 8.

**Result (2026-12-03, PR #122).** Every job passes: build and smoke on Windows and macOS (arm64); the deb on Ubuntu 22.04, the rpm on Rocky 9 and on Rocky 8 (each installed with only its declared dependencies), and the AppImage on Rocky 8, all under Xvfb. Installer sizes: Windows NSIS 115 MB, macOS dmg 115 MB, Linux AppImage 120 MB, deb 96 MB, rpm 86 MB. Idle memory of the packaged app (Deck's processes, then the agent):

| | Window open | Window closed | Agent |
|---|---|---|---|
| Linux, Rocky 9, Xvfb (PSS) | 203 MB | 165 MB | 48 to 51 MB |
| Linux, Ubuntu 22.04, Xvfb (PSS) | 187 MB | 148 MB | 46 to 49 MB |
| Windows (private bytes; working set) | 129 MB; 290 MB | 103 MB; 218 MB | 59 MB; 67 MB |
| macOS (RSS) | 390 MB | 287 MB | 73 MB |

Closing the window ends the renderer process (about 40 MB PSS on Linux). Compared with the Tauri check (about 245 MB PSS for Deck plus 53 MB for the agent on Ubuntu), Electron uses less on Linux with the window closed and about the same with it open.

## Consequences

- Supported Linux: Rocky / Alma / RHEL 8 and 9 and Ubuntu 22.04 and later, as the smoke jobs prove on every change to Deck or the agent.
- Installers are larger (see the job summaries of `deck.yml`) and Deck must follow Electron's releases for Chromium security fixes: an Electron update is a dependency bump that `deck.yml` checks on every OS.
- One runtime per workstation install: Deck and its agent are the same executable.
- Memory is kept low by destroying the window when it closes and by running without the GPU process; numbers per OS are in the smoke results.
- Code signing on Windows and macOS is still to do (true for any shell); until then macOS builds are ad-hoc signed and Windows shows the SmartScreen prompt.
- An auto-updater (electron-updater) is a later step; it needs a place to publish releases.
