# ADR-0056: Coreline Deck installs its updates and the Photoshop and Premiere panels by itself; update channels per person and workstation

- Status: accepted
- Date: 2026-12-07
- Extends: ADR-0053 (Deck releases and updates from the server), ADR-0052 (plugins loaded on launch), ADR-0049 (Deck on Electron)
- Supersedes in part: ADR-0053 "Compatibility" (an old Deck keeps running with a link) and the `updateMode` table for macOS; ADR-0052 "Photoshop, Premiere Pro: manual"

## Context

The owner's decision of 2026-12-07: everything happens automatically, with no extra user action. Concretely:

1. The Coreline panels for Photoshop and Premiere Pro are installed by Deck, not by hand.
2. Updates are mandatory and applied before work starts; while Deck runs, a required release is applied at once, a normal one at the next safe moment. The update must be complete and verified, never half-installed, retried on network errors, and Deck must restart itself without killing the programs the artist has open.
3. Self-update on every OS where Deck can own its files: Windows NSIS, Linux AppImage, and macOS without Squirrel.Mac. deb and rpm stay with the package manager.
4. Update channels, explained in plain words: a channel is a separate line of Deck versions; workstations on "beta" get a new version first, the rest of the studio later. An administrator puts people or workstations on a channel, and promotes a beta release to stable with one action.

Before this decision (ADR-0053) Deck downloaded updates in the background and installed them when it quit or on "Restart to update"; a Deck below the minimum showed "Update required" and kept running; macOS builds (ad-hoc signed, so Squirrel.Mac refuses them) and deb/rpm installs only offered a link; the channel was one studio setting. Photoshop and Premiere panels were loaded by hand through UXP Developer Mode (ADR-0052), and Deck said "install once" on their tiles.

## Options considered

**Installing the UXP panels without clicks**

1. **Adobe's Unified Plugin Installer Agent (UPIA)**, the command-line installer Creative Cloud puts next to itself (`.../Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/`), with a `.ccx` package: `/install file.ccx` on Windows, `--install` on macOS, `--list all`, `--remove name`. This is the route Adobe documents for installing plugin packages outside the Marketplace, including by administrators deploying in-house plugins; it registers the plugin for the host exactly as Creative Cloud does, so the host loads it on its next start, in every UXP host and version that Creative Cloud supports.
2. **Copying into the UXP plugin folders and editing `PluginsInfo/v1/*.json`** ourselves. Undocumented, the format changes between UXP versions, the system-wide folder needs administrator rights, and a wrong entry can break other plugins.
3. **UXP Developer Tool / Developer Mode loading.** Needs the developer tool, a click per start, and is not meant for artists.
4. **Double-clicking the `.ccx`** (Creative Cloud opens and installs it). Works without UPIA but asks the user to confirm a plugin from outside the Marketplace.

**Self-update on macOS without a developer identity**

