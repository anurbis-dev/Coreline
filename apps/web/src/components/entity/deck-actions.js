// "Open in" on a task's page (ADR-0050): start one of the project's programs on the person's workstation with the task,
// or make the task the active one there. The command goes through the server to the person's Coreline Deck; the button
// follows the Deck's presence live; on a phone it shrinks to its icon and drives the workstation all the same.

import { t } from "../../i18n/index.js";
import { errorText } from "../../lib/form.js";
import { navigate } from "../../lib/router.js";
import { deckErrorKey, loadPrograms, pickDeck, rememberDeck, rememberedDeck, sendToDeck } from "../../lib/decks.js";
import { h } from "../../lib/dom.js";
import { realtime } from "../../lib/realtime.js";
import { iconButton } from "../../ui/controls.js";
import { openMenu } from "../../ui/popover.js";
import { showError, showMessage } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/realtime.js").Deck} Deck
 * @typedef {{ type: string, id: number }} TaskRef
 */

/**
 * The "Open in" button of a task's page. It redraws with the page when Decks come and go (DECKS_EVENT).
 * @param {{ task: TaskRef, projectId: number | null }} o
 */
export function deckButton(o) {
  const decks = [...realtime.decks.values()];
  const online = decks.length > 0;
  const button = iconButton({
    icon: "play",
    text: t("deck.openIn"),
    label: online ? t("deck.openIn") : t("deck.offline"),
    haspopup: true,
    class: `ct-record__deck${online ? "" : " ct-record__deck--offline"}`,
    onclick: (e) => void openDeckMenu(/** @type {Element} */ (e.currentTarget), o),
  });
  return button;
}

/**
 * @param {Element} anchor
 * @param {{ task: TaskRef, projectId: number | null }} o
 */
async function openDeckMenu(anchor, o) {
  /** @type {import("../../lib/decks.js").Program[]} */
  let programs = [];
  let failed = false;
  if (o.projectId !== null) {
    try {
      programs = await loadPrograms(o.projectId);
    } catch {
      failed = true;
    }
  }
  const decks = [...realtime.decks.values()];
  const target = pickDeck(decks, rememberedDeck());
  const offline = target === null;
  /** @type {import("../../ui/popover.js").MenuItem[]} */
  const items = [];
  if (offline) {
    items.push(
      { element: h("div", { class: "ct-deck-hint", role: "note" }, h("strong", {}, t("deck.offline")), h("span", { class: "ct-muted" }, t("deck.offlineHint"))) },
      // Not installed yet: the download page has the installer for this computer (ADR-0053).
      { label: t("nav.downloadDeck"), icon: "download", onSelect: () => navigate("/deck") },
      { separator: true },
    );
  }
  items.push({ heading: t("deck.openIn") });
  if (programs.length === 0) items.push({ label: failed ? t("deck.programsFailed") : t("deck.noPrograms"), disabled: true });
  for (const p of programs) {
    items.push({ label: p.label, icon: "play", disabled: offline, onSelect: () => void run(target, "launch", { task: o.task, program: p.key }, p.label) });
  }
  items.push({ separator: true }, { label: t("deck.setActive"), icon: "pin", disabled: offline, onSelect: () => void run(target, "set_context", { task: o.task }, "") });
  if (decks.length > 1 && target) {
    items.push({ separator: true }, { heading: t("deck.sendTo") });
    // Picking another workstation reopens the menu with it chosen; this browser remembers it for next time.
    for (const d of decks) {
      items.push({
        label: d.name,
        checked: d.device === target.device,
        onSelect: () => {
          rememberDeck(d.device);
          void openDeckMenu(anchor, o);
        },
      });
    }
  }
  openMenu({ anchor, align: "end", items });
}

/**
 * @param {Deck | null} deck
 * @param {"launch" | "set_context"} kind
 * @param {Record<string, unknown>} args
 * @param {string} label the program's name, for the message
 */
async function run(deck, kind, args, label) {
  if (!deck) return;
  rememberDeck(deck.device);
  // A first launch may take a while (the Deck looks for installed software): say that it is on its way.
  showMessage(t("deck.sending", { device: deck.name }));
  try {
    await sendToDeck({ device: deck.device, kind, args });
    showMessage(kind === "launch" ? t("deck.launched", { program: label, device: deck.name }) : t("deck.activeSet", { device: deck.name }));
  } catch (e) {
    const key = deckErrorKey(e);
    showError(key ? t(key, { program: label, device: deck.name, details: e instanceof Error ? e.message : "" }) : errorText(e));
  }
}
