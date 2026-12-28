# Deploy

The same Docker Compose stack runs on a local machine and on a rented server (Linux with Docker Engine and Compose v2).

| Script | What it does |
|---|---|
| `install.sh [--port 3000] [--domain NAME]` | First run: generates secrets into `deploy/.env`, creates the `admin` user and prints its password once. Every run: builds, starts, waits until `/health` is ok. Also used for updates. |
| `backup.sh [dir]` | One archive with the database dump and stored files, server keeps running. Default dir `deploy/backups/`. |
| `restore.sh <archive> --yes` | Takes a safety backup first, then replaces the database and files with the archive. |

A new server starts ready to use (ADR-0044): on its first start it imports the starter schema (`templates/production-schema.json`: projects, people, departments, steps, episodes, sequences, assets, shots, tasks, versions, playlists, notes, published files, time logs), the notification rules, the roles Producer / Coordinator, Lead / Supervisor and Artist (`templates/roles.json`) and seven departments. `admin` holds the built-in Administrator role. A server that already has a schema is never changed by this; `coreline schema import` and `coreline roles import templates/roles.json` apply the files by hand.

## HTTPS on a rented server

1. Point a DNS name at the server (an A record, for example `coreline.studio.com`), and open ports 80 and 443.
2. `deploy/install.sh --domain coreline.studio.com`

Caddy then answers on HTTPS with a free Let's Encrypt certificate and renews it by itself; the server listens only on the machine itself, session cookies become `Secure`, and login limits see the real client address. Running `install.sh` later without `--domain` keeps these settings.

## Coreline Deck for the workstations

Workstations download Coreline Deck from this server (the user menu's "Download Coreline Deck", or `/deck`) and update from it (ADR-0053). To publish a release:

1. Run the **Deck** workflow on GitHub (Actions, Deck, Run workflow) for the commit you deploy, or take the run of that commit on `main`.
2. Download its `deck-windows`, `deck-macos` and `deck-linux` artifacts and unpack them into one folder (each holds the installers, `latest*.yml` and blockmaps).
3. Publish them as an administrator: `coreline deck release publish <folder>` (add `--channel beta` to try it on a test channel first, or `--no-publish` to upload only). The admin panel's "Coreline Deck" section does the same from the browser (choose all the files at once).

Decks install new versions by themselves (ADR-0056): at start, before any program connects (Deck shows "Updating Coreline Deck…" and restarts), and while running as soon as no program is connected; a release published as required (`--mandatory`, or "Required" in the admin panel) installs at once on every Deck of that channel below it. Windows (NSIS), macOS and the AppImage update themselves; deb and rpm installs are updated by the system's package manager (the /deck page recommends the AppImage on Linux and says so). Deck also installs the Coreline panels for Photoshop and Premiere through Creative Cloud. Programs keep running while Deck restarts.

A channel is a separate line of Deck versions; workstations on "beta" get a new version first, the rest of the studio later. To try a release on a few workstations first: `coreline deck release publish <folder> --channel beta`, put those people or workstations on beta (`coreline deck channel set beta --user LOGIN` or `--device ID`, or "Who gets which channel" in the admin panel; `coreline deck channels` lists the workstations seen), then `coreline deck release promote <version>` (or "Promote to stable") gives it to everyone. To undo a bad release, `coreline deck release rollback <older version>` (or "Publish" on the older release in the admin panel): workstations go back on their next check, within half an hour. The server keeps the newest 5 releases plus every published one (`deck.keepReleases`); about 500 MB per release for all systems, part of every backup. `coreline settings set deck.minimumVersion='"0.2.0"'` makes older Decks update at once.

On a local Windows machine without Docker, `publish-deck.cmd` builds the Windows installer from the checkout and publishes it to http://localhost:3000.

## Move to another server


```bash
# old server
deploy/backup.sh                      # prints the archive path
scp deploy/backups/coreline-backup-*.tar new-server:

# new server, inside a checkout of the repository
deploy/install.sh
deploy/restore.sh ~/coreline-backup-*.tar --yes
```

Secrets are generated per server and are not part of the archive. `CORELINE_INSTANCE=<name>` runs a separate instance on the same machine (the default instance keeps the Compose project name `cuetrack`, which its volumes are named after; ADR-0035) (used by `tools/e2e/install-move-restore.sh`, which CI runs on every pull request).

Services: `postgres`, `server`, `worker` (media processing with ffmpeg, ADR-0013), and `caddy` (HTTPS, only with `--domain`). Files and media live in the `files` volume and are part of every backup. `WORKER_CONCURRENCY` in the env file sets how many files the worker processes at once. EXR and other scene-linear files get colour-managed previews (ADR-0106) with the worker's own ffmpeg (4.4 or later, which the image has); nothing else needs installing. Their colour space and view are set in Admin → Settings → Preview colours.

`docker-compose.dev.yml` only starts PostgreSQL for local development.