1. **Squirrel.Mac** (electron-updater's macOS path): refuses any app not signed with a real identity. Out.
2. **Deck replaces its own app bundle from the release's zip**: same feed and metadata as every other OS (`latest-mac.yml` names the zip with size and sha512), no signature requirement, works anywhere the user can write.
3. **A pkg installer**: needs an administrator password on each update. Out.

**Where channels are chosen**

1. **A setting in Deck on each workstation.** Needs someone at every computer.
2. **On the server, per person and per workstation, read by Deck after sign-in.** One place, journaled, no visit to the workstation.

## Decision

UPIA with a `.ccx` built by Deck (option 1, with option 4 as the fallback); Deck's own bundle swap on macOS (option 2); channels on the server (option 2). In detail:

### Panels for Photoshop and Premiere Pro (`apps/deck/src/uxp-panels.js`)

- Deck ships the panels in its installer (`integrations/photoshop`, `integrations/premiere`, ADR-0052). It packs a folder into a `.ccx` (a zip with `manifest.json` at its root; Deck's own writer, `zip.js`, no dependency), in its data folder, one package per host.
- **When.** At every start, after the update check, Deck updates and repairs the panels it installed before. When a project's software list (the window, or the last project Deck showed, read at start) has Photoshop or Premiere installed on this computer and the project enables the Coreline plugin for it, Deck installs the panel. UXP has no per-launch loading, so an installed panel stays installed for every project; a project that disables the plugin only stops Deck from installing it.
- **Install, update, repair.** Deck records what it installed (`panels.json`: a sha256 of the plugin's files, the manifest version and name). It installs again when the files differ (a Deck update changed the panel; the old one is removed first, because the same manifest version is not installed over itself) or when UPIA's `--list all` no longer names the plugin (removed in Creative Cloud or by hand). A list in a format Deck does not recognise is not treated as missing. A UPIA run counts as success with exit code 0 and no failure in its output (UPIA reports some failures with exit 0).
- The manifests now have names of their own ("Coreline for Photoshop", "Coreline for Premiere Pro"), so the installer's list tells the two apart; the panel's label in the host stays "Coreline".
- **The tile** shows the state live (`panels` messages to the window): installed (with version), installing, not installed with the reason and "Try again", or "install" where Creative Cloud has to do it.
- **Fallback.** Without UPIA (Creative Cloud desktop not installed, which also means no Creative Cloud-managed host), Deck builds the `.ccx` and the tile's Install button opens it: Creative Cloud installs it after one confirmation. On Linux there are no such hosts.
- A development run (not packaged) does not touch the artist's Creative Cloud; the tile shows the ADR-0052 hint.
- The agent's `plugins[].loading` stays `manual` for these hosts (its API is unchanged); Deck adds `panel` to each such program in its own window.

### Mandatory updates (`apps/deck/src/updater.js`, `main.js`)

- **Before work.** With a stored session, Deck's start asks the server (below) and checks the feed before its agent starts (the launcher is held). A newer release is downloaded, verified and installed, and Deck restarts as the new version; the window shows "Updating Coreline Deck…" with progress meanwhile (a Deck started at login stays in the tray). The start waits at most 15 s for the server: an unreachable or slow server, or no session, does not hold work, and a check that finishes later follows the running rules below.
- **While running.** Deck checks every 30 minutes and after each sign-in. A release the server marks as required (this version is below `requiredVersion`) is installed at once and Deck restarts, even with programs connected. A normal newer release is downloaded and installed as soon as no program is connected to the agent (`GET /programs`, polled every 15 s while an update waits), or at Deck's next quit or start. "Restart now" stays as an optional shortcut. Deck restarts into the tray when it was in the tray, with its window when the window was open. With the window open (or from the tray's "Restart to update"), the window stays on "Installing…" until the installer takes over, and the Windows installer runs with its own progress window rather than silently, so the person sees the update through to the restart (2026-12-08); from the tray it stays silent.
- **Required version.** `requiredVersion` = the larger of the server's minimum (ADR-0053) and the version a release was published with as "Required" on Deck's channel (`deck_channels.required_version`). Publishing with "Required" sets it to that release; a later normal release keeps it while it is not above the new version; publishing an older release below it clears it (a rollback is never blocked).
- **Correct and complete.** Every update file is verified against the size and sha512 in `latest*.yml` before anything is replaced (electron-updater on Windows and Linux, Deck's own check on macOS); a mismatch is discarded and downloaded again. Windows: electron-builder's NSIS installer first moves the old version aside file by file and puts everything back if any file is locked, then installs; Deck has stopped its agent before it runs. AppImage: the new file is copied next to the old one and renamed over it in one step, keeping its name (the login item and shortcuts stay valid; electron-updater's own install deletes first and renames to the versioned name). macOS: two renames with the old bundle put back if the second fails (below). If the install cannot start, Deck starts its old version again rather than leaving the workstation without Deck.
- **Failures.** Network and download errors are retried after 5 s, 15 s, 30 s, 1, 2, 5, then every 10 minutes. A failed update of a version that is still allowed is invisible apart from a notice; Deck works on. A failed update while this version is below the required one shows "Coreline Deck must be updated" with the reason, Retry and the download link, and retries by itself; at start the agent does not start until it succeeds (or the requirement is lifted); while running, the window shows the error and the agent is left alone.
- **Restarting does not stop programs.** Programs started by the agent are detached processes (ADR-0052); restarting Deck restarts only its agent. Plugins re-register on their next heartbeat (15 s; the registry is in memory, ADR-0047) and the agent declares the Deck to the server again on reconnect (ADR-0050 presence replaces it).

### Self-update per OS and package

| Install | How it updates |
|---|---|
| Windows, NSIS (per user) | in place, electron-updater (differential download with blockmaps) |
| Windows, unpacked | developer build: no self-update, link to the download page |
| macOS, app bundle in a writable folder | in place, Deck's own updater (`mac-updater.js`) |
| macOS, opened from the disk image or App Translocation | moves itself to /Applications (or ~/Applications when /Applications is not writable) on first start, then as above |
| Linux AppImage | in place, electron-updater download, Deck's atomic same-name replace |
| Linux deb, rpm | the system's package manager (the studio's IT); Deck shows a link |
| development run | off |

**macOS in detail.** Deck reads `latest-mac.yml` from its feed, picks the zip for its architecture (arm64; a universal or suffix-less Intel zip otherwise), downloads it into its data folder, checks size and sha512, unpacks it with `ditto` into a folder next to the installed app (same volume, so the swap is a rename), checks that the unpacked app's `CFBundleShortVersionString` is the version the feed named, and removes `com.apple.quarantine` from the files it downloaded itself. On install it renames the installed app aside, renames the new one into its place (putting the old one back if that fails), and a detached shell waits for Deck to exit, removes the old bundle and opens the new one. When the folder of the installed app is not writable (an administrator put it in /Applications), the update goes to ~/Applications and the login item follows it (Deck registers its login item again at every start). The disk-image move uses the same swap; a newer or equal Deck already in Applications is started instead of being replaced.

**Linux packages.** The /deck page recommends the AppImage on Linux (it already did) and says that the deb and rpm are for studios whose IT installs and updates software with the package manager, which then updates them.

### Update channels

A channel is a separate line of Deck versions; workstations on "beta" get a new version first, the rest of the studio later.

- **Data.** `deck_channel_assignments (user_id | device, channel)`, one row per person or workstation; `deck_devices (device, name, user_id, version, platform, arch, last_seen)`, the workstations whose Deck asked for its channel, so an administrator can pick one. Migration `0022_deck_update_channels.sql` adds only a nullable column and new tables.
- **Which channel a Deck follows.** Its workstation's assignment, else its person's, else the studio channel (`deck.channel`, default `stable`). An assigned channel is followed only while it serves a release at least as new as the studio channel's: a beta workstation gets new versions first and never stays behind the rest of the studio (when stable passes beta, beta workstations follow stable until beta is ahead again).
- **Deck reads it after sign-in:** `GET /api/deck/channel?device=&version=&name=&platform=&arch=` (signed in) answers `{ channel, assigned, version, minimumVersion, requiredVersion, feed, downloadPage }` and records the workstation (operational data like a session's last use, not a journal event). A server before this decision answers 404 and Deck falls back to the public `/api/deck/compat`, which now also carries `requiredVersion` for the studio channel. The workstation id is the agent's `device.json` (ADR-0050); Deck creates it in the same format when it needs it before the agent has run.
- **Admin.** "Coreline Deck" section: the channel help sentence above; people and workstations with their channel and "Change channel"; publish dialogs with "Required"; "Promote to stable" on a release that beta serves and stable does not. `PUT /api/admin/deck/assignments { user | device, channel | null }` writes a `_deck` journal event (`assignment: [before, after]`); `PUT /api/admin/deck/channels/:channel { version, mandatory? }` journals `required: [before, after]` when it changes. CLI: `coreline deck release promote VERSION [--from beta] [--to stable] [--mandatory]` (checks that the release is what `--from` serves, then publishes it, one journaled event), `--mandatory` on `deck release publish`, `coreline deck channels`, `coreline deck channel set CHANNEL --user LOGIN|ID | --device ID`, `coreline deck channel clear ...`.

### CI

`deck.yml` builds each OS a second time with the next patch version (`CORELINE_DECK_VERSION`, `-c.directories.output=dist/update`; Windows NSIS, macOS zip, Linux AppImage) and runs `--smoke-apply-update` in the built app (`scripts/apply-update-smoke.sh`): the installed old version (the NSIS install on Windows, the app copied into a writable Applications folder on macOS, the AppImage in a folder of its own on Rocky 8) serves the new build's files from a stub server that requires that version, runs the same start check as a real start, downloads and verifies the update, installs it and restarts; the restarted app finds the marker left in its data folder and writes its own version. The job passes only when that version is the new one (and, for the AppImage, the folder still holds one file under the old name). Pull request builds get the same ad-hoc macOS signature as builds of main (`CSC_FOR_PULL_REQUEST`), so the app the update installs starts on Apple silicon.

## Consequences

- An artist does nothing: Deck installs and updates itself and its Photoshop and Premiere panels. The first panel install needs Creative Cloud desktop (always there with Creative Cloud-managed hosts); without it the tile offers one-click Install.
- A Deck can no longer stay behind on a self-updating install: a newer release reaches it at its next start, a required one within half an hour. Starting Deck with a newer release on the server costs the download and a restart before work starts (the window shows progress).
- "Required" is a strong tool: a required release restarts Deck while programs are connected (they keep running and reconnect within seconds).
- deb and rpm installs and unpacked builds still update outside Deck; the download page says so.
- The CI update check found that ADR-0053's NSIS detection looked for `Uninstall Coreline Deck.exe`, while electron-builder names the uninstaller after the package file name (`Uninstall coreline-deck.exe`): installed Windows Decks had been treated as unpacked and never updated themselves. Deck now accepts both names; a Windows Deck from before this decision updates once by hand (from the download page) and by itself from then on.
- UPIA's output format is not a published contract: Deck parses its list loosely and treats an unknown format as "trust the record". A host test with real Photoshop and Premiere is still to do (no DCC runs in CI).
- Deck needs the workstation's id before its agent starts; it creates `device.json` itself when missing, in the agent's format.
- The admin sees every workstation that asked for updates, with version and last user: also a simple inventory of Deck versions in the studio.

## Amendment (2026-12-07): a launch waits for its panel; the panel tells when Coreline is off

**Context.** Two gaps remained. A launch could start Photoshop or Premiere before Deck had installed (or updated) the panel, so the artist opened the program without it; Deck installed panels only for the last project it showed. And a UXP panel, once installed, is there for every project, including one whose configuration switches the Coreline plugin off, where it offered task actions as if nothing were different.

**Who waits for whom.** Launches run in the agent (`POST /launch` from Deck's window, the web's `launch` command through the sync socket, ADR-0050); the installer belongs to Deck. Options: (1) Deck checks before it forwards a launch: covers only Deck's own window, not web commands, which never pass through Deck. (2) The agent installs panels itself: duplicates the UPIA code and its record in a second process. (3) **The agent asks Deck over the child channel**, whose further stdin lines ADR-0047 reserved for later use. Chosen: (3).

- **Protocol.** The handshake gains an optional `answers: ["panel"]`: the request kinds the shell answers. The agent writes `{"event":"request","id":N,"kind":"panel","app":"photoshop","project":7}` on stdout; Deck answers on stdin with `{"reply":N,"ok":true,"result":{"status","version","message"}}` (or `ok: false` with an error). The agent asks only for kinds the shell named, so an agent run by hand, or by a shell that answers nothing, never waits. Contract in `apps/agent/README.md`, "Requests to the shell"; code in `apps/agent/src/child.ts` (`ShellChannel`) and `apps/deck/src/agent-process.js` (`answer`).
- **When the agent asks.** Before it starts a program whose project enables the Coreline plugin with `loading: manual` (Photoshop and Premiere), in the project's context. Deck answers at once when this run already found the panel installed (or cannot install it here: no installer, a development run, or Creative Cloud must confirm), waits for an install or start-up check already running, and installs otherwise (also once more after a failure).
- **Time limit.** The agent waits at most 20 s, and for a web command never later than 2 s before the command's deadline (a launch's deadline is 29 s after the server sent it), so the program always starts. The launch answer and the command result carry `panel: { status, version, message }`; `timeout` means the program started without the panel and Deck finishes the install for the next start. Deck's tile says "Installing the Coreline panel…" while its own launch waits, and the reason under the grid when the program started without a ready panel.
- **Fewer waits.** After its start and after a sign-in, Deck reads the software of each of the person's projects (the last one shown first; one agent call each, stopping once both panels are handled) and installs the panels they need. A failed install is not retried in that pass: the next launch or Try again does.

**The panel when Coreline is off.** The agent remembers the project it last started each program in and answers `GET /plugins?program=KEY[&project=ID]` with the plugins that project enables (`enabledPlugins` from `packages/shared`, the same rule as launches). The panel asks about the active task's project (the task its actions act on), else the project Photoshop or Premiere was last started in; UXP has no process environment, so the launch's `CORELINE_*` variables cannot reach it. When the project lists the program and its plugins leave `coreline` out, the panel shows "Coreline is switched off for this project in the project configuration" (the integrations' string table) instead of the task actions; the task list and Use stay, so a task of another project can still be picked. A project that does not list the program, no project at hand, or an agent that cannot answer shows no notice. The pure logic is `projectOf`, `corelineOff` and `corelineState` in `integrations/common/actions.js`.

**Consequences.** A launch into a project that needs a panel may take up to 20 s longer the first time (usually it does not wait: the start-up pass installed the panel). The web shows the command's result as before; showing `panel` there (and a progress line while the command waits) is left to the web client.
