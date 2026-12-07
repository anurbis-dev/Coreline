// "Open in" on the page of a project's record (ADR-0050, ADR-0052): start one of the project's programs on the person's
// workstation with that record as the context (a task also becomes the program's task), or make a task the active one
// there. The command goes through the server to the person's Coreline Deck; the button follows the Deck's presence live,
// programs the chosen Deck does not have installed are disabled, and on a phone it shrinks to its icon.

import { t } from "../../i18n/index.js";
import { errorText } from "../../lib/form.js";
import { navigate } from "../../lib/router.js";
import { deckErrorKey, installedOn, loadPrograms, opensRecords, panelNote, pickDeck, rememberDeck, rememberedDeck, sendToDeck } from "../../lib/decks.js";
import { h } from "../../lib/dom.js";
import { realtime } from "../../lib/realtime.js";
import { iconButton } from "../../ui/controls.js";
import { openMenu } from "../../ui/popover.js";
import { showError, showMessage } from "../../ui/toast.js";

/**
 * @typedef {import("../../lib/realtime.js").Deck} Deck
 * @typedef {{ type: string, id: number }} RecordRef
 * @typedef {{ record: RecordRef, isTask: boolean, projectId: number | null }} DeckTarget
 */

/**
 * The "Open in" button of a record's page. It redraws with the page when Decks come and go (DECKS_EVENT).
 * @param {DeckTarget} o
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
 * @param {DeckTarget} o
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
  // A Deck from before ADR-0052 opens tasks only: other records need it updated.
  const tooOld = target !== null && !o.isTask && !opensRecords(target);
  if (tooOld) items.push({ element: h("div", { class: "ct-deck-hint", role: "note" }, h("span", { class: "ct-muted" }, t("deck.updateForRecords", { device: target.name }))) });
  if (programs.length === 0) items.push({ label: failed ? t("deck.programsFailed") : t("deck.noPrograms"), disabled: true });
  const context = o.isTask ? { task: o.record } : { entity: o.record };
  for (const p of programs) {
    const missing = target !== null && installedOn(target, p) === "no";
    items.push({
      label: p.label,
      icon: "play",
      disabled: offline || tooOld || missing,
      ...(missing ? { hint: t("deck.notInstalledHint", { device: target.name }) } : {}),
      onSelect: () => void run(target, "launch", { ...context, program: p.key }, p.label),
    });
  }
  if (o.isTask) items.push({ separator: true }, { label: t("deck.setActive"), icon: "pin", disabled: offline, onSelect: () => void run(target, "set_context", { task: o.record }, "") });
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
  // A first launch may take a while (the Deck looks for installed software, or installs a Photoshop or Premiere panel
  // for up to 20 s): the notice stays until the answer replaces it.
  showMessage(t("deck.sending", { device: deck.name }), 0);
  try {
    const { result } = await sendToDeck({ device: deck.device, kind, args });
    if (kind !== "launch") return showMessage(t("deck.activeSet", { device: deck.name }));
    const note = panelNote(result?.panel);
    const params = { program: label, device: deck.name, details: note?.message ?? "" };
    showMessage(t(note?.key ?? "deck.launched", params), note?.warn ? 10_000 : 4000);
  } catch (e) {
    const key = deckErrorKey(e);
    showError(key ? t(key, { program: label, device: deck.name, details: e instanceof Error ? e.message : "" }) : errorText(e));
  }
}
