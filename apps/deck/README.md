# Coreline Deck

The tray app on the workstation (ADR-0047): a Tauri 2 shell (`src-tauri`, thin Rust) with a plain HTML, CSS and JavaScript window (`src`, no build step, strings in `src/locales/en.json`). Deck starts the agent (`apps/agent`, built as a Node single executable) in child mode (`--child`, the API key over stdin; see the agent README) and stops it on Quit by closing its stdin. Until the key moves to the OS credential store, Deck takes it from `agent.json`, where the Electron window keeps it.

Skeleton for now: a tray menu (Open Deck, Quit), a placeholder window, start with the system (on by default), one instance per user session.

## Build

Needs a Rust toolchain and, on Linux, WebKitGTK 4.1 and libayatana-appindicator development packages (see `.github/workflows/deck.yml`).

```sh
npm run build -w @coreline/deck     # the agent executable (apps/agent/dist), then the installers in src-tauri/target/release/bundle
npm run dev -w @coreline/deck       # the agent executable, then a debug Deck
```

## Smoke check

`coreline-deck --smoke <result.json>` starts Deck with a throwaway agent config (an unreachable server), checks the tray, the window, its page, that the agent reports `ready` and answers `GET /status`, and that it exits by itself once its stdin closes (as when Deck quits or is killed), writes the steps as JSON and exits 0, or 1 with `failedStep` named. On Linux the result also has the idle memory (PSS). CI runs it on Windows, macOS, Rocky Linux 9 and Ubuntu 22.04, and tries the AppImage on Rocky Linux 8.
