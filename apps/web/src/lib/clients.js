// Client accounts, client groups and shares as the studio's screens use them (ADR-0098): an account's invite state,
// which groups share a record, the share and unshare calls a "Send to client" dialog makes, and the client sharing
// setting's editor model. Nothing here names a playlist or a version: containers come from the setting (rule 1).
// The loads at the end are cached per page view and dropped after a change made here.

import { api } from "./api.js";
import { onSessionChange } from "./session.js";

/**
 * @typedef {{ id: number, login: string, name: string, email: string | null, active: boolean, kind?: string }} ClientUser
 * @typedef {{ user: ClientUser, createdAt: string, lastSignInAt: string | null, invite: { expiresAt: string } | null,
 *   groups: { id: number, name: string, project: number }[] }} ClientAccount
 * @typedef {{ type: string, id: number, sharedAt: string, sharedBy: number | null }} Share
 * @typedef {{ id: number, project: number, name: string, createdAt: string,
 *   members: { id: number, login: string, name: string, active: boolean }[], shares: Share[] }} ClientGroup
 * @typedef {{ type: string, items: string, itemType: string, fields: string[] }} SharedContainer
 * @typedef {{ containers: SharedContainer[], items: Record<string, { fields: string[] }>, project: { fields: string[] }, problems: string[] }} ResolvedSharing
 *   the setting as GET /admin/client-sharing resolves it against the schema now
 * @typedef {{ field: string, approve: string, changes: string } | null} DecisionSetting
 * @typedef {{ containers: { type: string, items: string, fields: string[] }[], items: Record<string, { fields: string[], decision?: DecisionSetting }>, project: { fields: string[] }, notes?: Record<string, unknown> | null }} SharingSetting
 *   the stored setting `client.sharing`
 * @typedef {{ type: string, id: number, projectId: number }} RecordRef
 * @typedef {{ group: ClientGroup, record: RecordRef, op: "share" | "unshare" }} ShareChange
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

/** @param {RecordRef} r */
const refKey = (r) => `${r.type}:${r.id}`;

/**
 * Whether a group shares a record.
 * @param {ClientGroup} g
 * @param {{ type: string, id: number }} r
 */
export const shares = (g, r) => g.shares.some((s) => s.type === r.type && s.id === r.id);

/**
 * The groups that share a record, by name.
 * @param {readonly ClientGroup[]} groups
 * @param {{ type: string, id: number }} r
 */
