# ADR-0121: Language of the panels in integrated software

- Status: accepted
- Date: 2026-12-29

## Context

ADR-0032 gave the DCC panels (Blender, Maya, Houdini, Substance Painter, Substance Designer in Python; Photoshop and
Premiere as UXP panels in JavaScript) one English string table: `integrations/common/coreline_common/strings.json`,
with `strings.js` as its copy for UXP. ADR-0115 added Russian and a per-account language (`users.language`, null =
"follow the browser") to the web client and left the panels English-only. ADR-0119 resolves schema display names on the
server per reader and lets a caller ask for one language with `GET /api/schema?language=xx`.

Questions: which mechanism carries the translations, where a panel learns the account language, what replaces "the
browser" when the account has no language, and how schema names (status labels in the hand-in dropdown) follow the
same language.

## Options considered

1. **Translation mechanism.**
   - The host's own i18n: Blender's `bpy.app.translations.register` dictionaries, Qt `.qm` files for the Qt hosts,
     nothing comparable in UXP. Each follows only the host's UI language, so a panel could never follow the Coreline
     account; Blender translates only when "Translate interface" is on; and every host would need its own catalog
     format, multiplying the work for each new language.
   - A catalog the agent serves over its localhost API: one copy, but the panels' own error messages ("the agent is not
     reachable") must render exactly when the agent is not there.
   - **Bundled catalogs in the shared package**, one JSON file per language next to `strings.json`, used by every
     Python host through `coreline_common.strings` and by UXP through `strings.js`. Works offline, one format, one test.
2. **Where the account language comes from.**
   - The agent's `GET /status`: it is called often, and a status answer must not wait for the server.
   - **A new local `GET /language`** that the agent answers from the sync socket's account language (ADR-0120),
     falling back to `GET /api/auth/me` before the socket has said it.
3. **Fallback when the account has no language** (the web follows the browser there). **The host program's language**:
   Blender's UI locale, Maya's `about -uiLanguage`, Qt's default locale (Houdini, Painter, Designer), UXP's
   `host.uiLocale`; else the operating system's locale; else English.
4. **Schema names.** Translating status labels in the panel would duplicate ADR-0119's resolver and its translations.
   **The panel asks the agent for `/meta/:type?language=xx`** in the language it shows, the agent reads
   `GET /api/schema?language=xx` (cached per language until the next schema event). Without `language`, the agent
   reads the schema as before (the account language on the server).

## Decision

- **Catalogs.** `strings.json` stays the English source; `strings.ru.json` holds Russian with exactly the same keys.
  `strings.js` embeds both (`CATALOGS`). A value is a string or a plural object (`one`/`few`/`many`/`other` for
  Russian, `one`/`other` for English) chosen by the `count` parameter with the CLDR integer rules written out in both
  languages (no `Intl` dependency in the Python hosts or UXP). A key missing in a language falls back to English, an
  unknown key renders as itself.
- **Choice.** `resolve(account, host)` takes the first of the two that names a shipped language (`ru_RU`, `ru-RU`,
  `Russian_Russia` and `ru` all mean `ru`), else English. `choose_language(client, host_locale)` (Python
  `actions.py`) and `chooseLanguage(client, hostLocale)` (`actions.js`) ask the agent, resolve, and set the current
  language; an agent that is unreachable or too old (404) means "no account language".
- **When it applies.** Blender draws its panel live: the language is chosen again on every task-list refresh (agent
  start, reconnect, every change event), so an account switch shows within the agent's 30 s cache. Tooltips are
  dynamic (`Operator.description`); only operator names in Blender's search menu are fixed at add-on load, in Blender's
  language. Labels are drawn with `translate=False`, so Blender's own dictionary never re-translates them. The Qt and
  Maya panels choose when the panel is built (reopen the panel to switch, like the web's one reload). UXP panels choose
  on every Refresh and re-run `localize(document)`.
- **Agent.** `GET /language` → `{ language: "en" | "ru" | null }`. One source with ADR-0120: the language the sync
  socket's `hello` and `language` messages carry (`Sync.language`, pushed by the server on every change, no request).
  Only before the first `hello` (offline start, older server) does the agent read `GET /api/auth/me`, at most every
  30 s, keeping the last answer while offline. A language change drops only the schema copy read without a language
  (copies asked for one language stay valid) and is announced as `event: schema` on `/events`. `GET /meta/:type?language=xx` accepts only
  `UI_LANGUAGES` (400 otherwise). No new server capability, so no new CLI command (the account language already has
  `coreline me language`).

## Consequences

- A new UI language is a `strings.<code>.json` file, its table in `strings.js`, and its plural rule; tests list
  missing keys, placeholders and plural forms.
- Entity type names are not shown in the panels yet (the task label uses the type key and the record name); the task
  list's status column shows the status key. Showing the type and status labels in the account language is a follow-up
  that reads them from `/meta`.
- Not checked inside the real programs in this change: Blender's `translate=False` and dynamic tooltips, Maya's and Qt's
  locale calls, UXP's `host.uiLocale`. Each call is guarded and falls back to the OS locale.
