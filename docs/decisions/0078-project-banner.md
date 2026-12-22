# ADR-0078: Project banner (panoramic cover)

- Status: accepted
- Date: 2026-12-22

## Context

The owner asked for a project wallpaper as in ShotGrid: a wide picture on the project overview, and a hint of it on every
other page of the project, so the person sees at once which project is open. Constraints:

- Rule 1 (schema is data): the picture is a field of the project type, not a column hardcoded in code.
- Rule 3 (permissions): only readers of the project, who may see the field, get the picture.
- ADR-0013, ADR-0028: files are stored behind adapters, delivered through signed URLs issued by permission-checked reads,
  and images get `web` (2048 px) and `thumb` (480 px) renditions from the media worker.
- Performance budgets: no layout shift, nothing that delays first render, small images on every page.

The bar needs a picture small enough to send on every project page, and a colour (the picture's dominant colour) for a
thin accent strip and the project's dot in the switcher.

## Options considered

1. **A banner column on the `projects` table**, with its own upload route. Hardcodes a business field (rule 1), needs a
   migration and a second permission path.
2. **An `image` field `banner` on the project type** (data, in the starter schema), read through a new column kind that
   gives a field's picture with a larger size and a colour.
3. For the colour:
   - (a) computed in the browser from the loaded picture (canvas) on every page view;
   - (b) computed once by the media worker when it makes the renditions, stored with the rendition.
4. For the bar's blurred picture:
   - (a) a new blurred rendition kind made by the worker;
   - (b) the existing 480 px `thumb` rendition, blurred by CSS.

## Decision

Options 2, 3(b) and 4(b).

### The field

- The starter schema (`templates/production-schema.json`) gets `project.banner`, an `image` field, last in the type.
- An existing server adds it with `coreline schema import templates/production-schema.json` (adds what is missing, changes
  nothing else) or `coreline schema add-field project banner --type image --label Banner`. Any `image` or `file` field
  keyed `banner` on the project type works; without it the web client draws the bar and overview as before.
- Editing it follows the field's permissions like any field: the record write path checks the writer may edit the
  project and the field, and that they uploaded the file.

### The colour, once, in the worker

- When the worker makes an image's `thumb` or a video's `poster`, it reads it back as 24 × 24 RGB pixels with ffmpeg and
  picks a dominant colour: pixels are grouped in 512 buckets (3 bits per channel), each weighted by its chroma (grey,
  near-black and near-white pixels count little, and a vivid sky outweighs a larger, dull ground), the heaviest bucket wins, and its mean is the colour. It is stored as
  `#rrggbb` in the rendition's `extra.color`. No migration: `extra` is JSON.
- It costs one tiny ffmpeg call per processed picture. Files processed before this have no colour until their renditions
  are made again (the regenerate action, ADR-0072 amendment); the client then draws no accent, rather than computing one.
- The colour is generic: every picture (the thumbnail column too) carries `color` when known, so clients may use it as a
  placeholder while a picture loads.

### A picture column

`{ "key"?: "...", "picture": { "field": "banner", "large"?: true } }` in `/api/query`, `/api/columns`, `read-many` and
realtime views (key `@picture:<field>` unless given):

- The field must be an `image` or `file` field the reader may see (otherwise the column is refused like an unknown field;
  clients ask for it only when the field is in their schema). The record itself is read with the reader's permissions,
  so a project the reader may not open gives nothing.
- Per record: `{ file, url, width, height, color?, processing?, large?: { url, width, height } }` or null. `url` is the
  same small picture as a thumbnail (ADR-0028: `thumb`, else the poster, else `web`, else a small browser original).
  With `large`, `large` is the best big picture: the `web` rendition (2048 px), else the poster, else a browser original
  up to 10 MB, else the small one.
- URLs are signed and stay the same within an hour, as thumbnail URLs, so browsers cache them across pages.

### The web client

- **Overview** (`/projects/:id` and its dashboards): a header of fixed height (216 px on desktop, 148 px on phones;
  reserved before the picture arrives, so nothing moves; 88 px on short screens such as a phone held sideways, so the
  widgets keep room to scroll) with the `large` picture (cover, centred) over the dominant
  colour, and the project's name, status and dates on a bottom gradient scrim. The status is the type's `status` field
  and the dates its `start` and `end` date fields, when the type has them and the reader sees them (conventions, like
  `banner`; a schema without them shows the name alone). A project without a banner gets a compact
  header with its name, status and dates and no empty frame. Readers who may edit the field get "Change cover" (and
  "Remove cover"), with the upload's progress, the processing wait, and the result shown in place.
- **Every other project page**: the project bar keeps its height. With a banner, the 480 px `thumb` is drawn behind the
  bar, blurred and darkened, under a translucent scrim strong enough for the tab text in both themes (text is light on
  the tinted bar in either theme); a 3 px strip in the dominant colour runs under it, and the project's dot in the
  switcher and recent projects takes the colour. The picture is requested after the bar is drawn and fades in, so it
  never delays first render. Without a banner the bar is exactly as before.
- The bar and the header share one realtime subscription per project (a view of the one project record with the picture
  column): a change of the record, by anyone, and its new picture's previews being made (`columns_stale`) read the
  project again, so a new cover shows everywhere at once. Pictures are read again every hour, before signed URLs age.
- The project's dot in the switcher (recent and other projects) takes the banner's colour, read with the small picture
  column (no big picture is signed for a menu).

## Consequences

- No migration and no new file path: pictures keep going through `FileService.pictures` and signed media URLs.
- The 2048 px `web` rendition is the largest header picture: sharp on 1× screens, slightly soft on a 2× 1440 px screen.
  A wider rendition kind can be added later if it matters.
- Bytes per project page: one `thumb` (480 px WebP: a few KB for flat art, ~20–40 KB for a photo; cached for an hour).
  Overview: plus the `web` rendition (2048 px WebP: 13 KB for the synthetic test panorama, ~150–400 KB for a photo).
- First-load JavaScript: +21 KB raw (+7 KB compressed: `lib/project-banner.js`, `components/project-cover.js` and the
  topbar and overview changes); CSS +5.7 KB raw. Far inside the 300 KB compressed budget.
- One more `POST /api/query` (one row) and one realtime subscription when a project is entered; the header's query runs
  in parallel with the overview's own loads, so it adds no round trip.
- The colour depends on the worker; pictures processed before this release need a regenerate to get one.
