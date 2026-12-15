// Search on every list of the admin panel (plan A7): a list of more than a few rows gets a search box above it, which
// hides the rows that do not have every word typed. The rows' own text counts, not their buttons. Sections draw their
// lists in many places and draw them again after each change, so the panel watches its body for lists rather than each
// section adding a box; the query stays across redraws of the same list.

import { t } from "../i18n/index.js";
import { queryWords, rowMatches } from "../lib/admin-search.js";
import { h } from "../lib/dom.js";
import { icon } from "../ui/icons.js";

/** Lists shorter than this are read at a glance. */
const MIN_ROWS = 6;
/** The query of each list, by page and the list's place on it, so a redraw keeps it. @type {Map<string, string>} */
const queries = new Map();

/**
 * A row's text without its buttons and inputs. Read each time: some rows change their text in place (a switch that
 * says On or Off).
 * @param {HTMLElement} li
 */
function rowText(li) {
  /** @type {string[]} */
  const parts = [];
  const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement?.closest("button, select, input, textarea, .ct-admin__actions") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) parts.push(n.textContent ?? "");
  return parts.join(" ");
}

/**
 * Sets an element's text only when it differs: writing the same text again is a change the panel's observer would
 * see, and it would scan again, forever.
 * @param {HTMLElement} el
 * @param {string} text
 */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/**
 * Shows the rows of a list that match a query, and how many. A searched list hides its move buttons (a move would pass
 * rows that are not shown), and its first row shown draws no line above it.
 * @param {HTMLUListElement} ul
 * @param {HTMLElement} box
 * @param {string} query
 */
function apply(ul, box, query) {
  const words = queryWords(query);
  const rows = /** @type {HTMLElement[]} */ ([...ul.children].filter((c) => c.tagName === "LI" && !c.classList.contains("ct-admin__nomatch")));
  let shown = 0;
  for (const li of rows) {
    const ok = rowMatches(rowText(li), words);
    if (li.hidden === ok) li.hidden = !ok;
    li.classList.toggle("ct-list__item--first", ok && shown === 0 && words.length > 0);
    if (ok) shown++;
  }
  ul.toggleAttribute("data-searched", words.length > 0);
  let none = /** @type {HTMLElement | null} */ (ul.querySelector(":scope > .ct-admin__nomatch"));
  if (shown === 0 && words.length) {
    if (!none) {
      none = h("li", { class: "ct-list__item ct-admin__nomatch ct-muted" });
      ul.append(none);
    }
    setText(none, t("admin.searchNone", { query: query.trim() }));
  } else none?.remove();
  setText(/** @type {HTMLElement} */ (box.querySelector(".ct-admin__search-count")), words.length ? t("admin.searchCount", { shown, total: rows.length }) : "");
}

/**
 * Where a list is, for keeping its query across redraws: the page with its query string, the heading before the list,
 * and which list it is under that heading.
 * @param {HTMLElement} root
 * @returns {Map<HTMLUListElement, string>}
 */
function listKeys(root) {
  /** @type {Map<HTMLUListElement, string>} */
  const keys = new Map();
  let heading = "";
  let n = 0;
  for (const el of root.querySelectorAll("h2, h3, h4, ul.ct-list")) {
    if (el.closest("dialog")) continue;
    if (el.tagName === "UL") keys.set(/** @type {HTMLUListElement} */ (el), `${location.pathname}${location.search}|${heading}|${n++}`);
    else {
      heading = el.textContent ?? "";
      n = 0;
    }
  }
  return keys;
}

/**
 * Watches the admin panel's body and gives each long list a search box.
 * @param {HTMLElement} root
 * @returns {() => void} stops watching
 */
export function watchListSearch(root) {
  let frame = 0;
  const scan = () => {
    frame = 0;
    // A box whose list is gone goes too.
    for (const box of root.querySelectorAll(".ct-admin__search")) {
      const next = box.nextElementSibling;
      if (!(next instanceof HTMLUListElement && next.classList.contains("ct-list"))) box.remove();
    }
    for (const [ul, key] of listKeys(root)) {
      const rows = [...ul.children].filter((c) => c.tagName === "LI" && !c.classList.contains("ct-admin__nomatch")).length;
      const prev = ul.previousElementSibling;
      let box = prev instanceof HTMLElement && prev.classList.contains("ct-admin__search") ? prev : null;
      if (rows < MIN_ROWS) {
        if (box) {
          // Every row back before the box goes: nothing would be left to clear the search with.
          apply(ul, box, "");
          box.remove();
        }
        continue;
      }
      if (!box) {
        const input = /** @type {HTMLInputElement} */ (
          h("input", {
            type: "search",
            class: "ct-input",
            placeholder: t("admin.search"),
            "aria-label": t("admin.search"),
            value: queries.get(key) ?? "",
          })
        );
        const made = h("label", { class: "ct-admin__search" }, icon("search", { size: 14 }), input, h("span", { class: "ct-admin__search-count ct-muted", "aria-live": "polite" }));
        made.dataset.key = key;
        // The list after the box now: a section may have drawn it again since.
        const list = () => /** @type {HTMLUListElement | null} */ (made.nextElementSibling instanceof HTMLUListElement ? made.nextElementSibling : null);
        const change = (/** @type {string} */ value) => {
          queries.set(made.dataset.key ?? key, value);
          const now = list();
          if (now) apply(now, made, value);
        };
        input.addEventListener("input", () => change(input.value));
        input.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && input.value) {
            e.preventDefault();
            input.value = "";
            change("");
          }
        });
        ul.before(made);
        box = made;
      }
      // The box's own text is what filters, whatever moved around it.
      box.dataset.key = key;
      apply(ul, box, /** @type {HTMLInputElement} */ (box.querySelector("input")).value);
    }
  };
  const observer = new MutationObserver(() => {
    if (!frame) frame = requestAnimationFrame(scan);
  });
  observer.observe(root, { childList: true, subtree: true });
  scan();
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
}
