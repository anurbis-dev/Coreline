// Deck window (ADR-0047). A placeholder for now: the title and one line, strings from locales/en.json.
// Telling the shell that the page ran is also what the smoke check waits for (`coreline-deck --smoke`).

import { createTranslator } from "./i18n.js";

/** @typedef {{ core: { invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> } }} TauriGlobal */

async function start() {
  const res = await fetch("./locales/en.json");
  const t = createTranslator(/** @type {Record<string, string>} */ (await res.json()));
  document.title = t("app.title");
  const title = document.getElementById("title");
  const placeholder = document.getElementById("placeholder");
  if (title) title.textContent = t("app.title");
  if (placeholder) placeholder.textContent = t("window.placeholder");
  const tauri = /** @type {{ __TAURI__?: TauriGlobal }} */ (/** @type {unknown} */ (window)).__TAURI__;
  await tauri?.core.invoke("deck_ready");
}

void start();
