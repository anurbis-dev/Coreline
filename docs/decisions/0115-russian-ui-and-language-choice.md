# ADR-0115: Russian interface and the language choice

- Status: accepted
- Date: 2026-12-28

## Context

ADR-0025 built the i18n layer (`t(key, params)`, flat JSON catalogs, `Intl.PluralRules` plurals, English as the source
of truth) but shipped only `en.json`. The owner's studio works in Russian, so Russian becomes the second interface
language. Open questions beyond ADR-0025: where the choice lives, what the default is, how a switch takes effect, how
dates and numbers follow the language, how plurals with more than two forms are checked, what happens to the vendored
Sight strings, and whether schema display names are translated.

## Options considered

1. **Where the choice lives.**
   - Browser storage only: no server change, but the choice does not follow the person to another browser or phone.
   - A generic per-user settings store (key/value table): flexible, but a second, schemaless place for user data while
     there is exactly one setting to keep.
   - **A nullable `users.language` column**: one migration, typed, journaled like every other account change, and
     sent with the user object the client already loads at sign-in.
2. **How a switch takes effect.**
   - Live re-render: every component draws its text once in `connectedCallback`; re-rendering in place would mean a
     language signal through ~200 components and their cached labels, menus and formatters, for a rare action.
   - **One honest page reload**, announced with a toast ("Switching language…"). Unsaved form text is the only loss,
     and the switch lives in menus, away from forms.
3. **Sight strings.** Sight (`vendor/sight`) carries its own English labels and is synced by an automated PR.
   - Copy its labels into `en.json`: a duplicate that every sync would have to update or break the key test.
   - **Translate only in `ru.json`** under `sight.*`, check them against the vendored `LABELS`, and keep Sight as the
     English source.

## Decision

- **Storage.** Migration `0055_user_language.sql` adds `users.language text NULL` (a short lowercase code; the server
  accepts only `UI_LANGUAGES` from `packages/shared`). `NULL` means "follow the browser". `PUT /api/auth/language
  { language: "en" | "ru" | null }` changes the caller's own choice in one transaction with a `_user` journal event
  (`language: [was, now]`), only when it changes. It is allowed during a forced password change and from client
  accounts. CLI: `coreline me language [en|ru|auto]`.
- **Default and first paint.** The language is `users.language`, else the first of `navigator.languages` that we ship,
  else English. The browser caches the last signed-in person's choice in `localStorage["coreline-language"]` so the
  first paint (and the sign-in page) is already in that language. When the account's language arrives and resolves to
  a different language than the page was drawn in, the page reloads once. It never reloads when the cache cannot be
  written (private mode), so there is no reload loop: the page then stays in the browser language.
- **Switch.** The user menu (topbar and client site header) has a Language submenu, and the account page has a
  Language select: "Browser language (X)" plus each language by its own name. Choosing saves on the server, then
  reloads once.
- **Formatting.** `locale()` from `i18n/index.js` is the regional tag of the browser when its language matches the
  interface (an `en-GB` browser keeps day-month order in English) and the bare language otherwise. Every `Intl.*`
  formatter and `toLocale*String` in the web client uses it (the pure formatters in `lib/` default to it), and group
  and board ordering use `collator()`, so dates, numbers, durations and relative times follow the interface language
  rather than the browser alone. Plain `a.localeCompare(b)` sorts of data names keep the browser's order.
- **Plurals.** A plural message is an object with the language's `Intl.PluralRules` categories. Russian needs `one`,
  `few`, `many` and `other` (`other` is used for fractions and takes the `few` form). Every form keeps every
  placeholder of the English `other` form, because Russian `one` also covers 21, 31, … and must show `{count}`.
- **Fallback.** Missing keys fall back to English per key, never to a blank or a key name.
- **Checks.** `locales.test.js`: every non-English catalog has exactly the English keys plus `sight.*`; placeholders and
  plural categories match; every `sight.*` key exists in the vendored `LABELS` with the same placeholders; a scanner
  fails on user-facing string literals (`title`, `placeholder`, `aria-label`, `textContent`, `h()` children …) outside
  the translation layer, with a short allowlist of technical examples (paths, codes).
- **Schema display names are data.** Entity type, field, status and layout names stay as the admin typed them. Proposed
  follow-up: optional per-language display names in the metadata tables (`display_i18n jsonb`, edited in the admin
  panel), read through the same `locale()`. Done in ADR-0119 (resolved on the server instead).
- **Coreline Deck** has its own small catalog (`apps/deck/src/locales`), now with `ru.json`, and follows the system
  language (Electron's preferred system languages in the main process, `navigator.languages` in the window). Following
  the signed-in account's language there is a follow-up; the agent's panels in integrated software are not translated
  yet (done in ADR-0121).

## Consequences

- Adding a language is a new catalog file plus its code in `UI_LANGUAGES` and `LANGUAGES`; tests list what is missing.
- Every new UI string needs a Russian translation in the same change, or the key test fails. Russian runs about 15–30%
  longer than English, so layouts must not rely on English widths (checked at 1280 and 390 px).
- Switching language costs one page reload; the person sees the reason in a toast.
