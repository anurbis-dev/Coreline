# ADR-0053: Coreline Deck releases and updates from the Coreline server

- Status: accepted
- Date: 2026-12-03
- Extends: ADR-0049 ("An auto-updater (electron-updater) is a later step"), ADR-0024 (storage adapters), ADR-0012 (CLI)

## Context

Coreline Deck (ADR-0047, ADR-0049) is installed on every workstation. It needs a first-time download and updates afterwards. The owner decided that the studio's own Coreline server serves both, for now: Deck's version should match the server's, and some studios are offline. Where the feed lives may change later, so it must sit behind one setting.

Constraints:

- Deck is Electron, packaged with electron-builder: NSIS on Windows (per user), dmg on macOS (ad-hoc signed until code signing is done), AppImage, deb and rpm on Linux.
- electron-updater's `generic` provider reads `latest.yml` (Windows), `latest-mac.yml`, `latest-linux.yml` (`latest-linux-arm64.yml`) from a base URL and downloads the files they name from the same place; Windows downloads only the changed blocks using `.blockmap` files of the new and of the installed version.
- Not every install can replace itself: a deb or rpm belongs to the system package manager and needs root; Squirrel.Mac refuses an update unless the app is signed with a real identity (an ad-hoc signature has no stable designated requirement); an unpacked build has no installer.
- Files go through the storage adapters (rule 9), every change writes a journal event (rule 2), permissions are on the server (rule 3), every server capability has a CLI command (ADR-0012).

## Options considered

1. **Static files on the server disk, served by Caddy.** No code, but outside the storage adapters, not journaled, no admin screen, and it needs shell access to the server.
2. **Releases as data in Coreline: upload through the existing resumable upload flow, keep the files as file rows in the storages, serve a generic feed per channel from the API.** Reuses chunked uploads, storage moves, presigned links to S3 and the admin and CLI patterns.
3. **An external host (GitHub Releases, a bucket).** Does not work for offline studios and decouples Deck's version from the server's. Kept possible behind the feed setting.

## Decision

Option 2.

**Data.** `deck_releases (id, version unique, notes, created_by, created_at)` and `deck_release_files (release_id, name, file_id, platform, arch, kind)`; `deck_channels (name, release_id, updated_by, updated_at)` points a channel (`stable`, `beta`, ...: `[a-z][a-z0-9-]{0,31}`) at a release. A release's files are ordinary `files` rows uploaded by the publishing administrator, so they live in whatever storage is the default (disk, S3, Drive) and can be moved like any other file. A file may belong to one release only. Names are checked: `latest*.yml` metadata, `.exe` (NSIS), `.dmg`, `.zip` (macOS update payload), `.AppImage`, `.deb`, `.rpm`, `.blockmap`; anything else is refused. Each metadata file's `version` must equal the release version, and every file it names must be in the release. The version is semver; when it is not given it is read from the metadata files, or else from the installer names (`coreline-deck-<version>-...`).

**Publish, roll back, retention.** Creating a release does not change what Decks get; publishing points a channel at a release, and rolling back is publishing an older release to the channel. Both are `PUT /api/admin/deck/channels/:channel` and write one `_deck` journal event (`{ channel: [name, name], version: [before, after] }`); creating a release writes a `create` event with its files, and retention writes a `delete` event per release it removes, in the same transaction as the change. After each create and publish the server keeps the newest `deck.keepReleases` releases (default 5) plus every release a channel points at, and deletes the others with their files and stored objects (objects are removed after the commit; a failed removal leaves a stray object, never a link to a missing one). Only administrators create, publish, or list all releases.

**Feed.** `GET /api/deck/updates/:channel/:name` serves the channel as electron-updater's generic provider expects: a `latest*.yml` from the release the channel points at, any other file by its name from that release, else from any kept release (Windows asks for the installed version's `.blockmap` to download only changed blocks, so kept releases keep serving theirs). Single byte ranges are answered with 206; Deck sets `useMultipleRangeRequest: false`, so it never sends multi-range requests. Files in an object storage answer with a 302 to a presigned URL that expires in an hour (electron-updater drops the `Authorization` header on a cross-origin redirect). Metadata is `no-cache`; files are immutable per name.

**Authentication: signed in, any user.** The feed and installers need a session cookie or a Bearer token (an API key), like every other `/api` route. A studio server is often reachable from the internet and its builds are its own business; nobody needs Deck before they have an account. The first download is from the web page by a signed-in user (the cookie works for the download link); Deck sends its API key as `Authorization: Bearer`. A signed-out Deck does not update; it updates after the next sign-in. Only `GET /api/deck/compat` is public, so a Deck can tell before signing in that it is too old for the server.

**Compatibility.** `GET /api/deck/compat` answers `{ minimumVersion, channel, feed, downloadPage }`. `minimumVersion` is the larger of a constant in the server code (raised when the server stops serving an older Deck protocol) and the setting `deck.minimumVersion`. A Deck older than it shows "Update required" in the tray and the window, with "Restart to update" once the download is ready, or a link to the download page where it cannot update itself. It keeps running: blocking the agent would stop plugins in the middle of work for no gain.

**The feed setting.** `deck.updateFeed` (default `null`) is the one place that says where Decks look for updates: `null` means this server (`/api/deck/updates/<channel>/`); a URL moves the feed elsewhere (`{channel}` in it is replaced). `deck.channel` (default `stable`) is the channel Decks follow. Deck learns both from `/api/deck/compat`, so moving the feed needs no new Deck build. Deck sends its API key only when the feed is on the server it is signed in to, never to another origin.

