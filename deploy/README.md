# Deploy

The same Docker Compose stack runs on a local machine and on a rented server (Linux with Docker Engine and Compose v2).

| Script | What it does |
|---|---|
| `install.sh [--port 3000]` | First run: generates secrets into `deploy/.env`. Every run: builds, starts, waits until `/health` is ok. Also used for updates. |
| `backup.sh [dir]` | One archive with the database dump and stored files, server keeps running. Default dir `deploy/backups/`. |
| `restore.sh <archive> --yes` | Takes a safety backup first, then replaces the database and files with the archive. |

Move to another server:

```bash
# old server
deploy/backup.sh                      # prints the archive path
scp deploy/backups/cuetrack-backup-*.tar new-server:

# new server, inside a checkout of the repository
deploy/install.sh
deploy/restore.sh ~/cuetrack-backup-*.tar --yes
```

Secrets are generated per server and are not part of the archive. `CUETRACK_INSTANCE=<name>` runs a separate instance on the same machine (used by `tools/e2e/install-move-restore.sh`, which CI runs on every pull request).

`docker-compose.dev.yml` only starts PostgreSQL for local development.
