# ADR-0045: Project bar order as a studio setting

- Status: accepted
- Date: 2026-12-02

## Context

The project bar listed every enabled project type alphabetically (Assets, Episodes, Notes, Playlists, Published Files, Sequences, Shots, Tasks, Time Logs, Versions), and entering a project opened the first of them, Assets. A production tracker is read in production order (Shots, Assets, Tasks, Versions, …), and rarely used types (Published Files, Time Logs) should not weigh as much as Shots. The ShotGrid parity plan (A1, stage 1) asks for the order to be data, set by an administrator and seeded by the starter template, plus a project switcher.

Rule 1 (schema is data) forbids naming business types in the client. The order must be stored somewhere every signed-in user can read, because every user draws the bar.

## Options considered

1. A position and a "main / more" flag on each entity type (new `entity_types` columns and a migration). Pros: lives with the schema, exported with it. Cons: a migration and schema API changes for what is a display preference; one global order anyway.
2. A per-project setting stored with the project. Pros: the plan's final form. Cons: needs project templates (stage 11) to be useful, otherwise every project is configured by hand.
3. A studio-wide server setting (ADR-0015 settings table), `ui.projectNav = { tabs: [type keys] }`, readable by every signed-in user through a new `GET /api/ui-settings`. Pros: no migration; journaled like other settings; edited with the existing `PATCH /api/settings` and `coreline settings set`; unknown keys are harmless. Cons: one order for all projects.

## Decision

Option 3.

- `ui.projectNav` holds the type keys shown as tabs, in order (at most 30, distinct). Every other type the project uses is listed, by name, under a "More" menu. A type under "More" that is open is named on the button.
- An empty list (the default) or a list naming none of the project's types shows every type as a tab, by name, so a studio with a schema of its own keeps working.
- A fresh server gets the starter order from the starter setup (ADR-0044): Shots, Assets, Tasks, Versions, Playlists, Notes. An existing server keeps the old alphabetical bar until an administrator sets it (Admin → Navigation, or `coreline settings set 'ui.projectNav={"tabs":["shot","asset","task","version","playlist","note"]}'`).
- `GET /api/ui-settings` returns only the settings listed in `PUBLIC_SETTINGS`; limits and the note mirror stay admin-only on `GET /api/settings`.
- Entering a project opens its first tab until the project overview page (stage 7) exists.
- The project name in the bar is a switcher: recent projects (kept per person in this browser) first, then the other projects the reader may see (permission-filtered `POST /api/query`, at most 50), then "Project details" and "All projects".

## Consequences

- Clients read the setting once per session; another administrator's change shows on the next page load, not live. If that matters later, the `_settings` journal event can be forwarded as a realtime notice.
- A per-project order (option 2) can be added later as an override with the same shape, carried by project templates (stage 11). The studio setting then becomes the default.
- "Overview" and "Schedule" entries of the plan's default bar are added when those pages exist; they will be page keys next to type keys in the same list.
