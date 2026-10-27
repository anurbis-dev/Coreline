# ADR-0015: Upload limits, fair media processing, and original retention

- Status: accepted
- Date: 2026-10-27

## Context

The owner asked for two things on top of ADR-0013:

1. Protection against overloading the media decoder, for example someone uploading files of tens of gigabytes.
2. An option to delete originals after decoding, since the studio keeps originals in the project's cloud storage and the web only needs the stream versions.

Today the only limit is a fixed 20 GB per file. The worker already processes a configurable number of files at a time (`WORKER_CONCURRENCY`, default 1).

Constraints:

- An uploaded original may be the only copy. Nothing in the system knows yet whether the studio cloud also has it.
- Limits must be editable from the admin panel (rule 1: configuration is data, not code), and every change goes to the journal (rule 2).

## Options considered

1. **Reject large files outright.** Simple, but studios do work with large plates and long renders. Rejection makes people work around the system instead of using it.
2. **Queue plus limits** (the usual approach for transcoding services):
   - a bounded number of ffmpeg processes;
   - fair ordering between users;
   - per-file and per-user upload limits;
   - a size and duration ceiling above which no previews are made.
   
   Overload turns into delay instead of failure.
3. **Per-user storage quotas.** Useful for a hosted multi-tenant service, but too much for one studio. It can be added later on the same settings table.

For originals:

1. **Delete right after processing.** Saves space soonest, but a failed or changed rendition cannot be rebuilt, and data is lost if the cloud copy does not exist.
2. **Keep by default; administrators may switch to "delete after N hours".** Only files that have previews are affected.

## Decision

### Settings

A `settings` table (key, JSON value, who and when) holds server-wide settings. Administrators edit it through `GET/PATCH /api/settings` and `cuetrack settings`. Each change writes a `_settings` event to the journal in the same transaction. Unknown keys and wrong value types are rejected. Defaults live in code, so a fresh install works with an empty table.

| Key | Default | Meaning |
| --- | --- | --- |
| `uploads.maxFileSize` | 20 GiB | Largest file one upload may declare. |
| `uploads.dailyBytesPerUser` | 200 GiB | Bytes one person may upload in 24 hours, counting finished files and unfinished uploads. Administrators are exempt. `0` means no limit. |
| `uploads.maxActivePerUser` | 20 | Unfinished uploads one person may have at once. |
| `media.maxProcessSize` | 50 GiB | Files above this are stored without previews. `0` means no limit. |
| `media.maxProcessDuration` | 3 hours | Videos longer than this are stored without previews. `0` means no limit. |
| `media.originals` | `keep` | `keep` or `delete`. |
| `media.deleteOriginalsAfterHours` | 24 | Delay before an original is deleted in `delete` mode. |

Users can read their own limits and what is left today at `GET /api/uploads/limits`, so the client can warn before uploading.

### Fair, bounded processing

- **Bounded:** at most `WORKER_CONCURRENCY` ffmpeg jobs run at once; everything else waits in the queue.
- **Low priority:** ffmpeg runs at low CPU priority (nice 10), so the API and database stay responsive while it encodes.
- **Fair:** each job gets a priority that drops with the number of the uploader's files still waiting. One person dropping 500 files does not hold back everyone else's single file.
- **Size and duration ceiling:** files above the size limit, or videos longer than the duration limit, are probed for their media info and marked `skipped = 'too_large'` without renditions. They download as originals.

### Originals

- In `delete` mode the worker sweeps every 10 minutes. It deletes the stored original of each file that:
  - is ready;
  - is a video or image;
  - has a `web` rendition;
  - was processed at least the configured number of hours ago.
- The file row stays. `original_deleted_at` is set, and `urls.original` is no longer offered.
- Other files (documents, archives, files without previews) are never deleted, because they have no other copy in the system.
- Switching back to `keep` stops future deletions. Deleted originals do not come back.

## Consequences

- An administrator can bound disk and CPU use without code changes.
- The client should read `/api/uploads/limits` and show the remaining quota.
- In `delete` mode, previews cannot be re-made later, for example with better settings. The admin panel must say so next to the switch.
- A later step can link a file to its location in the project cloud (path template, ADR-0003). The "open original" button can then point there after the server copy is gone.
