# ADR-0005: Install, backup, and S3 service in the stack

- Status: accepted
- Date: 2026-10-27

## Context

Stage 0 requires an install script and a single data archive to move between a local machine and a rented server. The planned S3-compatible service for development, MinIO, no longer publishes community Docker images, so the stack failed to start.

## Options considered

1. Replace MinIO with another S3-compatible server now (SeaweedFS, Garage, RustFS).
2. Run no S3 service until a feature needs it. MVP file storage is server disk and Google Drive (ADR-0003); S3 is for web versions of media, which come after MVP.

## Decision

- Option 2. The stack is PostgreSQL plus the server. Server-disk storage lives in the `files` volume. An S3-compatible service is chosen when the media stage starts, with license and maintenance checked at that time.
- Bash scripts in `deploy/`: `install.sh` (generates per-server secrets, builds, starts, waits for `/health`), `backup.sh` (online `pg_dump` in custom format plus a tar of the files volume, one archive with a manifest), `restore.sh` (safety backup first, then replace).
- `tools/e2e/install-move-restore.sh` runs the full move scenario with two instances on one machine; CI runs it on every pull request.

## Consequences

- Backups are online; files changed during the dump may be newer than the database. References in the database never point to files that did not exist yet at dump time, except files deleted during the backup window. Good enough for MVP; revisit with scheduled backups.
- No image registry yet: the server image is built on the target machine from a checkout. Prebuilt images come with central updates (after MVP).
- Verification on a real rented VPS is still to be done once the owner picks a provider.
- HTTPS: `install.sh --domain NAME` adds a Caddy reverse proxy (Compose profile `https`) with automatic Let's Encrypt certificates, binds the server to 127.0.0.1, and turns on secure cookies and proxy-aware client addresses. Caddy was chosen over nginx + certbot because certificates need no extra tooling or cron.
