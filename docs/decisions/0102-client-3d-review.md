# ADR-0102: 3D versions on the client review site

- Status: accepted
- Date: 2026-12-25

## Context

The owner approved (2026-12-25) opening 3D versions on the client review site. Until now a 3D item on a shared playlist said "cannot be played on the review site yet" (ADR-0098 slice 3, ADR-0099). Clients review pictures and videos there: they decide, write notes and draw on frames.

The studio already reviews 3D on its review screen (ADR-0040). That screen uses Sight's 3D viewer, through Coreline's 3D frame `lib/review-3d.js`, and Sight's annotator. The work has to:

- reuse that viewer, not a second one;
- keep the client's scope airtight: model files, textures and archive members only for versions the client may see;
- keep realtime, notifications and branding working;
- not freeze a phone on a large model.

The question the task left open: what does a client note on a model carry?

What the studio has: Sight's 3D annotator ties every drawing to a **view**, the 3D context of Sight's FORMAT.md:

- `vk`: a view key;
- `cam`: `{p, t, fov, turns}`, the camera position, target, field of view and quarter turns;
- `hidden`: the meshes hidden, as indices in the viewer's mesh order;
- `explode`: the explode amount;
- `anim`: the pose, `{clip, t}`.

A note written in 3D carries the same context. A drawing shows only while the camera is on its view.

## Options considered

### What a client note on a model carries

1. **Plain notes plus a snapshot picture.** Simple, but the studio could not get back to what the client saw. That loses what the studio's own 3D review has.
2. **The view, as the studio's 3D notes carry it, plus the flattened view when the client drew** (chosen). The note says where the client was looking. The studio opens the model there, and the client's thread can move the model back there too. A drawing is sent as a picture, as on frames (ADR-0099 slice 4b), because a client never writes the item's review rows.

### Where the view is stored

1. **A new column or table** (`client_notes.view`). It needs a migration, and the frame and the view would be two places for one idea.
2. **The existing `client_notes.frame` jsonb, as a second shape** (chosen): `{ field, view }` beside `{ field, t, fps }`. The `_client_note` journal event already carries `frame`, and so do the client and studio feedback bodies and the client channel's `note:` parts. No migration.

### How the model reaches the client

1. **A client route for model files.** It would be a second copy of signing and scoping.
2. **The client's existing file read** (chosen). `GET /api/records/:type/:id/files/:field` with the client's own `Access` gives the original's signed URL. For a model archive it gives `urls.zip`, the signed member base with the signature in the path (ADR-0040). The media routes check only the signature, and a signature is issued only for a visible field of a visible record. This is exactly how client pictures and videos work today.

## Decision

### The viewer

- **The same 3D frame.** The client player (`ct-client-review.js`) mounts `createReview3d` from `lib/review-3d.js` over Sight's `viewers/model3d.js`. It gets:
  - the toolbar: shading, wireframe, x-ray, turn, frame, explode and the animation row;
  - the 3D keys: fly, frame, saved views, shading;
  - Sight's touch gestures: orbit with one finger, pinch to zoom, pan with two fingers;
  - Sight's loading plate with byte progress.

  The modules (three.js, the loaders, Spark) load only when a model opens, so the client site's first load is unchanged.
- **`client.html` gets the studio page's import map**, the same names mapped to the same files. The server already allows each page's import map by its hash (ADR-0040), so no CSP change is needed. `vendor-sight.test.js` checks that both pages carry the same map, before their module script.
- **Archives** open as in the studio: the member list picks the main model, and textures load by the signed member path. An archive with no model says so.
- **Preferences.** The 3D look and the per-model turns and saved views are kept in this browser per client account (`coreline-client-sight:u<id>:…`). They are never mixed with the personal settings of a studio account in the same browser: `createReview3d` takes a `prefs` store, and the studio keeps its default.
- **The frame's view hooks.** `createReview3d` notes the viewer's binding when Sight's viewer binds the annotator. It then offers:
  - `view()`: the camera, hidden meshes, explode and pose now;
  - `goToView(view)`: explode and pose first, then the meshes, then the camera. The explode amount is shown, not saved as the device's look;
  - `capture()`: one rendered still;
  - `whenReady(aid)`: resolves once the model is up.

  The studio screen and the client player both use them.

### States (docs/ui-states.md)

- **Opening.** "Opening the 3D viewer…" while the modules load and the archive's members are read. After that, Sight's "Loading model…" plate shows with real progress.
- **Too large.** Refused before any download, with both sizes, by the file's size:
  - on a phone or tablet: 100 MB;
  - elsewhere: 500 MB;
  - an archive counts at its own size.

  "Phone" means the main pointer is a finger and no fine pointer exists (`(pointer: coarse)` and not `(any-pointer: fine)`), so a narrow desktop window is not a phone. Why these numbers: a parsed model takes several times its file size in memory, and iOS ends a tab well before 1 GB. Sight's model cache already caps parsed models at 128 MB on iOS. An archive member may not unpack to more than 512 MiB on the server anyway.
