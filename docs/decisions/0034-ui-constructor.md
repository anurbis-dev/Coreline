# ADR-0034: The UI constructor, from the owner's prototype to the live system

- Status: accepted
- Date: 2026-11-05

## Context

The owner brought a UI prototype (`coreline_production_tracker.tsx`, written with Gemini): one 7,000-line React component with Tailwind classes, mock data, and hardcoded entities (`cutIn`, `Shot`, `HELIOS ORBITAL`). It answers the open question of the backlog note "base UI layout" (top bars instead of a sidebar, project tabs, a record page, a grid toolbar with a detail panel) and sets the look. It was meant to be taken apart into a constructor: tokens, reusable pieces, a configurable page per entity type, and to be connected to the real system.

The prototype cannot be merged as it is:

- React and Tailwind contradict ADR-0002 and ADR-0025 (vanilla Web Components, no build step), and its injected `<style>` and `new Function()` contradict the Content Security Policy.
- Its `switch (col.type)` over business fields contradicts rule 1 (schema is data).
- Client-side mutation of local arrays contradicts rules 2, 3, and 5: everything has to go through the server, its permissions, its journal, and the realtime views.
- It renders every row, which fails the 100,000-row budget.

## Decision

Rewrite the prototype's ideas as layers on the existing client, keeping `h()`, `LiveView`, `realtime`, `links`, the schema cache, and the filter language. No new runtime dependency.

| Layer | Where | Prototype | What changed |
|---|---|---|---|
| Design tokens and themes | `lib/theme.js`, `:root` in `styles/app.css` | `COLOR_TOKEN_GROUPS`, `THEME_PRESETS`, `buildGlobalStyles` | CSS custom properties set through the CSSOM (CSP allows it); old `--ct-*` names are aliases, so every existing screen follows the theme. Dense on a mouse, touch-sized on a touch screen (`pointer` media query). |
| UI kit | `ui/` | `SplitResizer`, `LeftCheckItem`, `FilterAccordionSection`, `CustomColorPickerPopover`, `useProximityAutoClose`, `useGlobalUniversalPanScroll`, undo popup, top pull handle | Plain functions returning elements. Popovers use the native top layer (`popover` attribute), so they also work above dialogs. Icons are Lucide's outlines (ISC license) vendored in `ui/icons.js` by `tools/dev/gen-icons.mjs`. |
| Field registry | `ui/fields.js` | `FIELD_DATA_TYPES`, cell `switch`, `createInlineInputHandlers` | One view and one editor per schema field type, used by the table, cards, the inspector, and the record page. |
| Entity page | `components/ct-grid.js`, `components/entity/` | per-entity tab config, table, thumbnails, master-detail, inspector, column menu, batch bar | Any entity type, driven by the schema, on the realtime view. View settings in `lib/page-config.js`. |
| Record page | `components/entity/record-view.js`, `components/ct-record.js` | `renderEntityDetailsView`, page views | Tabs come from the schema: activity, all fields, one tab per type linking to this one. |
| Shell | `components/ct-topbar.js`, `components/ct-app.js` | global bar, project bar | Replaces the sidebar. Types in the project bar come from the schema. |
| Personal screens | `components/ct-inbox.js`, `components/ct-my-tasks.js`, `components/ct-theme-studio.js` | inbox, my tasks, theme studio | On notifications (ADR-0023) and a live view of the reader's tasks. |

Changes from the prototype, made on purpose:

- **Column labels and types are not edited in the grid.** "Configure field" and "Add field" open the existing schema forms (administrators only), so a change reaches everyone and is journaled. Width, order, pin, and colors are personal view settings.
- **No calculated field type for now.** The prototype's formula is evaluated with `new Function`, which the CSP forbids and which would not be filterable or permission-aware. Linked columns (ADR-0020) cover most needs; a real calculated type is a server feature with its own ADR.
- **No fake screens.** Schedule, analytics, and the screening room are left out until they stand on real data; they are the next stages.
- **Grouping loads the view's records**, because it needs every record's values on the client: up to 5,000 records. Above that the page says so and shows the flat list (the 100,000-row budget stays intact). Groups recompute from deltas with no refetch.
- **Row height is fixed** so windowing stays simple; "wrap" in a column format clamps to the height of the row.
- **Scrollbars**: the prototype hides them everywhere. They stay hidden, except in windowed lists, where a thin one is the only way to reach row 80,000. Left-drag panning works on `[data-pan]` areas (grid, tab bars), not over text, so text stays selectable; middle-button panning and Shift+wheel work anywhere.
- **Undo** uses the server's journal transaction (ADR-0017) after a bulk edit, and writes the previous value back with the current version after a single-cell edit.

Where settings live for now: view settings, record page layouts, and themes are per person in the browser (`localStorage`), like the column chooser before them.

Two lists are not realtime views, because the server has no stream for them yet: the inbox merges the newest page by id when the socket says the unread count changed, and a record's activity feed reloads its newest page when the record's version changes. Neither refetches records, and both are small.

## Consequences

- A redesign changes tokens and `ui/`, not pages. New field types need one entry in `ui/fields.js`.
- Rule 1 says layouts belong in metadata. Record page layouts and page settings shared across a studio need server storage: saved views (ADR-0021) can hold the grid part once their definition allows view settings; shared record layouts need their own metadata and a separate ADR.
- `ct-nav` and the start page are gone; `/` opens the projects directory.
- `My Tasks` and the pipeline chips name schema keys of the starter schema (`task`, `assignees`, `step`, `status`, `entity`), in one module (`lib/pipeline.js`), the same exception as the notes screens (ADR-0027). A studio that removes them loses those two conveniences and keeps the generic grid.
