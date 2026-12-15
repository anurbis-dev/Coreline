# ADR-0067: Note cards and the note composer

- Status: accepted
- Date: 2026-12-15

## Context

Stage 12, A5 of `docs/plans/shotgrid-parity.md`. The notes pages (ADR-0027) show a note's subject, text, status and byline. "About" is plain text, and To, Cc and attachments are not shown. Writing a note is a plain form: no mentions, no files, one link.

Constraints:
- Rule 1: the note type and its fields are data. The pages already name the starter's `note` keys (`lib/notes.js`); anything new is read from the type's fields, not named.
- Permissions and the journal stay with the server's existing reads and writes (`/api/query`, `/api/columns`, `/api/batch`, the resumable uploads).
- Desktop first; the phone layout must not break.

## Decision

### Note cards (PR 1)

What a note links to is read from the note type's fields (`noteLinks`, `lib/note-cards.js`):
- **Links:** single links to records (and lists of records that are not people), such as "about" and "playlist". They are clickable chips to the record's page. The first is named plainly, the others with their field's label.
- **People:** lists of people, such as To and Cc. They show as chips after their field's label.
- **Files:** filled file and image fields (attachments).

The author, the reply link and the project are not repeated: they have their own place on the page.

The list's cards:
- show the first link's thumbnail (the record's own thumbnail sources, ADR-0028), read with one `POST /api/columns` per type for the cards on screen;
- open the note from anywhere on the card, while the chips and files inside open what they name (a stretched link under them);
- show pictures attached to a note small and inline, their signed addresses read only when the card scrolls into view;
- name other files with their size.

The note page shows the same chips with the thumbnail, and attachments large: pictures inline (the `web` rendition, opening the original) and other files as download links. Replies show their attachments too. Addresses come from `GET /api/records/:type/:id/files/:field`, so a file the reader may not see is not shown.

Reading the pictures:
- Addresses are kept while the page is open, and read again before their 6-hour signature runs out.
- A read the server refuses (403, 404) is kept as "not shown". A network failure keeps nothing and is tried again 10 s later, while the card shows it is loading (docs/ui-states.md).
- A card's picture has its height from the start, so one arriving later does not move the list (Back restores the position).
- Elements waiting to come into view belong to one draw: a new draw lets the previous ones go.

Opening an attachment shows the file served by `/api/media/:id/:kind`, now with a sandbox CSP (`sandbox; default-src 'none'`, pictures and media allowed) and `nosniff`. An uploaded SVG or HTML file opened from a note is shown but never runs a script in the app's origin, the same rule the zip members already had (ADR-0040). Object storages serve their bytes themselves and are not covered by this header.

### The composer (PR 2)

Planned: @mentions that fill To, attachment upload through the resumable uploads, several links per note, and a pasted screenshot becoming an attachment.

## Consequences

- No server change: the cards use reads that already check permissions.
- A list of many notes with pictures reads each picture's address once, when it comes into view.
- A studio that adds a link or a people field to notes sees it on the cards without a code change.
