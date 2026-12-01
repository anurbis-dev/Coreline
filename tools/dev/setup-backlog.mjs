// Sets up the Coreline backlog in a local Coreline (docs/backlog.md, ADR-0027). Safe to run again.
//   node tools/dev/setup-backlog.mjs [--server http://localhost:3000] [--owner "Full Name"]
// Signs in as `admin` with CORELINE_ADMIN_PASSWORD, or deploy/data/admin-password (the password set at install),
// and makes sure that:
// - the starter schema is imported (note statuses and threads come with it);
// - a project "Cuetrack" (BACKLOG_PROJECT) exists, with the admin and the `claude` user as members;
// - the owner has a person record linked to `admin`, and `claude` one named "Claude";
// - `claude` (not an administrator) holds the role `backlog_agent`: notes in that project, read people;
// - `claude` has an API key in deploy/data/claude-api-key (git-ignored), used by agent sessions.
// Prints what it did as JSON; never prints passwords or keys.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { envVar } from "../../packages/shared/src/node/rename.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ options: { server: { type: "string", default: "http://localhost:3000" }, owner: { type: "string", default: "Owner" } } });
const server = values.server.replace(/\/$/, "");
const keyFile = `${repo}deploy/data/claude-api-key`;
const done = [];
// The backlog project keeps the name it has on the owner's server: it is a record, not the product name (ADR-0035).
// A new name here would make a second, empty project next to the real backlog.
const BACKLOG_PROJECT = "Cuetrack";

/**
 * @param {string} token
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 */
async function call(token, method, path, body) {
  const res = await fetch(`${server}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${JSON.stringify(data?.error ?? data)}`);
  return data;
}

/** @param {string} login @param {string} password */
async function signIn(login, password) {
  const res = await fetch(`${server}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login, password, returnToken: true }) });
  if (!res.ok) throw new Error(`signing in as ${login} failed: HTTP ${res.status}`);
  return (await res.json()).token;
}

const adminPassword = envVar(process.env, "ADMIN_PASSWORD") ?? readFileSync(`${repo}deploy/data/admin-password`, "utf8").trim();
const admin = await signIn("admin", adminPassword).catch((e) => {
  throw new Error(`${e.message}. If the admin password was changed, run with CORELINE_ADMIN_PASSWORD set (ask the owner).`);
});

const schema = JSON.parse(readFileSync(`${repo}templates/production-schema.json`, "utf8"));
const imported = await call(admin, "POST", "/schema/import", { document: schema });
if (imported.plan.statusLists.length || imported.plan.entityTypes.length || imported.plan.fields.length) done.push({ schemaImported: imported.plan });

/** One record of a type matching a field value, or null. */
async function findOne(type, field, value) {
  const { records } = await call(admin, "POST", "/query", { type, filter: { field, op: "is", value }, limit: 1 });
  return records[0] ?? null;
}
async function ensureRecord(type, field, value, fields) {
  const found = await findOne(type, field, value);
  if (found) return found;
  const { records } = await call(admin, "POST", "/batch", { ops: [{ op: "create", type, fields }] });
  done.push({ created: `${type} ${value}` });
  return records[0];
}

const project = await ensureRecord("project", "name", BACKLOG_PROJECT, { name: BACKLOG_PROJECT, code: "CT", status: "active" });
const users = (await call(admin, "GET", "/admin/users")).users;
const adminUser = users.find((u) => u.login === "admin");

if (!adminUser.person) {
  // Departments are records since ADR-0044; a fresh server seeds "Production" with code "prod".
  const production = await findOne("department", "code", "prod");
  const owner = await ensureRecord("person", "name", values.owner, { name: values.owner, ...(production ? { department: { type: "department", id: production.id } } : {}) });
  await call(admin, "PATCH", `/admin/users/${adminUser.id}`, { person: { type: "person", id: owner.id } });
  done.push({ linked: `admin → person ${owner.id}` });
}

const claudePerson = await ensureRecord("person", "name", "Claude", { name: "Claude", email: "claude@coreline.local" });
let claude = users.find((u) => u.login === "claude");
// A random password nobody needs: the agent uses its API key; an administrator can reset it.
const password = randomBytes(24).toString("base64url");
if (!claude) {
  claude = (await call(admin, "POST", "/admin/users", { login: "claude", name: "Claude", password, person: { type: "person", id: claudePerson.id } })).user;
  done.push({ created: "user claude" });
}

await call(admin, "PUT", "/admin/roles/backlog_agent", {
  name: "Backlog agent",
  rules: [
    { entityType: "note", ops: ["view", "create", "edit"] },
    { entityType: "project", ops: ["view"] },
  ],
});
await call(admin, "PUT", "/admin/roles/people_reader", { name: "People reader", rules: [{ entityType: "person", ops: ["view"] }] });
const { assignments } = await call(admin, "GET", "/admin/roles");
const has = (role, projectId) => assignments.some((a) => a.role === role && a.userId === claude.id && a.projectId === projectId);
if (!has("people_reader", null)) await call(admin, "POST", "/admin/roles/people_reader/assignments", { userId: claude.id });

// Members of the project; `claude` holds backlog_agent there (a member's project roles are set with the membership).
const { members } = await call(admin, "GET", `/projects/${project.id}/members`);
if (!members.some((m) => m.user.id === adminUser.id)) {
  await call(admin, "PUT", `/projects/${project.id}/members/${adminUser.id}`, {});
  done.push({ member: "admin" });
}
if (!has("backlog_agent", project.id)) {
  await call(admin, "PUT", `/projects/${project.id}/members/${claude.id}`, { roles: ["backlog_agent"] });
  done.push({ member: "claude", roles: ["backlog_agent"] });
}

// The API key: kept when it still works, otherwise a new one through a fresh password.
let keyWorks = false;
if (existsSync(keyFile)) {
  const res = await fetch(`${server}/api/auth/me`, { headers: { authorization: `Bearer ${readFileSync(keyFile, "utf8").trim()}` } });
  keyWorks = res.ok && (await res.json()).user.login === "claude";
}
if (!keyWorks) {
  await call(admin, "PATCH", `/admin/users/${claude.id}`, { password, active: true });
  const session = await signIn("claude", password);
  const key = await call(session, "POST", "/auth/api-keys", { name: "backlog agent" });
  await call(session, "POST", "/auth/logout");
  writeFileSync(keyFile, `${key.token}\n`, { mode: 0o600 });
  done.push({ apiKey: "deploy/data/claude-api-key" });
}

console.log(JSON.stringify({ project: { id: project.id, name: BACKLOG_PROJECT }, claude: { userId: claude.id, person: claudePerson.id }, done }, null, 2));