export function sharedWith(groups, r) {
  return groups.filter((g) => shares(g, r)).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * For each group, how many of the records it can take (those of its own project) it shares, and of how many.
 * `state` is what its check box shows: all, none or some (indeterminate).
 * @param {readonly ClientGroup[]} groups
 * @param {readonly RecordRef[]} records
 * @returns {Map<number, { shared: number, of: number, state: "all" | "none" | "some" }>}
 */
export function shareStates(groups, records) {
  const out = new Map();
  for (const g of groups) {
    const mine = records.filter((r) => r.projectId === g.project);
    const shared = mine.filter((r) => shares(g, r)).length;
    out.set(g.id, { shared, of: mine.length, state: shared === 0 ? "none" : shared === mine.length ? "all" : "some" });
  }
  return out;
}

/**
 * The calls that make each group's shares match what was chosen: true shares every record of the group's project with
 * it, false unshares them, null (an indeterminate box left alone) changes nothing. A record is shared only with groups
 * of its own project; the server refuses anything else.
 * @param {readonly ClientGroup[]} groups
 * @param {readonly RecordRef[]} records
 * @param {ReadonlyMap<number, boolean | null>} chosen by group id
 * @returns {ShareChange[]}
 */
export function shareChanges(groups, records, chosen) {
  /** @type {ShareChange[]} */
  const out = [];
  const seen = new Set();
  for (const g of groups) {
    const want = chosen.get(g.id);
    if (want === null || want === undefined) continue;
    for (const record of records) {
      if (record.projectId !== g.project || seen.has(`${g.id}|${refKey(record)}`)) continue;
      seen.add(`${g.id}|${refKey(record)}`);
      if (want && !shares(g, record)) out.push({ group: g, record, op: "share" });
      if (!want && shares(g, record)) out.push({ group: g, record, op: "unshare" });
    }
  }
  return out;
}

/**
 * The server path of one change.
 * @param {ShareChange} c
 */
export const sharePath = (c) => `/admin/client-groups/${c.group.id}/shares/${c.record.type}/${c.record.id}`;

/**
 * Whether records of a type can be sent to clients: the type is a container of the resolved setting.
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
    containers.push({ type: c.type, items: c.items, fields: [...c.fields] });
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
// The last answer stays known while a newer one loads, so a button drawn from it never flips to a wrong state during a
// refresh (docs/ui-states.md, rule 9). Only a change made on this page announces itself (CLIENT_SHARES_EVENT); a load
// that finishes is picked up by whoever asked for it.

/** @type {Promise<ResolvedSharing> | null} */
let sharingLoad = null;
/** @type {ResolvedSharing | null} */
let sharingKnown = null;
/** @type {Map<number, Promise<ClientGroup[]>>} */
const groupLoads = new Map();
/** @type {Map<number, ClientGroup[]>} */
const groupsKnown = new Map();

// Another person may see other groups: nothing known is kept.
onSessionChange(() => {
  sharingLoad = null;
  sharingKnown = null;
  groupLoads.clear();
  groupsKnown.clear();
});

/** The resolved sharing setting (administrators only), loaded once. @returns {Promise<ResolvedSharing>} */
export function loadClientSharing() {
  if (!sharingLoad) {
    const load = api("GET", "/admin/client-sharing").then((/** @type {ResolvedSharing} */ s) => {
      if (sharingLoad === load) sharingKnown = s;
      return s;
    });
    load.catch(() => {
      if (sharingLoad === load) sharingLoad = null;
    });
    sharingLoad = load;
  }
  return sharingLoad;
}

/** The sharing setting when it was loaded already, else null; for menus drawn at once. */
export const knownClientSharing = () => sharingKnown;

/** After the setting changed here: the next ask reads it again; until then the last answer stays known. */
export function forgetClientSharing() {
  sharingLoad = null;
}

/**
 * A project's client groups with their members and shares (administrators only), loaded once per project; `fresh`
 * reads them again (another administrator may have changed them) while the last answer stays known.
 * @param {number} project
 * @param {boolean} [fresh]
 * @returns {Promise<ClientGroup[]>}
 */
export function loadClientGroups(project, fresh = false) {
  let load = fresh ? undefined : groupLoads.get(project);
  if (!load) {
    const next = api("GET", `/admin/client-groups?project=${project}`).then((/** @type {{ groups: ClientGroup[] }} */ d) => {
      if (groupLoads.get(project) === next) groupsKnown.set(project, d.groups);
      return d.groups;
    });
    next.catch(() => {
      if (groupLoads.get(project) === next) groupLoads.delete(project);
    });
    groupLoads.set(project, next);
    load = next;
  }
  return load;
}

/** The last loaded groups of a project, or null. @param {number} project */
export const knownClientGroups = (project) => groupsKnown.get(project) ?? null;

/**
 * After groups or shares changed on this page: the next ask reads them again, and whoever shows them is told.
 * @param {number} [project] one project, or all
 */
export function forgetClientGroups(project) {
  if (project === undefined) groupLoads.clear();
  else groupLoads.delete(project);
  announceClientShares(project);
}

/**
 * Tells whoever shows a project's groups that they changed and were read again here.
 * @param {number} [project] one project, or all
 */
export function announceClientShares(project) {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(CLIENT_SHARES_EVENT, { detail: { project: project ?? null } }));
}

/** Fired on `window` when shares or groups changed from this page; `detail.project` is null for all projects. */
export const CLIENT_SHARES_EVENT = "ct-client-shares";
