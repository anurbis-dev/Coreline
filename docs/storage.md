# File storage

Coreline keeps uploads on the server disk while they arrive and while previews are made, then moves finished files to the storage named by `STORAGE` in `.env` (ADR-0024). Each file remembers where it is, so switching storage later is safe.

| `STORAGE` | What | Good for |
|---|---|---|
| `disk` (default) | The server's `files` volume | One machine, enough disk |
| `s3` | Any S3-compatible service | Production; Cloudflare R2 has 10 GB free and free downloads |
| `gdrive` | A folder in a Google Drive | Small teams and tests (15 GB free per account) |

After changing `.env`, restart the stack (`docker compose -f deploy/docker-compose.yml up -d`), then check it:

```sh
coreline storage check s3        # writes, reads back and deletes a small object
coreline storage status          # files and bytes per storage
coreline storage move --to s3    # move files stored earlier on the disk
```

## Cloudflare R2

1. In the Cloudflare dashboard open **R2**, create a bucket (for example `coreline`).
2. **R2 → Manage API tokens → Create API token** with *Object Read & Write* on that bucket. Copy the access key id and secret.
3. In `.env`:

   ```
   STORAGE=s3
   S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
   S3_REGION=auto
   S3_BUCKET=coreline
   S3_ACCESS_KEY_ID=...
   S3_SECRET_ACCESS_KEY=...
   ```

Video and images are then delivered from R2 directly (short-lived signed links), not through the server.

3D models on the review screen are read by the browser with `fetch`, so the bucket needs a CORS rule (ADR-0040). Video and images do not need it. In R2: **bucket → Settings → CORS policy**:

```json
[{ "AllowedOrigins": ["https://coreline.example.com"], "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": ["Range"], "ExposeHeaders": ["Content-Length", "Content-Range"], "MaxAgeSeconds": 3600 }]
```

Use your server's address as the origin. Other S3 services take the same rule.

### In GitHub Codespaces

A codespace has no `.env`; it reads the same variables from Codespaces secrets.

1. On GitHub: **Settings → Secrets and variables → Codespaces → New secret** (your account, or the repository), and give the secret access to this repository. Add `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` with the values above. `STORAGE` and `S3_REGION` are not needed: `.devcontainer/start.sh` sets `STORAGE=s3` and `S3_REGION=auto` when `S3_BUCKET` is present.
2. Create a new codespace, or restart a running one (**Codespaces → … → Stop**, then open it again): secrets are read only when a codespace starts.
3. In the codespace terminal the start message ends with `File storage: s3 (bucket coreline, prefix 'codespaces/')`. Then check the connection:

   ```sh
   npx coreline login --server http://127.0.0.1:3000 --login admin --password-stdin < .devcontainer/admin-password
   npx coreline storage check s3
   ```

A codespace's database is disposable, so its objects go under `codespaces/` in the bucket and never mix with a real server's files there. Delete that folder in the R2 dashboard to clean up after a codespace is deleted. Add an `S3_PREFIX` secret to choose another prefix.

Other S3 services work the same way: Backblaze B2 (`S3_ENDPOINT=https://s3.<region>.backblazeb2.com`, `S3_REGION=<region>`), Wasabi, MinIO, AWS S3 (`https://s3.<region>.amazonaws.com`). Use `S3_PREFIX=coreline/` to share a bucket with other data.

## Google Drive

1. In [Google Cloud Console](https://console.cloud.google.com/) create a project, enable the **Google Drive API**.
2. **APIs & Services → OAuth consent screen**: type *External*, add your own Google account as a test user.
3. **Credentials → Create credentials → OAuth client ID**, type **Desktop app**. Copy the client id and secret.
4. On any computer with the `coreline` CLI:

   ```sh
   coreline storage gdrive-auth --client-id <id> --client-secret <secret>
   ```

   Open the printed link, sign in, allow access. The command creates a "Coreline files" folder in that Drive and prints `refreshToken` and `folderId`.
5. In `.env`:

   ```
   STORAGE=gdrive
   GDRIVE_CLIENT_ID=...
   GDRIVE_CLIENT_SECRET=...
   GDRIVE_REFRESH_TOKEN=...
   GDRIVE_FOLDER_ID=...
   ```

Coreline can only see the files and folder it created (`drive.file` access), never the rest of the Drive. While the consent screen is in "Testing" mode Google expires refresh tokens after 7 days; publish the consent screen (no review is needed for this access level) to keep the token.

## Notes

- Secrets live only in `.env`, which is never committed.
- `deploy/backup.sh` backs up the database and the files volume. Files in R2 or Drive are kept by those services.