- **Failed.** Sight's own message in the stage. A failure whose link expired (403 on a one-byte read) reads the file again and loads once more, as the studio does. A failure to read the archive or the modules says "could not be loaded" or "server unreachable", with Retry.
- **Unsupported.** A file that is not a 3D format the viewer reads says so.
- **Not shared** (404 from the file read): "no media", as today.

### Notes and drawings on a model

- **A new note carries the view on screen**, with or without a drawing: `frame: { field, view: { cam, hidden?, explode?, anim? } }`. The note box says "The view on screen goes with your note." A reply carries a view only when it carries a drawing.
- **Drawing** is Sight's 3D annotator over the client's in-memory store (ADR-0099 slice 4b). A drawing is made at a view.
  - The note box says "Your drawing on this view goes with this note" while the camera, meshes and pose match the drawing's view (Sight's `camMatch` and `animMatch`).
  - Sending flattens the viewer's still and those drawings into one JPEG of at most 2000 px. The drawings are placed in Sight's 3D document units: a frame 1000 units high, centred, as Sight's `composeNative` does.
  - The picture is stored through the client picture route. The note carries it with the view.
  - If the model moved away from the drawing's view, nothing is sent and the box says why.
- **"Go to view"** on a note in the client's thread moves the model back to that view.
- **Studio.** The Client feedback panel shows "Open at this view". It opens the review screen with `?view=<base64url JSON>`. The screen checks the view as the server does (`lib/model-view.js`), goes to it once the model is up, and drops the parameter.
- **Server checks** (`clients/feedback.ts` `modelView`, also used for reading). A frame has exactly one of `t` and `view`; both or neither is a 400. A view is accepted only when:
  - `cam` has three finite coordinates (absolute value at most 1e9) for each of `p` and `t`;
  - `fov` is 1–179 (default 50);
  - `turns` is a whole number 0–3;
  - `hidden` is at most 5,000 mesh indices, kept sorted and without repeats;
  - `explode` is 0–1;
  - `anim` has a whole clip index and a time.

  Numbers are kept to six decimals. The route schema is a single object (no `anyOf` branches), so Fastify's `removeAdditional` cannot strip one shape's keys while it tries another. A view's field must be a file field of the item that the client may see, and the item must be shared with the client now (404 otherwise), as for frames.

### Scope of model files (negative tests)

`clients/models.test.ts` checks the following for a client:

- **It gets:** a shared GLB's URL and bytes, a shared archive's member list and members, and members by URLs resolved relative to the model member, without a session.
- **It does not get:**
  - a version on no client playlist, another project's client-site version, a guessed id, or an internal note's model attachment (404 from the file read, with no signed URL in the body);
  - files through `/api/files/:id`;
  - another file under a borrowed signature (archive listing, member or original);
  - a zip signature used as an original's;
  - a changed expiry, a changed signature or an expired link (403).

### Realtime, notifications, branding

- **No change to the client channel or the notifier.** A 3D note is a client note: its `note:` part carries the view, and studio replies notify as before. Checked in the browser: a studio reply on a 3D item appeared on the open client page without a reload, and the header badge counted it.
- **Branding:** the client site's tokens apply to the player as before. The 3D toolbar's chosen shading takes the studio's accent, unless the accent is too dark to read (`ct-client-body--accent-faint`).

### Phones

- Sight's docked drawing toolbars (ADR-0042 amendment) work over the 3D frame too.
- The phone layout (`.ct-client-review`, the frame) now has `min-width: 0` and `max-width: 100%`. Without it, the toolbars' sideways-scrolling rows widened the frame past the narrow breakpoint, the toolbars floated again, and the layout looped. This was seen on an iPhone 13 with a model. A test in `app-css.test.js` guards it.

### CLI (ADR-0012)

No new route. `coreline client-feedback show TYPE ID` returns each note's frame, including a 3D view (covered in `cli.test.ts`), and its help says so.

### Performance (rule 6)

- No server cost beyond checking a small JSON value on a note write.
- On the client: no JavaScript is added to the first load (the viewer's modules are dynamic imports).
- Model memory is bounded by the size limits above and by Sight's parsed-model cache budget (`cacheLimitBytes`).
- Measured in Chromium with software WebGL (headless): the 3.7 MB DamagedHelmet GLB was on screen about 5.5 s after the page opened, including the module load. Delivery of a studio reply to the open player was under 1 s, including the test's polling.

## Consequences

- Clients review models with the studio's own viewer. A view means the same thing in both, so "Open at this view" lands where the client looked.
- `client_notes.frame` has two shapes. Readers check `view` before `t` (`frameView`, the client thread, the studio panel, the CLI output).
- To watch: real phone memory on large GLBs with many textures (the 100 MB limit is by file size, not by decoded texture size), and Spark splats on phones.
- Not done: a 3D poster or thumbnail for the playlist list (ADR-0040 "Open"). 3D items show a plain tile there.
