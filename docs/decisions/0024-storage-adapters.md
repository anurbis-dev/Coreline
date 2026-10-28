# ADR-0024: S3-compatible and Google Drive storage adapters

- Status: accepted
- Date: 2026-10-28

## Context

ADR-0003 and ADR-0013 put file bytes behind storage adapters, with only the server disk built. The owner wants to try the system on free hosting, where disks are small and the free cloud storage is Cloudflare R2 (10 GB, free egress) or Google Drive (15 GB). The resumable upload flow appends chunks and cuts back a broken one, which object storages do not support.

## Decision

- **Adapter interface narrowed to whole objects:** `put(key, stream, size)`, `read(key, range?)` (async), `stat`, `remove`, optional `localPath` and `signedUrl`. The disk adapter keeps `append` and `truncate` for staging.
- **Uploads are staged on the server disk** (the `files` volume) and are always resumable there. The worker processes the file from the disk (no download for ffmpeg), then moves the original and its renditions to the default storage (`moveFile`): copy, check sizes, switch the file row, delete the old objects. A failed move leaves the file readable where it was and is retried by a `files.move` job. Without a worker, completion moves the file right away.
- **S3-compatible adapter** (`apps/server/src/files/s3.ts`): Cloudflare R2, Backblaze B2, Wasabi, MinIO, AWS S3. AWS Signature V4 is implemented with `node:crypto` (about 100 lines, checked against AWS's published examples), so there is no SDK dependency. Bodies stream with exact lengths and `UNSIGNED-PAYLOAD`; objects over 1 GiB go up in 256 MiB parts streamed from the source without buffering. Path-style URLs by default, a key prefix for shared buckets.
- **Media from S3 goes straight to the reader:** the permission-checked, signed `/api/media` link answers with a redirect to a presigned URL that expires with it. With R2's free egress the server's bandwidth is not used for video playback. Range requests work on the presigned URL.
- **Google Drive adapter** (`apps/server/src/files/gdrive.ts`): one folder, files named by their storage key, ids cached in memory. Access is an OAuth client with a refresh token and the narrow `drive.file` scope (the app sees only what it created). `cuetrack storage gdrive-auth` runs Google's desktop sign-in flow, creates the folder, and prints the values for `.env`. Drive media is relayed by the server (Drive has no presigned links).
- **Configuration from the environment** (`STORAGE`, `S3_*`, `GDRIVE_*`; placeholders in `.env.example`, secrets only in `.env`). The disk storage is always configured: it stages uploads and keeps files written before another default was chosen. Several storages can be configured at once; each file remembers its own.
- **Administration:** `GET /api/admin/storage` (default storage, files and bytes per storage), `POST /api/admin/storage/check` (write, read back, range read, delete a small object), `POST /api/admin/storage/move` (move older files to another storage, through the worker). CLI: `cuetrack storage status|check|move|gdrive-auth`.
- **Tests:** in-memory S3 and Drive servers check signatures, tokens, exact lengths, ranges and multipart assembly; CI also runs the S3 adapter against a real S3-compatible server (SeaweedFS, with signature checks).

## Consequences

- A studio can start on disk and switch to R2 or Drive by changing `.env` and running `cuetrack storage move --to s3`.
- The disk must still hold files while they upload and are processed; it does not need to hold the library.
- Backups (`deploy/backup.sh`) cover the database and the files volume; objects in R2 or Drive are protected by those services, not by our backup. A copy-out tool can be added if the owner wants offline backups of cloud storage.
- Storage settings move to the admin panel together with the other M4 settings; the environment stays the way to configure a server without the UI.
- Drive is slower than S3 for many small files (one lookup per key until cached) and suits small studios and tests; R2 or another S3 service is the recommended production choice.
