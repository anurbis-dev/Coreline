// Client accounts and client groups as the studio's screens use them (ADR-0098): an account's invite state, the
// containers on a project's client site (those whose flag field is on: ordinary data, set in the grid or on the record
// page like any field), and the client sharing setting's editor model. Nothing here names a playlist or a version:
// containers and their flag come from the setting (rule 1). The loads at the end are cached per page view and dropped
// after a change made here.

import { api } from "./api.js";
import { onSessionChange } from "./session.js";

/**
 * @typedef {{ id: number, login: string, name: string, email: string | null, active: boolean, kind?: string }} ClientUser
 * @typedef {{ user: ClientUser, createdAt: string, lastSignInAt: string | null, invite: { expiresAt: string } | null,
 *   groups: { id: number, name: string, project: number }[] }} ClientAccount
 * @typedef {{ id: number, project: number, name: string, createdAt: string,
 *   members: { id: number, login: string, name: string, active: boolean }[] }} ClientGroup
 * @typedef {{ type: string, items: string, itemType: string, flag: string, fields: string[] }} SharedContainer
 * @typedef {{ containers: SharedContainer[], items: Record<string, { fields: string[] }>, project: { fields: string[] }, problems: string[] }} ResolvedSharing
 *   the setting as GET /admin/client-sharing resolves it against the schema now
 * @typedef {{ field: string, approve: string, changes: string } | null} DecisionSetting
 * @typedef {{ containers: { type: string, items: string, flag: string, fields: string[] }[], items: Record<string, { fields: string[], decision?: DecisionSetting }>, project: { fields: string[] }, notes?: Record<string, unknown> | null }} SharingSetting
 *   the stored setting `client.sharing`
 * @typedef {"deactivated" | "pending" | "signedIn" | "expired"} InviteState
 * @typedef {import("./schema.js").Schema} Schema
 * @typedef {import("./schema.js").EntityType} EntityType
 * @typedef {import("./schema.js").Field} Field
 */

/**
 * Where an account stands: deactivated; an unused invite link waiting (its expiry passed only if the page stayed open);
 * signed in at least once with no link waiting; or never signed in and the link used up, expired or replaced, so a new
 * link is needed. The link itself is never shown again after it was made (the server keeps only its hash).
 * @param {ClientAccount} a
 * @param {number} now milliseconds
 * @returns {InviteState}
 */
export function inviteState(a, now) {
  if (!a.user.active) return "deactivated";
  if (a.invite && Date.parse(a.invite.expiresAt) > now) return "pending";
  return a.lastSignInAt ? "signedIn" : "expired";
}

/**
 * The filter for the containers on a project's client site: the flag is on, in that project. The server's scope adds
 * that the record is live (a query reads live records only).
 * @param {SharedContainer} c
 * @param {number} project
 */
export const onSiteFilter = (c, project) => ({ and: [{ field: "project", op: "is", value: { type: "project", id: project } }, { field: c.flag, op: "is", value: true }] });

/**
 * Whether records of a type can be on the client site: the type is a container of the resolved setting.
 * @param {ResolvedSharing | null | undefined} sharing
 * @param {string} typeKey
 */
export const isContainer = (sharing, typeKey) => Boolean(sharing?.containers.some((c) => c.type === typeKey));

// --- The sharing setting's editor ---------------------------------------------------------------

/**
 * Whether a client may read a field, as the server decides (`clientReadable`, ADR-0098): stored data only, never a
 * link (it names records outside the share), a query or formula field, or a finance field. Built-ins are always read
 * and never listed.
 * @param {Field} f
 */
export function clientReadable(f) {
  if (f.builtin || f.computed || f.settings?.finance === true) return false;
  return f.type !== "entity" && f.type !== "multi_entity" && f.type !== "rollup";
}

/**
 * The fields of a type a client may be shown, in schema order.
 * @param {EntityType | undefined} type
 */
