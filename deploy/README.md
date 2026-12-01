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

Services: `postgres`, `server`, `worker` (media processing with ffmpeg, ADR-0013), and `caddy` (HTTPS, only with `--domain`). Files and media live in the `files` volume and are part of every backup. `WORKER_CONCURRENCY` in the env file sets how many files the worker processes at once.

`docker-compose.dev.yml` only starts PostgreSQL for local development.