**Deck.** electron-updater (MIT) with the generic provider, configured at run time (`setFeedURL`), checks 30 s after start and every 4 hours, downloads in the background, and installs when Deck quits; the tray menu and the window show "Restart to update" once the download is done. `allowDowngrade` is on, so a rollback reaches the workstations: Deck follows what its channel serves. Where Deck cannot replace itself it shows "A new version is available" with a link to the download page instead, reading the version from the same metadata file. How Deck decides (`updateMode`):

| Install | Mode |
|---|---|
| Windows, NSIS install (the uninstaller sits next to the executable) | update in place |
| Windows, unpacked or portable | link to the download page |
| macOS, signed with a real identity, not running from a disk image or App Translocation | update in place |
| macOS, ad-hoc signed or unsigned (today's builds) | link to the download page |
| Linux AppImage (`APPIMAGE` is set) | update in place |
| Linux deb or rpm (`resources/package-type`), or anything else | link to the download page |
| Development run, smoke runs | off |

Because Deck quits with `app.exit` (ADR-0049 lifecycle), electron-updater's own install-on-quit hook never fires; Deck calls the installer itself after its agent has stopped (silently on quit, and starting Deck again for "Restart to update").

**Download page.** `/deck` in the web client, linked from the user menu: the installer for the visitor's OS and architecture first (from the browser's user agent, and its client hints for the architecture), every other installer below. `GET /api/deck/downloads?channel=` lists the channel's installers.

**From the web to a running Deck (first install).** Installing must be possible for anyone straight from the web: the page names the installer for this computer and the two or three steps, Deck starts after the install (the NSIS installer starts it; on macOS and Linux the person opens it), and Deck must offer sign-in to the same server already filled in. How Deck learns the server, options:

1. A small config file next to the installer: browsers download one file, so it never arrives next to the installer.
2. The server URL in the installer's file name, read by the installer or the first run: needs a custom NSIS script, does not survive a dmg (the app is copied out of it) or a package manager, and breaks the stable names the update feed needs.
3. A per-server installer built or patched on download: breaks the update signatures and blockmaps, and costs a build per server.
4. **A `coreline-deck://sign-in?server=<origin>` link** that the page offers after the install ("Connect Coreline Deck to this server"). Chosen: it works for every package type and every OS the same way, needs nothing in the installer, keeps installers identical for all servers (so updates and blockmaps work), also starts Deck when it is installed but not running, and works again later to connect a Deck to another server. electron-builder registers the scheme (NSIS registry entries, `CFBundleURLTypes` on macOS, the desktop file's `x-scheme-handler` for deb and rpm) and Deck registers itself on start where the installer could not (AppImage). The link only fills in the sign-in form; it never signs in or sends anything, and only `http` and `https` server addresses without credentials are accepted. The page also shows the address to type, for a browser that blocks the link.

The download page is linked from the user menu, and from the "Open in" menu when none of the person's Decks is online (ADR-0050 presence).

**Build.** electron-builder gets a `generic` publish entry with a placeholder URL so it writes the metadata files and blockmaps (it never uploads to a generic provider, and builds run with `--publish never`); macOS adds the `zip` target that the update needs. `deck.yml` uploads the metadata and blockmaps with the installers, and runs `coreline-deck --smoke-updates`: the packaged app reads a feed from a stub server and must see the newer version, through electron-updater and through the metadata check used for the download-page mode.

**CLI.** `coreline deck release publish <dir-or-files> [--channel stable] [--version V] [--notes TEXT] [--no-publish]` uploads the files (resumable), creates the release, and publishes it; `coreline deck release list`; `coreline deck release rollback <version> [--channel stable]`.

## Consequences

- A studio publishes a Deck release by downloading the `deck-*` artifacts of a `deck.yml` run into one folder and running `coreline deck release publish <folder>`. Nothing is published automatically.
- Today's macOS builds and deb and rpm installs show a link instead of updating themselves. macOS updates in place once code signing exists, without changes here.
- Rolled back releases downgrade the workstations on their next check.
- Releases take storage: about 500 MB per release for all platforms; `deck.keepReleases` bounds it.
- Moving the feed to another host later is one setting; a public host must then serve the same file layout.
- electron-builder's `detectUpdateChannel` is off: a prerelease version (such as `0.2.0-local.20261203`) still writes `latest*.yml`, because channels are folders on the server, not file names.
- On the owner's machine, `publish-deck.cmd` builds the Windows installer with a time-stamped version and publishes it to the local server (`tools/dev/publish-deck-local.ps1`).
- **One release version (2026-12-07).** The root `package.json` `version` is the Coreline release version and the one source of truth: the server reports it (`GET /health`, `apps/server/src/version.ts`; `CORELINE_VERSION` overrides it) and Deck is built with it (`apps/deck/scripts/build.mjs` passes it to electron-builder as `extraMetadata.version`, which names the installers and the update metadata). `deck.yml` builds through that script, so the installers of a commit carry that commit's server version and each server release ships a matching Deck. `CORELINE_DECK_VERSION` overrides the build version; `publish-deck.cmd` uses it for a time-stamped prerelease of the next patch (release `0.1.0` builds `0.1.1-local.20261203153000`; a `0.1.0-local` build would sort below its own release and so below the server's minimum Deck version, and Deck would call itself too old). `apps/deck/package.json` keeps the same version for development runs (`app.getVersion()`), and a test fails when the two differ. A release raises the root version and Deck's copy in one commit.