export const readableFields = (type) => (type ? type.fields.filter(clientReadable) : []);

/**
 * The fields of a type that can be its client site flag, as the server decides: stored checkboxes (not built in, not
 * computed). `client_review` ("Show on client site" in the starter template) first.
 * @param {EntityType | undefined} type
 */
export function flagCandidates(type) {
  const out = (type?.fields ?? []).filter((f) => f.type === "checkbox" && !f.builtin && !f.computed);
  return out.sort((a, b) => Number(b.key === "client_review") - Number(a.key === "client_review"));
}

/**
 * What can be a container: a stored list of links (multi_entity) of a project type to one other project type. Each is
 * a type and its list field.
 * @param {Schema} schema
 * @returns {{ type: EntityType, field: Field, itemType: EntityType }[]}
 */
export function containerCandidates(schema) {
  const out = [];
  for (const type of schema.entityTypes) {
    if (!type.projectScoped || type.key === "project") continue;
    for (const field of type.fields) {
      const targets = field.targets ?? field.settings?.targets ?? [];
      if (field.type !== "multi_entity" || field.builtin || field.computed || targets.length !== 1) continue;
      const itemType = schema.entityTypes.find((x) => x.key === targets[0]);
      if (itemType?.projectScoped && itemType.key !== "project") out.push({ type, field, itemType });
    }
  }
  return out;
}

/**
 * The setting to save from the editor's choices: the chosen containers in the order given, item field lists for the
 * types those containers hold (kept from `items` where chosen, empty otherwise), and the project's fields. Item types
 * no container holds any more are dropped, so the setting says only what is used. A held type's decision field and the
 * client notes part (ADR-0099), which the editor does not change, are kept.
 * @param {SharingSetting} draft
 * @param {Schema} schema
 * @returns {SharingSetting}
 */
export function sharingSetting(draft, schema) {
  /** @type {SharingSetting["items"]} */
  const items = {};
  const seen = new Set();
  const containers = [];
  for (const c of draft.containers) {
    if (seen.has(c.type)) continue;
    seen.add(c.type);
    containers.push({ type: c.type, items: c.items, flag: c.flag, fields: [...c.fields] });
    const field = schema.entityTypes.find((x) => x.key === c.type)?.fields.find((f) => f.key === c.items);
    const target = (field?.targets ?? field?.settings?.targets ?? [])[0];
    const decision = target ? draft.items[target]?.decision : undefined;
    if (target && !items[target]) items[target] = { fields: [...(draft.items[target]?.fields ?? [])], ...(decision !== undefined ? { decision } : {}) };
  }
  return { containers, items, project: { fields: [...draft.project.fields] }, ...(draft.notes !== undefined ? { notes: draft.notes } : {}) };
}

/**
 * The setting's fields in the schema's order with those a client may not read left out: the editor shows and saves
 * only what the server accepts, so an old or hand-written setting does not block a save.
 * @param {readonly string[]} keys
 * @param {EntityType | undefined} type
 */
export function readableKeys(keys, type) {
  const wanted = new Set(keys);
  return readableFields(type)
    .filter((f) => wanted.has(f.key))
    .map((f) => f.key);
}

// --- Loads --------------------------------------------------------------------------------------

/** @type {Promise<ResolvedSharing> | null} */
let sharingLoad = null;

// Another person may not be an administrator: nothing known is kept.
onSessionChange(() => {
  sharingLoad = null;
});

/** The resolved sharing setting (administrators only), loaded once. @returns {Promise<ResolvedSharing>} */
export function loadClientSharing() {
  if (!sharingLoad) {
    const load = api("GET", "/admin/client-sharing");
    load.catch(() => {
      if (sharingLoad === load) sharingLoad = null;
    });
    sharingLoad = load;
  }
  return sharingLoad;
}

/** After the setting changed here: the next ask reads it again. */
export function forgetClientSharing() {
  sharingLoad = null;
}
