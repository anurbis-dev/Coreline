// Pure helpers for the client site's notifications (ADR-0100): a notice's line and where it leads.

import { t } from "../i18n/index.js";
import { clientHref, recordName } from "./client-site.js";

/**
 * A notice's message key and parameters, from the listing's `types` and the notice (pure, for tests).
 * @param {any} types
 * @param {any} n
 * @returns {[string, Record<string, string | number>]}
 */
export function noticeMessage(types, n) {
  const list = recordName(types, n.container.type, n.container);
  if (n.kind === "studio_reply") {
    const item = n.item ? recordName(types, n.item.type, n.item) : "";
    return ["client.notices.studioReply", { count: n.count, item }];
  }
  const label = types?.[n.itemType];
  const items = String((n.count === 1 ? label?.label : label?.labelPlural) ?? "").toLowerCase();
  return ["client.notices.itemsAdded", { count: n.count, items, list }];
}

/** A notice's line. @param {any} types @param {any} n */
export function noticeText(types, n) {
  return t(...noticeMessage(types, n));
}

/** Where a notice leads: the list for added items, the item in its list for a reply. @param {any} n */
export function noticeHref(n) {
  return n.kind === "studio_reply" && n.item ? clientHref.review(n.container.type, n.container.id, n.item.id) : clientHref.container(n.container.type, n.container.id);
}
