// HTTP API for schema, batch writes, and queries (docs/API.md). Every route except login needs a signed-in user
// (session cookie, or a session token or API key as Bearer); data routes run with that user's access (ADR-0009).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { FIELD_TYPES, hasNames, UI_LANGUAGES, type UiLanguage } from "@coreline/shared";
import { languageOf } from "./language.ts";
import { localizeSchema } from "../meta/localize.ts";
import { FormulaCheckError, MetaError, PROJECT_TYPE, type FieldMeta, type LoadedSchema, type MetaService } from "../meta/meta.ts";
import { applyBatch, ConflictError, MAX_BATCH, StaleSchemaError, WriteError, type WriteOp } from "../data/write.ts";
import { countRecords, MAX_LIMIT, queryRecords, QueryError, type QueryInput } from "../data/query.ts";
import { CountsCache } from "../data/counts-cache.ts";
import { AGGREGATE_OPS, facetCounts, groupCountsWithLimit, MAX_AGGREGATES, MAX_FACET_LIMIT, MAX_GROUP_LIMIT, MAX_LEVELS, MAX_SECTIONS, runAggregates, panelSectionProblem, sectionKey, type FacetSection, type AggregateQuery } from "../data/aggregate.ts";
import { SchemaCache } from "./schema-cache.ts";
import { checkTasksModel, isTasksModel, modelFor, type TasksModel } from "../tasks/model.ts";
import { checkWorkloadModel, isWorkloadModel, workloadFor } from "../people/workload-model.ts";
import { checkMoneyModel, isMoneyModel, moneyFor } from "../money/model.ts";
import { MAX_PEOPLE, MAX_WEEKS, readWorkload, readWorkloadCell } from "../people/workload.ts";
import { applyTemplates, autoTemplates, MAX_APPLY_RECORDS } from "../tasks/templates.ts";
import { MAX_MOVES, scheduleTask, type ScheduleInput } from "../tasks/schedule.ts";
import { readCriticalPath } from "../tasks/critical-path.ts";
import { importRecords, MAX_IMPORT_ROWS, type ImportInput } from "../data/import.ts";
import { inContext, overviewFor, READS, readRequest, type ReadKind } from "./overview.ts";

const MAX_READS = 20;
const READ_PARALLEL = 4;
import { exportSchema, importSchema, planImport } from "../meta/transfer.ts";
import { formulaReadable } from "../data/computed.ts";
import { queryDrill } from "../data/query-drill.ts";
import { checkFormulaValues, FORMULA_SAMPLE, type FormulaCheckInput } from "../data/formula-check.ts";
import { FieldJobs } from "../meta/field-jobs.ts";
import { recordHistory } from "../data/history.ts";
import { addHoliday, removeHoliday } from "../calendar.ts";
import { addEmbedHost, removeEmbedHost } from "../embed-hosts.ts";
import { checkFeeds, readFeeds, setFeedRule } from "../data/feeds.ts";
import { holidaysOf, loadSettings, PUBLIC_SETTINGS, SETTINGS, SettingsError, updateSettings } from "../settings.ts";
import { checkMirrorShape, resolveMirror, type NoteMirrorConfig } from "../review/mirror-config.ts";
import { checkSharingShape, resolveSharing, type ClientSharing } from "../clients/config.ts";
import { AuthError, rowToUser, USER_COLUMNS, type Authenticated, type AuthService } from "../auth/auth.ts";
import { PermissionError, type Access, type PermissionService } from "../auth/permissions.ts";
import { registerAuthRoutes, sessionCookie } from "./auth-routes.ts";
import { registerSsoRoutes } from "./sso-routes.ts";
import { registerHandoffRoutes } from "./handoff-routes.ts";
import { SsoService } from "../auth/sso.ts";
import { HandoffService } from "../auth/handoff.ts";
import { TwoFactorService } from "../auth/two-factor.ts";
import type { OidcClient } from "../auth/oidc.ts";
import { registerFileRoutes } from "./file-routes.ts";
import { registerClientRoutes } from "./client-routes.ts";
import { registerBrandingRoutes } from "./branding-routes.ts";
import { BrandingError } from "../clients/branding.ts";
import { ClientError } from "../clients/service.ts";
import { registerReviewRoutes } from "./review-routes.ts";
import { ReviewError } from "../review/review.ts";
import { computeColumns, MAX_COLUMN_IDS, type ColumnSpec } from "../data/columns.ts";
import { BulkError, bulkUpdate, MAX_BULK, undoTransaction, type BulkInput } from "../data/bulk.ts";
import { duplicateRecords, relatedCounts, MAX_DUPLICATE, MAX_WITH, RESET_GROUPS, type DuplicateInput } from "../data/duplicate.ts";
import { listTrash, MAX_TRASH_PAGE, moveTrash, type TrashInput, type TrashMoveInput } from "../data/trash.ts";
import { purgedRecord, purgeTrash, type CleanupQueue, type PurgeItem } from "../data/trash-purge.ts";
import { registerPipelineRoutes } from "./pipeline-routes.ts";
import { NAMES, registerSchemaAdminRoutes } from "./schema-admin-routes.ts";
import { registerViewRoutes } from "./view-routes.ts";
import { registerDashboardRoutes } from "./dashboard-routes.ts";
import { registerBaselineRoutes } from "./baseline-routes.ts";
import { registerAutomationRoutes } from "./automation-routes.ts";
import { AutomationError } from "../automation/service.ts";
import { registerMoneyRoutes } from "./money-routes.ts";
import { registerWebhookRoutes } from "./webhook-routes.ts";
import { WebhookError, WebhookService } from "../webhooks/service.ts";
import { NO_ALLOW_LIST, type AllowList } from "../webhooks/net.ts";
import { WebhookDeliveries } from "../webhooks/deliveries.ts";
import type { SendOptions } from "../webhooks/http.ts";
import { RateError } from "../money/rates.ts";
import { registerSearchRoutes } from "./search-routes.ts";
import { registerJournalRoutes } from "./journal-routes.ts";
import { JournalError } from "../data/journal-log.ts";
import { registerMemberRoutes } from "./member-routes.ts";
import { registerDeckRoutes } from "./deck-routes.ts";
import { registerDeckReleaseRoutes } from "./deck-release-routes.ts";
import { DeckReleaseError, DeckReleases } from "../deck/releases.ts";
import { DeckError, DeckRouter } from "../realtime/decks.ts";
import { MemberError } from "../projects/members.ts";
import { registerNotificationRoutes } from "./notification-routes.ts";
import { registerMarkRoutes } from "./mark-routes.ts";
import { MarkError } from "../people/marks.ts";
import { NotificationError } from "../notifications/notifications.ts";
import { MAX_VIEW_ROWS, ViewError, viewRead } from "../data/views.ts";
import { ExportBusyError, registerExportRoutes } from "./export-routes.ts";
import { PipelineError, PipelineService } from "../pipeline/pipeline.ts";
import { PathError } from "@coreline/shared";
import { FileError, type FileService } from "../files/files.ts";
import { thumbnailSources } from "../meta/thumbnail.ts";

export interface ApiDeps {
  pool: pg.Pool;
  meta: MetaService;
  auth: AuthService;
  perms: PermissionService;
  /** Mark the session cookie Secure (HTTPS deployments). */
  secureCookies: boolean;
  /** Uploads and media (ADR-0013); without it file routes answer 503. */
  files?: FileService;
  /** CSV exports (ADR-0084): how long a client may read nothing before its export ends; tests shorten it. */
  exportIdleMs?: number;
  /** Login signed in without a password from this machine (ADR-0029); unset in every deployment. */
  localSignIn?: string;
  /** Path templates (ADR-0016); one is created when not given. */
  pipeline?: PipelineService;
  /** The server's version (set by buildApp). */
  version?: string;
  /** Coreline Decks online, shared with the realtime hub (ADR-0050); without it no Deck is ever online. */
  decks?: DeckRouter;
  /** Sends the file cleanup job after a permanent delete (ADR-0081); without it the worker's sweep picks the files up. */
  cleanupQueue?: CleanupQueue;
  /** The server's SESSION_SECRET: webhook secrets are encrypted under a key derived from it (ADR-0091). */
  sessionSecret?: string;
  /** Private webhook targets the operator allowlisted (WEBHOOK_ALLOW_PRIVATE, ADR-0091). */
  webhookAllow?: AllowList;
  /** Starts a hook's sender in the worker now (redeliver, ADR-0091); without it the worker's minute sweep finds it. */
  webhookWake?: (hookId: number) => Promise<void>;
  /** PUBLIC_URL: the origin people reach the server at, for the OIDC redirect URI (ADR-0114). */
  publicUrl?: string;
  /** For tests: an OIDC client with a fake clock or fetch (ADR-0114). */
  oidc?: OidcClient;
  /** For tests: a resolver in place of the system's for webhook test sends. */
  webhookNet?: Omit<SendOptions, "allow">;
}

declare module "fastify" {
  interface FastifyRequest {
    authenticated: Authenticated | null;
  }
}

class UnauthorizedError extends Error {}

/** Error code of every other call from a session that must set a new password first (ADR-0054). */
export const PASSWORD_CHANGE_REQUIRED = "password_change_required";
/** What such a session may still call: who am I, set the new password, sign out, sign in again. */
const PASSWORD_CHANGE_ROUTES = new Set([
  "GET /api/auth/me",
  "POST /api/auth/password",
  "PUT /api/auth/language",
  "POST /api/auth/logout",
  "POST /api/auth/login",
  "POST /api/auth/login/2fa",
  "GET /api/auth/local",
  "POST /api/auth/local",
]);

/** Error code of every other call from a session that must enrol a second factor first (ADR-0114). */
export const TWO_FACTOR_SETUP_REQUIRED = "two_factor_setup_required";
/** What such a session may still call: who am I, enrol, sign out, sign in again. */
const TWO_FACTOR_SETUP_ROUTES = new Set([
  "GET /api/auth/me",
  "POST /api/auth/2fa/setup",
  "POST /api/auth/2fa/enable",
  "POST /api/auth/logout",
  "POST /api/auth/login",
  "POST /api/auth/login/2fa",
  "GET /api/auth/providers",
]);

/** Error code of a studio route called by a client account (ADR-0098). */
export const CLIENT_ACCOUNT = "client_account";
/**
 * The routes a client session reaches (ADR-0098), as declared (matched route patterns, so no spelling of a path can slip
 * past): who am I, sign in and out, a new password, the client API, signed media, and signed URLs of a visible file
 * field (through the client's own Access). Everything else answers 403.
 */
const CLIENT_ROUTES = new Set([
  "GET /api/auth/me",
  "POST /api/auth/login",
  "POST /api/auth/logout",
  "POST /api/auth/password",
  "PUT /api/auth/language",
  "GET /api/records/:type/:id/files/:field",
  "GET /api/media/:id/:kind",
  "HEAD /api/media/:id/:kind",
  "GET /api/media/:id/zip/:exp/:sig/*",
  "HEAD /api/media/:id/zip/:exp/:sig/*",
]);
export function clientMayCall(method: string, route: string | undefined): boolean {
  if (!route) return false;
  return CLIENT_ROUTES.has(`${method} ${route}`) || route.startsWith("/api/client/");
}

function signedIn(req: FastifyRequest): Authenticated {
  if (!req.authenticated) throw new UnauthorizedError("sign in first");
  return req.authenticated;
}

function requireAdmin(req: FastifyRequest): number {
  const a = signedIn(req);
  if (!a.user.isAdmin) throw new PermissionError("administrators only");
  return a.user.id;
}

const KEY = { type: "string", pattern: "^[a-z][a-z0-9_]{0,39}$" } as const;
const LABEL = { type: "string", minLength: 1, maxLength: 200 } as const;
const filterSchema = { type: "object" } as const;
const COLUMNS = { type: "array", maxItems: 20, items: { type: "object" } } as const;
// IANA names, also those with digits or signs in the first part (EST5EDT, GMT+0); the write path checks the zone exists.
const TIME_ZONE = { type: "string", maxLength: 64, pattern: "^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$" } as const;
const sortSchema = {
  type: "array",
  maxItems: 5,
  items: { type: "object", required: ["field"], additionalProperties: false, properties: { field: { type: "string" }, dir: { enum: ["asc", "desc"] } } },
} as const;

export function registerApi(app: FastifyInstance, deps: ApiDeps): void {
  const schemas = new SchemaCache(deps.pool, deps.meta);
  const jobs = new FieldJobs(deps.pool);
  /** Filter panel section counts, kept until the journal shows a change they depend on (ADR-0048). */
  const counts = new CountsCache(deps.pool);
  /**
   * The signed-in user's access, compiled against the current schema with names in the reader's language (ADR-0119):
   * every path that reads `access.schema` shows the same names.
   */
  const accessOf = async (req: FastifyRequest): Promise<Access> => deps.perms.accessFor(signedIn(req).user, localizeSchema(await schemas.get(), languageOf(req)));

  app.decorateRequest("authenticated", null);
  app.register(
    async (api) => {
      api.addHook("onRequest", async (req, reply) => {
        const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        const token = bearer ?? sessionCookie(req.headers.cookie);
        req.authenticated = token ? await deps.auth.authenticate(token) : null;
        // A session that must set a new password reaches only these routes until it does (ADR-0054).
        if (req.authenticated?.passwordChangeRequired && !PASSWORD_CHANGE_ROUTES.has(`${req.method} ${req.url.split("?")[0]}`)) {
          return reply.code(403).send({ error: { code: PASSWORD_CHANGE_REQUIRED, message: "set a new password first (POST /api/auth/password)" } });
        }
        // A session that must enrol a second factor reaches only these routes until it does (ADR-0114); a forced
        // password change comes first.
        if (req.authenticated?.twoFactorSetupRequired && !req.authenticated.passwordChangeRequired && !TWO_FACTOR_SETUP_ROUTES.has(`${req.method} ${req.url.split("?")[0]}`)) {
          return reply.code(403).send({ error: { code: TWO_FACTOR_SETUP_REQUIRED, message: "set up two-factor authentication first (POST /api/auth/2fa/setup)" } });
        }
        // A client account reaches only its own short list of routes; every studio route is closed to it (ADR-0098).
        if (req.authenticated?.user.kind === "client" && !clientMayCall(req.method, req.routeOptions.url)) {
          return reply.code(403).send({ error: { code: CLIENT_ACCOUNT, message: "client accounts use the client site" } });
        }
      });
      api.setErrorHandler((err, _req, reply) => sendError(reply, err));

      registerAuthRoutes(api, deps, { signedIn, requireAdmin, schema: () => schemas.get() });
      const sso = new SsoService(deps.pool, deps.auth, deps.sessionSecret, deps.oidc);
      const handoffs = new HandoffService(deps.pool, deps.auth);
      registerSsoRoutes(api, {
        pool: deps.pool,
        auth: deps.auth,
        sso,
        handoffs,
        twoFactor: new TwoFactorService(deps.pool, deps.auth, deps.sessionSecret),
        secureCookies: deps.secureCookies,
        publicUrl: deps.publicUrl,
        signedIn,
        requireAdmin,
      });
      registerHandoffRoutes(api, { sso, handoffs, secureCookies: deps.secureCookies, publicUrl: deps.publicUrl });
      registerFileRoutes(api, { files: deps.files, signedIn, accessOf, schema: () => schemas.get(), pool: deps.pool, requireAdmin });
      registerReviewRoutes(api, { pool: deps.pool, files: deps.files, signedIn, accessOf, schema: () => schemas.get(), reloadSchema: () => schemas.reload(), version: deps.version ?? "dev" });
      registerClientRoutes(api, { pool: deps.pool, auth: deps.auth, perms: deps.perms, secureCookies: deps.secureCookies, signedIn, requireAdmin, schema: () => schemas.get(), ...(deps.files ? { files: deps.files } : {}) });
      registerBrandingRoutes(api, { pool: deps.pool, requireAdmin, ...(deps.files ? { files: deps.files } : {}) });
      registerPipelineRoutes(api, { pool: deps.pool, pipeline: deps.pipeline ?? new PipelineService(deps.pool), accessOf, requireAdmin, schema: () => schemas.get() });

      api.get(
        "/schema",
        {
          schema: {
            querystring: {
              type: "object",
              properties: {
                project: { type: "integer", minimum: 1 },
                // Names in one language, or as stored ("primary": the admin editor), instead of the reader's (ADR-0119).
                language: { enum: [...UI_LANGUAGES, "primary"] },
              },
            },
          },
        },
        async (req) => {
          const { project, language: asked } = req.query as { project?: number; language?: UiLanguage | "primary" };
          const language = asked === "primary" ? null : (asked ?? languageOf(req));
          const schema = localizeSchema(await schemas.get(), language);
          const access = await deps.perms.accessFor(signedIn(req).user, schema);
          // Inside a project, what may be edited there: a role held only in another project does not count.
          const editing = project === undefined ? access : await deps.perms.accessInProject(signedIn(req).user, schema, project);
          return { ...describeSchema(access.schema, project, editing), language };
        },
      );
      registerViewRoutes(api, {
        pool: deps.pool,
        accessOf,
        schema: () => schemas.get(),
        accessOfUser: async (id) => {
          const row = (await deps.pool.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1 AND u.active`, [id])).rows[0];
          return row ? deps.perms.accessFor(rowToUser(row), await schemas.get()) : null;
        },
      });
      registerDashboardRoutes(api, {
        pool: deps.pool,
        accessOf,
        projectVisible: async (access, project) =>
          access.schema.types.has(PROJECT_TYPE) &&
          (await queryRecords(deps.pool, access.schema, { type: PROJECT_TYPE, filter: { field: "id", op: "is", value: project }, limit: 1 }, access)).records.length > 0,
      });
      registerSearchRoutes(api, { pool: deps.pool, accessOf });
      registerExportRoutes(api, { pool: deps.pool, accessOf, schema: () => schemas.get(), ...(deps.files ? { files: deps.files } : {}), ...(deps.exportIdleMs ? { idleMs: deps.exportIdleMs } : {}) });
      registerJournalRoutes(api, { pool: deps.pool, requireAdmin });
      registerMemberRoutes(api, { pool: deps.pool, perms: deps.perms, accessOf, requireAdmin, schema: () => schemas.get(), reload: () => schemas.reload() });
      registerDeckRoutes(api, { pool: deps.pool, decks: deps.decks ?? new DeckRouter(), signedIn, accessOf });
      registerDeckReleaseRoutes(api, { releases: new DeckReleases(deps.pool, deps.files), files: deps.files, signedIn, requireAdmin });
      registerNotificationRoutes(api, { pool: deps.pool, accessOf, requireAdmin, schema: () => schemas.get(), perms: deps.perms });
      registerMarkRoutes(api, { pool: deps.pool, accessOf });
      registerSchemaAdminRoutes(api, { meta: deps.meta, requireAdmin, schema: () => schemas.get(), reload: () => schemas.reload(), describe: describeSchema });

      // Server settings (ADR-0015): administrators only; `null` resets a key to its default.
      api.get("/settings", async (req) => {
        requireAdmin(req);
        return { settings: await loadSettings(deps.pool), defaults: Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, v.default])) };
      });
      // The settings screens are drawn from (ADR-0045), for every signed-in user.
      api.get("/ui-settings", async (req) => {
        const [all, access] = await Promise.all([loadSettings(deps.pool), accessOf(req)]);
        const settings: Record<string, unknown> = Object.fromEntries(PUBLIC_SETTINGS.map((k) => [k, all[k]]));
        // Type keys are listed only for types the reader can see (rule 3): a hidden type is not even named.
        const nav = all["ui.projectNav"];
        settings["ui.projectNav"] = { tabs: nav.tabs.filter((k) => access.schema.types.has(k)) };
        // Default filter sections: only of visible types, only sections this reader can count, no repeated keys, and
        // no empty lists, which would turn off the client's own ranking (ADR-0048).
        const sections: Record<string, unknown[]> = {};
        for (const [type, list] of Object.entries(all["ui.filterSections"])) {
          if (!access.schema.types.has(type)) continue;
          const keys = new Set<string>();
          const usable = list.filter((s) => {
            const key = sectionKey(s as FacetSection);
            if (keys.has(key) || panelSectionProblem(access.schema, type, s) !== null) return false;
            keys.add(key);
            return true;
          });
          if (usable.length) sections[type] = usable;
        }
        settings["ui.filterSections"] = sections;
        // The task model as this reader sees it: a type or field they may not see is not named (ADR-0058).
        settings["tasks.model"] = modelFor(all["tasks.model"], access);
        // The workload model as this reader sees it (ADR-0064).
        settings["workload.model"] = workloadFor(all["workload.model"], all["tasks.model"], access);
        // The money model only for finance holders (ADR-0088).
        settings["money.model"] = moneyFor(all["money.model"], all["tasks.model"], access);
        // Whether the reader holds the finance ability, so clients offer rates and the budget view only where the
        // server answers them (ADR-0088). Not a stored setting.
        settings["money.finance"] = access.finance;
        // Overview widgets naming a type or field the reader may not see are left out (ADR-0062).
        const overrides = Object.keys(all["ui.overview"].projects).map(Number);
        const seen = overrides.length
          ? (await queryRecords(deps.pool, access.schema, { type: PROJECT_TYPE, filter: { field: "id", op: "in", value: overrides }, limit: Math.min(overrides.length, MAX_LIMIT) }, access)).records.map((r) => r.id)
          : [];
        settings["ui.overview"] = overviewFor(all["ui.overview"], access, new Set(seen));
        return { settings };
      });
      api.patch("/settings", { schema: { body: { type: "object", minProperties: 1, maxProperties: 50 } } }, async (req) => {
        const actor = requireAdmin(req);
        const body = req.body as Record<string, unknown>;
        // The note mirror names schema keys: checked against the schema it will run on (ADR-0042).
        const mirror = body["review.noteMirror"];
        if (mirror !== undefined && mirror !== null && checkMirrorShape(mirror) === null) {
          const r = resolveMirror(await schemas.get(), mirror as NoteMirrorConfig);
          if ("problem" in r && r.problem) throw new SettingsError(`review.noteMirror: ${r.problem}`);
        }
        // Client sharing names schema keys: a saved setting must resolve without problems (ADR-0098). A later schema edit
        // only ever narrows it (resolveSharing leaves out what no longer qualifies).
        const sharing = body["client.sharing"];
        if (sharing !== undefined && sharing !== null && checkSharingShape(sharing) === null) {
          const r = resolveSharing(await schemas.get(), sharing as ClientSharing);
          if (r.problems.length) throw new SettingsError(`client.sharing: ${r.problems.join("; ")}`);
        }
        // A logo reference must come from an upload that passed the logo checks (ADR-0101).
        if (body["client.branding"] !== undefined) throw new SettingsError("client.branding is set through /api/admin/branding (coreline branding)");
        // The sign-in policy is checked as a whole, against providers and administrators (ADR-0114).
        if (Object.keys(body).some((k) => k.startsWith("auth."))) throw new SettingsError("auth.* settings are set through /api/admin/auth/policy (coreline auth policy)");
        // The task model names schema keys: checked against the schema it will run on (ADR-0058).
        const model = body["tasks.model"];
        if (model !== undefined && model !== null && isTasksModel(model)) {
          const problem = checkTasksModel(await schemas.get(), model);
          if (problem) throw new SettingsError(`tasks.model: ${problem}`);
        }
        // The workload model names schema keys and needs the task model (ADR-0064): checked when either changes.
        if (body["workload.model"] !== undefined || body["tasks.model"] !== undefined) {
          const stored = await loadSettings(deps.pool);
          const workload = body["workload.model"] !== undefined ? body["workload.model"] : stored["workload.model"];
          const tasks = body["tasks.model"] !== undefined ? (body["tasks.model"] as TasksModel | null) : stored["tasks.model"];
          if (workload !== null && workload !== undefined && isWorkloadModel(workload)) {
            // A task model changed alone is checked against the stored workload's fields; its closed statuses are skipped
            // where the task model no longer has a status (the grid then counts every task).
            const checked = body["workload.model"] !== undefined ? workload : { ...workload, tasks: { ...workload.tasks, closed: [] } };
            const problem = checkWorkloadModel(await schemas.get(), checked, tasks);
            if (problem) throw new SettingsError(`workload.model: ${problem}`);
          }
        }
        // The money model names schema keys and needs the task model's time logs (ADR-0088): checked when either changes.
        if (body["money.model"] !== undefined || body["tasks.model"] !== undefined) {
          const stored = await loadSettings(deps.pool);
          const money = body["money.model"] !== undefined ? body["money.model"] : stored["money.model"];
          const tasks = body["tasks.model"] !== undefined ? (body["tasks.model"] as TasksModel | null) : stored["tasks.model"];
          if (money !== null && money !== undefined && isMoneyModel(money)) {
            const problem = checkMoneyModel(await schemas.get(), money, tasks);
            // A task model changed alone may switch costing off; the follower then says why (`/api/money/status`).
            if (problem && body["money.model"] !== undefined) throw new SettingsError(`money.model: ${problem}`);
          }
        }
        // Feed rules name schema keys: checked against the schema they will run on (ADR-0079).
        if (body["activity.feeds"] !== undefined && body["activity.feeds"] !== null) await checkFeeds(deps.pool, await schemas.get(), body["activity.feeds"]);
        const settings = await updateSettings(deps.pool, actor, body);
        return { settings };
      });

      // Activity feed rules (ADR-0079): administrators read them with what the editor needs, and set one type's rule,
      // studio-wide or for a project, at a time.
      api.get("/activity/feeds", async (req) => {
        requireAdmin(req);
        return readFeeds(deps.pool, await schemas.get());
      });
      api.put(
        "/activity/feeds/:type",
        {
          schema: {
            params: { type: "object", properties: { type: { type: "string", pattern: "^[a-z][a-z0-9_]{0,62}$" } } },
            body: { type: "object", required: ["rule"], additionalProperties: false, properties: { rule: { type: ["object", "null"] }, project: { type: "integer", minimum: 1 } } },
          },
        },
        async (req) => {
          const actor = requireAdmin(req);
          const body = req.body as { rule: unknown; project?: number };
          return setFeedRule(deps.pool, await schemas.get(), actor, (req.params as { type: string }).type, body.rule, body.project ?? null);
        },
      );

      // Studio holidays (ADR-0071 amendment "holidays"): every signed-in user reads them (the Gantt and workload count
      // with them); administrators add and remove one at a time.
      api.get("/calendar/holidays", async (req) => {
        signedIn(req);
        return { holidays: (await loadSettings(deps.pool))["calendar.holidays"] };
      });
      api.post("/calendar/holidays", { schema: { body: { type: "object" } } }, async (req) => {
        const actor = requireAdmin(req);
        return addHoliday(deps.pool, actor, req.body);
      });
      api.delete<{ Params: { date: string } }>("/calendar/holidays/:date", async (req, reply) => {
        const actor = requireAdmin(req);
        const holidays = await removeHoliday(deps.pool, actor, req.params.date);
        if (!holidays) return reply.code(404).send({ error: { code: "not_found", message: `no holiday on ${req.params.date}` } });
        return { holidays };
      });

      // Hosts a web page widget may embed (ADR-0103 slice 4): every signed-in user reads them (a page says when a widget's
      // host is not on the list); administrators add and remove one at a time.
      api.get("/embed-hosts", async (req) => {
        signedIn(req);
        return { hosts: (await loadSettings(deps.pool))["ui.embedHosts"] };
      });
      api.post("/embed-hosts", { schema: { body: { type: "object", required: ["host"], additionalProperties: false, properties: { host: { type: "string", maxLength: 300 } } } } }, async (req) => {
        const actor = requireAdmin(req);
        return addEmbedHost(deps.pool, actor, (req.body as { host: string }).host);
      });
      api.delete<{ Params: { host: string } }>("/embed-hosts/:host", async (req, reply) => {
        const actor = requireAdmin(req);
        const hosts = await removeEmbedHost(deps.pool, actor, req.params.host);
        if (!hosts) return reply.code(404).send({ error: { code: "not_found", message: `"${req.params.host}" is not on the list` } });
        return { hosts };
      });

      api.post(
        "/schema/status-lists",
        {
          schema: {
            body: {
              type: "object",
              required: ["key", "label", "statuses"],
              additionalProperties: false,
              properties: {
                key: KEY,
                label: LABEL,
                names: NAMES,
                statuses: {
                  type: "array",
                  minItems: 1,
                  maxItems: 200,
                  items: {
                    type: "object",
                    required: ["key", "label"],
                    additionalProperties: false,
                    properties: { key: KEY, label: LABEL, color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, hidden: { type: "boolean" }, names: NAMES },
                  },
                },
              },
            },
          },
        },
        async (req, reply) => {
          await deps.meta.createStatusList(requireAdmin(req), req.body as Parameters<MetaService["createStatusList"]>[1]);
          return reply.code(201).send(describeSchema(await schemas.reload()));
        },
      );

      api.post(
        "/schema/entity-types",
        {
          schema: {
            body: {
              type: "object",
              required: ["key", "label"],
              additionalProperties: false,
              properties: {
                key: KEY,
                label: LABEL,
                labelPlural: LABEL,
                names: NAMES,
                pluralNames: NAMES,
                projectScoped: { type: "boolean" },
                description: { type: "string", maxLength: 2000 },
                core: { type: "boolean" },
                projectDefault: { type: "boolean" },
                searchable: { type: "boolean" },
                thumbnailField: { type: "boolean" },
              },
            },
          },
        },
        async (req, reply) => {
          await deps.meta.createEntityType(requireAdmin(req), req.body as Parameters<MetaService["createEntityType"]>[1]);
          return reply.code(201).send(describeSchema(await schemas.reload()));
        },
      );

      // The formula editor's check (ADR-0093): errors, result type and sample values; nothing is saved.
      api.post(
        "/schema/formula/check",
        {
          schema: {
            body: {
              type: "object",
              required: ["type", "formula"],
              additionalProperties: false,
              properties: {
                type: KEY,
                formula: { type: "string", maxLength: 10000 },
                field: KEY,
                sample: { type: "array", maxItems: FORMULA_SAMPLE, items: { type: "integer", minimum: 1 } },
                fieldType: { enum: [...FIELD_TYPES] },
                decimals: { type: "integer", minimum: 0, maximum: 10 },
                timeZone: { type: "string", maxLength: 64 },
              },
            },
          },
        },
        async (req) => {
          requireAdmin(req);
          const schema = await schemas.get();
          return checkFormulaValues(deps.pool, schema, await accessOf(req), req.body as FormulaCheckInput);
        },
      );
      api.post(
        "/schema/entity-types/:type/fields",
        {
          schema: {
            params: { type: "object", properties: { type: KEY } },
            body: {
              type: "object",
              // A query field (settings.query, ADR-0070) has its type derived from its definition.
              required: ["key", "label"],
              additionalProperties: false,
              properties: {
                key: KEY,
                label: LABEL,
                names: NAMES,
                type: { enum: [...FIELD_TYPES] },
                required: { type: "boolean" },
                filterable: { type: "boolean" },
                settings: { type: "object" },
                description: { type: "string", maxLength: 2000 },
                projectDefault: { type: "boolean" },
              },
            },
          },
        },
        async (req, reply) => {
          const actor = requireAdmin(req);
          const { type } = req.params as { type: string };
          await deps.meta.createField(actor, type, req.body as Parameters<MetaService["createField"]>[2]);
          return reply.code(201).send(describeSchema(await schemas.reload()));
        },
      );

      // Changing "filterable" on an existing field moves its data in the background (ADR-0008).
      api.post(
        "/schema/entity-types/:type/fields/:field/filterable",
        {
          schema: {
            params: { type: "object", properties: { type: KEY, field: KEY } },
            body: { type: "object", required: ["filterable"], additionalProperties: false, properties: { filterable: { type: "boolean" } } },
          },
        },
        async (req, reply) => {
          requireAdmin(req);
          const { type, field } = req.params as { type: string; field: string };
          const id = await jobs.request(type, field, (req.body as { filterable: boolean }).filterable);
          jobs.run(id).catch((e: unknown) => req.log.error(e));
          return reply.code(202).send(await describeJob(jobs, id));
        },
      );

      // The newest job of each field of a type, so a page opened later still sees a running or failed move.
      api.get(
        "/schema/jobs",
        { schema: { querystring: { type: "object", required: ["entityType"], additionalProperties: false, properties: { entityType: KEY } } } },
        async (req) => {
          requireAdmin(req);
          return { jobs: (await jobs.latestFor((req.query as { entityType: string }).entityType)).map(jobView) };
        },
      );

      api.get("/schema/jobs/:id", { schema: { params: { type: "object", properties: { id: { type: "integer", minimum: 1 } } } } }, async (req) => {
        requireAdmin(req);
        return describeJob(jobs, (req.params as { id: number }).id);
      });

      api.get("/schema/export", async (req, reply) => {
        requireAdmin(req);
        reply.header("content-disposition", 'attachment; filename="coreline-schema.json"');
        return exportSchema(deps.pool);
      });

      api.post(
        "/schema/import",
        { schema: { body: { type: "object", required: ["document"], additionalProperties: false, properties: { document: { type: "object" }, dryRun: { type: "boolean" } } } } },
        async (req) => {
          const actor = requireAdmin(req);
          const { document, dryRun } = req.body as { document: unknown; dryRun?: boolean };
          if (dryRun) return { plan: (await planImport(deps.pool, document)).plan, applied: false };
          const plan = await importSchema(deps.pool, deps.meta, actor, document);
          await schemas.reload();
          return { plan, applied: true };
        },
      );

      const withSchemaRetry = async <T>(req: FastifyRequest, fn: (schema: LoadedSchema, access: Access) => Promise<T>): Promise<T> => {
        const actor = signedIn(req).user;
        try {
          const schema = await schemas.get();
          return await fn(schema, await deps.perms.accessFor(actor, schema));
        } catch (e) {
          if (!(e instanceof StaleSchemaError)) throw e;
          const schema = await schemas.reload();
          return fn(schema, await deps.perms.accessFor(actor, schema));
        }
      };

      // One change on many records (ADR-0017): set values, or compute from current ones; all or nothing.
      api.post(
        "/bulk/update",
        {
          schema: {
            body: {
              type: "object",
              required: ["type"],
              additionalProperties: false,
              properties: {
                type: KEY,
                ids: { type: "array", maxItems: MAX_BULK, items: { type: "integer", minimum: 1 } },
                filter: filterSchema,
                set: { type: "object", maxProperties: 100 },
                compute: {
                  type: "object",
                  maxProperties: 100,
                  additionalProperties: {
                    type: "object",
                    minProperties: 1,
                    maxProperties: 2,
                    // One change each; `before` goes with append or move (ADR-0043). The shapes are checked by the
                    // write (computeFields): a oneOf here would let Fastify's removeAdditional strip keys per branch.
                    properties: {
                      add: { type: "number" },
                      append: { type: "array", maxItems: 1000 },
                      remove: { type: "array", maxItems: 1000 },
                      move: { type: "array", maxItems: 1000 },
                      before: {},
                    },
                    additionalProperties: false,
                  },
                },
                expectedCount: { type: "integer", minimum: 0 },
                dryRun: { type: "boolean" },
              },
            },
          },
        },
        async (req) => withSchemaRetry(req, (schema, access) => bulkUpdate(deps.pool, schema, access, req.body as BulkInput)),
      );

      // Copies of the selected records (stage p27): the fields the reader may see and edit; one journal transaction.
      api.post(
        "/bulk/duplicate",
        {
          schema: {
            body: {
              type: "object",
              required: ["type", "ids"],
              additionalProperties: false,
              properties: {
                type: KEY,
                ids: { type: "array", minItems: 1, maxItems: MAX_DUPLICATE, items: { type: "integer", minimum: 1 } },
                expectedCount: { type: "integer", minimum: 0 },
                suffix: { type: "string", maxLength: 40 },
                numbered: { type: "string", maxLength: 40 },
                timeZone: { type: "string", maxLength: 64 },
                // Related records copied with the selection (ADR-0086).
                with: {
                  type: "array",
                  maxItems: MAX_WITH,
                  items: { type: "object", required: ["type", "link"], additionalProperties: false, properties: { type: KEY, link: KEY } },
                },
                keepLinks: { type: "boolean" },
                reset: { type: "array", maxItems: RESET_GROUPS.length, uniqueItems: true, items: { type: "string", enum: [...RESET_GROUPS] } },
              },
            },
          },
        },
        async (req) => withSchemaRetry(req, (schema, access) => duplicateRecords(deps.pool, schema, access, req.body as DuplicateInput)),
      );

      // What may be copied with the selection (ADR-0086): related types and links, with their counts under it.
      api.post(
        "/bulk/duplicate/related",
        {
          schema: {
            body: {
              type: "object",
              required: ["type", "ids"],
              additionalProperties: false,
              properties: { type: KEY, ids: { type: "array", minItems: 1, maxItems: MAX_DUPLICATE, items: { type: "integer", minimum: 1 } } },
            },
          },
        },
        async (req) => withSchemaRetry(req, (schema, access) => relatedCounts(deps.pool, schema, access, req.body as { type: string; ids: number[] })),
      );

      // The Trash (ADR-0076): move many records to it and back, with what goes with them; one journal transaction.
      const trashBody = {
        type: "object",
        required: ["type", "ids"],
        additionalProperties: false,
        properties: { type: KEY, ids: { type: "array", minItems: 1, maxItems: MAX_BULK, items: { type: "integer", minimum: 1 } }, expectedCount: { type: "integer", minimum: 0 } },
      } as const;
      for (const [path, kind] of [["/bulk/delete", "delete"], ["/bulk/restore", "restore"]] as const) {
        api.post(path, { schema: { body: trashBody } }, async (req) => withSchemaRetry(req, (schema, access) => moveTrash(deps.pool, schema, access, kind, req.body as TrashMoveInput)));
      }
      api.get(
        "/trash",
        {
          schema: {
            querystring: {
              type: "object",
              additionalProperties: false,
              properties: { type: KEY, project: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: MAX_TRASH_PAGE }, cursor: { type: "string", maxLength: 200 } },
            },
          },
        },
        async (req) => withSchemaRetry(req, (schema, access) => listTrash(deps.pool, schema, access, req.query as TrashInput)),
      );
      // Permanent delete (ADR-0081): administrators only; a `purge` event per record; cannot be undone.
      api.post(
        "/trash/purge",
        {
          schema: {
            body: {
              type: "object",
              required: ["items"],
              additionalProperties: false,
              properties: {
                items: {
                  type: "array",
                  minItems: 1,
                  maxItems: MAX_BULK,
                  items: { type: "object", required: ["type", "id"], additionalProperties: false, properties: { type: KEY, id: { type: "integer", minimum: 1 } } },
                },
              },
            },
          },
        },
        async (req) => withSchemaRetry(req, (schema, access) => purgeTrash(deps.pool, schema, { access }, (req.body as { items: PurgeItem[] }).items, { queue: deps.cleanupQueue ?? null })),
      );

      // Undo a whole journal transaction (a bulk edit, a batch, or an earlier undo).
      api.post(
        "/undo",
        { schema: { body: { type: "object", required: ["tx"], additionalProperties: false, properties: { tx: { type: "integer", minimum: 1 }, partial: { type: "boolean" }, timeZone: TIME_ZONE } } } },
        async (req) => {
          // timeZone: where the rules the undo settles count dates (ADR-0087), as for a batch.
          const b = req.body as { tx: number; partial?: boolean; timeZone?: string };
          return withSchemaRetry(req, (schema, access) => undoTransaction(deps.pool, schema, access, b.tx, { partial: b.partial ?? false, ...(b.timeZone ? { timeZone: b.timeZone } : {}) }));
        },
      );

      api.post(
        "/batch",
        {
          schema: {
            body: {
              type: "object",
              required: ["ops"],
              additionalProperties: false,
              // timeZone: where a { "today": true } default counts the date (ADR-0030).
              properties: { ops: { type: "array", minItems: 1, maxItems: MAX_BATCH, items: { type: "object", required: ["op", "type"] } }, timeZone: TIME_ZONE },
            },
          },
        },
        async (req) => {
          const { ops, timeZone } = req.body as { ops: WriteOp[]; timeZone?: string };
          const options = timeZone ? { timeZone } : {};
          const actor = signedIn(req).user;
          // Batches are optimistic: changes to existing records name the version they were made against.
          const unversioned = ops.findIndex((o) => o.op !== "create" && !Number.isInteger((o as { version?: unknown }).version));
          if (unversioned >= 0) throw new WriteError(unversioned, "version is required (bulk edits without versions go through /api/bulk/update)");
          // New records get the tasks of their "apply on create" templates in the same batch (ADR-0058).
          const run = async (schema: LoadedSchema) => {
            const access = await deps.perms.accessFor(actor, schema);
            const auto = await autoTemplates(deps.pool, schema, access, ops);
            const result = await applyBatch(deps.pool, schema, actor.id, ops, access, auto ? { ...options, extend: auto.extension } : options);
            return auto && (auto.report.created || auto.report.skipped.length) ? { ...result, templates: auto.report } : result;
          };
          try {
            return await run(await schemas.get());
          } catch (e) {
            // Another server changed the schema between our check and the write: reload once and retry.
            if (!(e instanceof StaleSchemaError)) throw e;
            return run(await schemas.reload());
          }
        },
      );

      // Several reads in one request (ADR-0062): each runs through its own route as the same user, so validation,
      // permissions and limits are exactly those of the route; one failing read does not fail the others.
      api.post(
        "/read-many",
        {
          schema: {
            body: {
              type: "object",
              required: ["requests"],
              additionalProperties: false,
              properties: {
                // The project the reads are about, and the zone relative dates count in (ADR-0062: applied per read).
                project: { type: "integer", minimum: 1 },
                timeZone: TIME_ZONE,
                requests: {
                  type: "array",
                  minItems: 1,
                  maxItems: MAX_READS,
                  items: {
                    type: "object",
                    required: ["key", "read", "body"],
                    additionalProperties: false,
                    properties: { key: KEY, read: { enum: [...READS] }, body: { type: "object" } },
                  },
                },
              },
            },
          },
        },
        async (req) => {
          const access = await accessOf(req);
          const b = req.body as { project?: number; timeZone?: string; requests: Array<{ key: string; read: ReadKind; body: Record<string, unknown> }> };
          const requests = b.requests;
          const ctx = { ...(b.project !== undefined ? { project: b.project } : {}), ...(b.timeZone ? { timeZone: b.timeZone } : {}) };
          if (new Set(requests.map((r) => r.key)).size !== requests.length) throw new QueryError("request keys must be unique");
          const headers: Record<string, string> = {};
          for (const h of ["authorization", "cookie", "x-forwarded-for", "user-agent"] as const) {
            const v = req.headers[h];
            if (typeof v === "string") headers[h] = v;
          }
          const results: Record<string, { status: number; body: unknown }> = Object.create(null);
          let next = 0;
          const worker = async () => {
            while (next < requests.length) {
              const r = requests[next++]!;
              const { method, url, payload } = readRequest(r.read, inContext(access.schema, r.read, r.body, ctx));
              const res = await req.server.inject({ method, url, headers, ...(payload ? { payload } : {}) });
              results[r.key] = { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : null };
            }
          };
          await Promise.all(Array.from({ length: Math.min(READ_PARALLEL, requests.length) }, worker));
          return { results };
        },
      );

      // Import (ADR-0063): a table of text mapped to fields, converted and matched on the server, one batch with undo.
      api.post(
        "/import",
        {
          bodyLimit: 32 * 1024 * 1024,
          schema: {
            body: {
              type: "object",
              required: ["type", "columns", "rows"],
              additionalProperties: false,
              properties: {
                type: KEY,
                project: { type: "integer", minimum: 1 },
                columns: { type: "array", minItems: 1, maxItems: 200, items: { anyOf: [KEY, { type: "null" }] } },
                rows: { type: "array", maxItems: MAX_IMPORT_ROWS, items: { type: "array", maxItems: 200, items: { type: "string", maxLength: 100000 } } },
                match: KEY,
                blanks: { type: "string", enum: ["skip", "clear"] },
                dryRun: { type: "boolean" },
                timeZone: TIME_ZONE,
              },
            },
          },
        },
        async (req) => withSchemaRetry(req, (schema, access) => importRecords(deps.pool, schema, access, req.body as ImportInput)),
      );

      // Task templates applied to existing records, as one batch with undo (ADR-0058).
      api.post(
        "/task-templates/apply",
        {
          schema: {
            body: {
              type: "object",
              required: ["type", "ids"],
              additionalProperties: false,
              properties: {
                type: KEY,
                ids: { type: "array", minItems: 1, maxItems: MAX_APPLY_RECORDS, items: { type: "integer", minimum: 1 } },
                template: { type: "integer", minimum: 1 },
              },
            },
          },
        },
        async (req) => {
          const b = req.body as { type: string; ids: number[]; template?: number };
          return withSchemaRetry(req, (schema, access) => applyTemplates(deps.pool, schema, access, b));
        },
      );

      // The workload grid (ADR-0064): people × weeks from task bids, dates and bookings, under the reader's permissions.
      api.post(
        "/workload",
        {
          schema: {
            body: {
              type: "object",
              required: ["from", "weeks"],
              additionalProperties: false,
              properties: {
                from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
                weeks: { type: "integer", minimum: 1, maximum: MAX_WEEKS },
                project: { type: "integer", minimum: 1 },
                people: { type: "array", maxItems: MAX_PEOPLE, items: { type: "integer", minimum: 1 } },
                group: { type: "integer", minimum: 1 },
                timeZone: TIME_ZONE,
              },
            },
          },
        },
        async (req) =>
          withSchemaRetry(req, async (schema, access) => {
            const all = await loadSettings(deps.pool);
            return readWorkload(deps.pool, schema, access, { model: all["workload.model"], tasks: all["tasks.model"], holidays: holidaysOf(all) }, req.body as Parameters<typeof readWorkload>[4]);
          }),
      );

      // One cell of the workload grid with the tasks behind it and the person's bookings that week, read when the cell
      // is opened (ADR-0064 amendment of 2026-12-22: the grid carries sums only). 404 when the reader cannot see the person.
      api.post(
        "/workload/cell",
        {
          schema: {
            body: {
              type: "object",
              required: ["week", "person"],
              additionalProperties: false,
              properties: {
                week: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
                person: { type: "integer", minimum: 1 },
                project: { type: "integer", minimum: 1 },
                timeZone: TIME_ZONE,
              },
            },
          },
        },
        async (req, reply) =>
          withSchemaRetry(req, async (schema, access) => {
            const all = await loadSettings(deps.pool);
            const b = req.body as Parameters<typeof readWorkloadCell>[4];
            const cell = await readWorkloadCell(deps.pool, schema, access, { model: all["workload.model"], tasks: all["tasks.model"], holidays: holidaysOf(all) }, b);
            if (!cell) return reply.code(404).send({ error: { code: "not_found", message: `person ${b.person} does not exist` } });
            return cell;
          }),
      );

      // Moving a task on the Gantt, with the tasks that wait for it on request, as one batch with undo (ADR-0059). Several
      // tasks move together with `moves` (ADR-0071: a multi-selection), still one batch and one undo.
      const dateValue = { anyOf: [{ type: "string", maxLength: 40 }, { type: "null" }] };
      const moveProps = {
        id: { type: "integer", minimum: 1 },
        version: { type: "integer", minimum: 1 },
        start: dateValue,
        end: dateValue,
        // Split tasks (ADR-0071): checked by the field's type on write.
        pauses: { anyOf: [{ type: "array", maxItems: 100, items: { type: "object" } }, { type: "null" }] },
      };
      api.post(
        "/tasks/schedule",
        {
          schema: {
            body: {
              type: "object",
              additionalProperties: false,
              properties: {
                ...moveProps,
                moves: { type: "array", minItems: 1, maxItems: MAX_MOVES, items: { type: "object", required: ["id", "version"], additionalProperties: false, properties: moveProps } },
                // ADR-0075: "push" moves waiting tasks only as far as their links need.
                shift: { enum: ["none", "dependents", "push"] },
                // ADR-0071: dependents shift by working days of the studio calendar.
                days: { enum: ["calendar", "working"] },
              },
            },
          },
        },
        async (req) => {
          const body = req.body as Record<string, unknown>;
          const one = body.id !== undefined || body.version !== undefined;
          if (one === (body.moves !== undefined) || (one && (body.id === undefined || body.version === undefined))) throw new QueryError("expected id and version, or moves");
          if (!one && ["start", "end", "pauses"].some((k) => k in body)) throw new QueryError("with moves, start, end and pauses go in each move");
          return withSchemaRetry(req, (schema, access) => scheduleTask(deps.pool, schema, access, body as unknown as ScheduleInput));
        },
      );

      // The critical path of a project's plan (ADR-0075 amendment "critical path"), computed on request with the reader's
      // permissions: the tasks with no slack before the plan's finish, and the links between them that leave none.
      api.get(
        "/tasks/critical-path",
        { schema: { querystring: { type: "object", additionalProperties: false, properties: { project: { type: "integer", minimum: 1 } } } } },
        async (req) => withSchemaRetry(req, (schema, access) => readCriticalPath(deps.pool, schema, access, req.query as { project?: number })),
      );

      // Automation rules (ADR-0087), administrators only.
      registerAutomationRoutes(api, {
        pool: deps.pool,
        requireAdmin,
        schema: () => schemas.get(),
        withMeta: async (fn, reload) => {
          let out;
          try {
            out = await fn(await schemas.get());
          } catch (e) {
            if (!(e instanceof StaleSchemaError)) throw e;
            out = await fn(await schemas.reload());
          }
          if (reload) await schemas.reload();
          return out;
        },
      });

      // Gantt baselines (ADR-0082): saved copies of a project's plan, read through the reader's rows and fields.
      registerBaselineRoutes(api, {
        pool: deps.pool,
        withSchemaRetry,
        projectVisible: async (access, project) =>
          access.schema.types.has(PROJECT_TYPE) &&
          (await queryRecords(deps.pool, access.schema, { type: PROJECT_TYPE, filter: { field: "id", op: "is", value: project }, limit: 1 }, access)).records.length > 0,
        accessInProject: async (access, project) => deps.perms.accessInProject(access.user, await schemas.get(), project),
      });

      // Money (ADR-0088): rates and costing, for finance holders.
      registerMoneyRoutes(api, { pool: deps.pool, withSchemaRetry });

      // Outgoing webhooks (ADR-0091), administrators only.
      registerWebhookRoutes(api, {
        webhooks: new WebhookService({ pool: deps.pool, auth: deps.auth, perms: deps.perms, sessionSecret: deps.sessionSecret ?? "", allow: deps.webhookAllow ?? NO_ALLOW_LIST }),
        deliveries: new WebhookDeliveries({
          pool: deps.pool,
          sessionSecret: deps.sessionSecret ?? "",
          allow: deps.webhookAllow ?? NO_ALLOW_LIST,
          ...(deps.webhookWake ? { wake: deps.webhookWake } : {}),
          ...(deps.webhookNet ? { net: deps.webhookNet } : {}),
        }),
        requireAdmin,
        actor: (req) => {
          const u = signedIn(req).user;
          return { id: u.id, login: u.login, name: u.name };
        },
        schema: () => schemas.get(),
      });

      const queryBody = {
        type: "object",
        required: ["type"],
        additionalProperties: false,
        properties: {
          type: KEY,
          filter: filterSchema,
          sort: sortSchema,
          limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
          cursor: { type: ["string", "null"] },
          includeDeleted: { type: "boolean" },
          timeZone: TIME_ZONE,
          columns: COLUMNS,
        },
      } as const;
      api.post("/query", { schema: { body: queryBody } }, async (req) => {
        const access = await accessOf(req);
        const body = req.body as QueryInput & { columns?: ColumnSpec[] };
        const schema = await schemas.get();
        const result = await queryRecords(deps.pool, schema, body, access);
        if (!body.columns?.length) return result;
        // Columns from linked records (ADR-0020), computed for this page with the reader's permissions.
        const values = await computeColumns(deps.pool, schema, access, body.type, result.records, body.columns, body.timeZone, deps.files);
        return { ...result, records: result.records.map((r) => ({ ...r, columns: values.get(r.id) ?? {} })) };
      });

      // A saved view's rows for a dashboard's grid widget (ADR-0074): the view as the reader may see and use it, its
      // columns, and one page of its rows through the same query as /query, as the reader.
      api.post(
        "/view",
        {
          schema: {
            body: {
              type: "object",
              required: ["view"],
              additionalProperties: false,
              properties: {
                view: { type: "integer", minimum: 1 },
                limit: { type: "integer", minimum: 1, maximum: MAX_VIEW_ROWS },
                cursor: { type: ["string", "null"] },
                project: { type: "integer", minimum: 1 },
                timeZone: TIME_ZONE,
                // A narrowing and-ed with the view's own filter: a linked widget's selection or record (ADR-0103).
                filter: { type: "object" },
              },
            },
          },
        },
        async (req) => {
          const access = await accessOf(req);
          const b = req.body as { view: number; limit?: number; cursor?: string | null; project?: number; timeZone?: string; filter?: unknown };
          const schema = await schemas.get();
          const read = await viewRead(deps.pool, access, b.view, b.project ?? null);
          // Checked by the query as the reader against the view's type, like any filter they send (rule 3).
          if (b.filter !== undefined) read.filter = read.filter ? { and: [read.filter, b.filter] } : b.filter;
          const result = await queryRecords(
            deps.pool,
            schema,
            { type: read.view.entityType, filter: read.filter ?? undefined, sort: read.sort, limit: b.limit ?? 25, cursor: b.cursor ?? null, ...(b.timeZone ? { timeZone: b.timeZone } : {}) },
            access,
          );
          const paths = read.columns.filter((c) => c.path !== undefined).map((c) => ({ key: c.key, path: c.path! }));
          const values = paths.length ? await computeColumns(deps.pool, schema, access, read.view.entityType, result.records, paths, b.timeZone, deps.files) : null;
          return {
            view: read.view,
            columns: read.columns,
            // The filter the rows match, so a client can keep the shown rows current by key (realtime, rule 5).
            filter: read.filter,
            records: values ? result.records.map((r) => ({ ...r, columns: values.get(r.id) ?? {} })) : result.records,
            nextCursor: result.nextCursor,
          };
        },
      );

      // Fresh column values for some rows, for example the visible ones after a "columns_stale" notice.
      api.post(
        "/columns",
        {
          schema: {
            body: {
              type: "object",
              required: ["type", "ids", "columns"],
              additionalProperties: false,
              properties: { type: KEY, ids: { type: "array", minItems: 1, maxItems: MAX_COLUMN_IDS, items: { type: "integer", minimum: 1 } }, columns: COLUMNS, timeZone: TIME_ZONE },
            },
          },
        },
        async (req) => {
          const b = req.body as { type: string; ids: number[]; columns: ColumnSpec[]; timeZone?: string };
          const values = await computeColumns(deps.pool, await schemas.get(), await accessOf(req), b.type, b.ids, b.columns, b.timeZone, deps.files);
          return { values: Object.fromEntries(values) };
        },
      );

      api.post(
        "/count",
        { schema: { body: { type: "object", required: ["type"], additionalProperties: false, properties: { type: KEY, filter: filterSchema, timeZone: TIME_ZONE } } } },
        async (req) => {
          const access = await accessOf(req);
          return { count: await countRecords(deps.pool, await schemas.get(), req.body as never, access) };
        },
      );

      // Counts per value (ADR-0048): one field, or the filter panel's sections in one round.
      const BUCKET = { anyOf: [{ type: "string", enum: ["day", "week", "month", "year"] }, { type: "object", required: ["width"], additionalProperties: false, properties: { width: { type: "number" } } }] } as const;
      api.post(
        "/group-counts",
        {
          schema: {
            body: {
              type: "object",
              required: ["type"],
              additionalProperties: false,
              properties: {
                type: KEY,
                field: { type: "string", minLength: 1, maxLength: 400 },
                bucket: BUCKET,
                filter: filterSchema,
                timeZone: TIME_ZONE,
                sections: {
                  type: "array",
                  minItems: 1,
                  maxItems: MAX_SECTIONS,
                  items: {
                    type: "object",
                    required: ["field"],
                    additionalProperties: false,
                    properties: {
                      key: { type: "string", minLength: 1, maxLength: 400 },
                      field: { type: "string", minLength: 1, maxLength: 400 },
                      bucket: BUCKET,
                      selection: filterSchema,
                      within: filterSchema,
                      group: { type: "string", minLength: 1, maxLength: 400 },
                      order: { type: "string", enum: ["value", "count"] },
                      limit: { type: "integer", minimum: 1, maximum: MAX_FACET_LIMIT },
                    },
                  },
                },
              },
            },
          },
        },
        async (req) => {
          const access = await accessOf(req);
          const b = req.body as { type: string; field?: string; bucket?: FacetSection["bucket"]; filter?: unknown; timeZone?: string; sections?: FacetSection[] };
          if ((b.field === undefined) === (b.sections === undefined)) throw new QueryError('give either "field" or "sections"');
          const schema = await schemas.get();
          if (b.sections) {
            if (b.bucket !== undefined) throw new QueryError('"bucket" goes on each section');
            return { sections: await facetCounts(deps.pool, schema, { type: b.type, ...(b.filter !== undefined ? { filter: b.filter } : {}), ...(b.timeZone ? { timeZone: b.timeZone } : {}), sections: b.sections }, access, MAX_FACET_LIMIT, counts) };
          }
          return await groupCountsWithLimit(deps.pool, schema, { type: b.type, field: b.field!, ...(b.bucket !== undefined ? { bucket: b.bucket } : {}), ...(b.filter !== undefined ? { filter: b.filter } : {}), ...(b.timeZone ? { timeZone: b.timeZone } : {}) }, access);
        },
      );

      // Summaries over every record a filter matches, totals and per group (ADR-0048, F3).
      api.post(
        "/aggregate",
        {
          schema: {
            body: {
              type: "object",
              required: ["type", "aggregates"],
              additionalProperties: false,
              properties: {
                type: KEY,
                filter: filterSchema,
                timeZone: TIME_ZONE,
                groupBy: {
                  type: "array",
                  maxItems: MAX_LEVELS,
                  items: {
                    anyOf: [
                      { type: "string", minLength: 1, maxLength: 400 },
                      { type: "object", required: ["field"], additionalProperties: false, properties: { field: { type: "string", minLength: 1, maxLength: 400 }, bucket: BUCKET } },
                    ],
                  },
                },
                aggregates: {
                  type: "array",
                  maxItems: MAX_AGGREGATES,
                  items: {
                    type: "object",
                    required: ["op"],
                    additionalProperties: false,
                    properties: {
                      key: { type: "string", minLength: 1, maxLength: 400 },
                      op: { type: "string", enum: [...AGGREGATE_OPS] },
                      field: { type: "string", minLength: 1, maxLength: 400 },
                      values: { type: "array", minItems: 1, maxItems: 100 },
                    },
                  },
                },
                limit: { type: "integer", minimum: 1, maximum: MAX_GROUP_LIMIT },
                order: { type: "string", enum: ["value", "count"] },
              },
            },
          },
        },
        async (req) => {
          const access = await accessOf(req);
          const b = req.body as { type: string; filter?: unknown; timeZone?: string; groupBy?: Array<string | { field: string; bucket?: FacetSection["bucket"] }> } & Omit<AggregateQuery, "groupBy" | "facets" | "filter">;
          const query: AggregateQuery = {
            ...(b.filter !== undefined ? { filter: b.filter } : {}),
            ...(b.groupBy ? { groupBy: b.groupBy.map((g) => (typeof g === "string" ? { field: g } : { field: g.field, ...(g.bucket !== undefined ? { bucket: g.bucket } : {}) })) } : {}),
            aggregates: b.aggregates ?? [],
            ...(b.limit !== undefined ? { limit: b.limit } : {}),
            ...(b.order ? { order: b.order } : {}),
          };
          const [r] = await runAggregates(deps.pool, await schemas.get(), { type: b.type, ...(b.timeZone ? { timeZone: b.timeZone } : {}), queries: [query] }, access);
          return { count: r!.count, values: r!.values, ...(query.groupBy?.length ? { groups: r!.groups } : {}), truncated: r!.truncated };
        },
      );

      api.get(
        "/records/:type/:id/history",
        {
          schema: {
            params: { type: "object", properties: { type: KEY, id: { type: "integer", minimum: 1 } } },
            querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200 }, beforeSeq: { type: "integer", minimum: 1 } } },
          },
        },
        async (req, reply) => {
          const { type, id } = req.params as { type: string; id: number };
          const q = req.query as { limit?: number; beforeSeq?: number };
          const access = await accessOf(req);
          const entries = await recordHistory(deps.pool, await schemas.get(), { type, id, ...q }, access);
          if (!entries) return reply.code(404).send({ error: { code: "not_found", message: `${type} ${id} does not exist` } });
          return { entries };
        },
      );

      // The records behind a query field's value (ADR-0104): the filter the reader's value is computed from.
      api.get(
        "/records/:type/:id/query-fields/:field",
        {
          schema: {
            params: { type: "object", properties: { type: KEY, id: { type: "integer", minimum: 1 }, field: KEY } },
            querystring: { type: "object", properties: { timeZone: { type: "string", maxLength: 64 } } },
          },
        },
        async (req, reply) => {
          const { type, id, field } = req.params as { type: string; id: number; field: string };
          const { timeZone } = req.query as { timeZone?: string };
          const drill = await queryDrill(deps.pool, await schemas.get(), await accessOf(req), { type, id, field, timeZone });
          if (!drill) return reply.code(404).send({ error: { code: "not_found", message: `no query field ${type}.${field} on ${type} ${id}` } });
          return drill;
        },
      );

      api.get(
        "/records/:type/:id",
        // timeZone: the reader's, for formula fields with today() (ADR-0093), as /api/query takes it.
        { schema: { params: { type: "object", properties: { type: KEY, id: { type: "integer", minimum: 1 } } }, querystring: { type: "object", properties: { timeZone: { type: "string", maxLength: 64 } } } } },
        async (req, reply) => {
          const { type, id } = req.params as { type: string; id: number };
          const { timeZone } = req.query as { timeZone?: string };
          const access = await accessOf(req);
          const res = await queryRecords(deps.pool, await schemas.get(), { type, filter: { field: "id", op: "is", value: id }, limit: 1, includeDeleted: true, ...(timeZone ? { timeZone } : {}) }, access);
          const record = res.records[0];
          if (!record) {
            // Deleted for good (ADR-0081): when and, for a reader who may see it, its name, so a link says so.
            const purged = access.rows(type, "view") === "deny" ? null : await purgedRecord(deps.pool, await schemas.get(), access, type, id);
            return reply.code(404).send({ error: { code: "not_found", message: purged ? `${type} ${id} was deleted permanently` : `${type} ${id} does not exist`, ...(purged ? { details: { purged } } : {}) } });
          }
          return record;
        },
      );
    },
    { prefix: "/api" },
  );
}

async function describeJob(jobs: FieldJobs, id: number) {
  return jobView(await jobs.get(id));
}

function jobView(j: Awaited<ReturnType<FieldJobs["get"]>>) {
  const total = Math.max(j.max_id, 1);
  return {
    id: j.id,
    entityType: j.entity_type,
    field: j.field_key,
    action: j.action,
    state: j.state,
    // Copying is the long phase; the rest is short.
    progress: j.state === "done" ? 1 : j.state === "copying" ? Math.min(0.9, (0.9 * j.last_id) / total) : 0.95,
    error: j.error,
  };
}

/**
 * The schema as clients need it: types with their settings, fields with labels, choices, and settings, status lists
 * with labels and colors. With a project, project-scoped types say whether they are enabled there and whether that
 * is a switch set for the project or the type's default (ADR-0019). Fields of project-scoped types carry
 * `projectDefault` and `alwaysOn`, and with a project `enabled` and `enabledOverride` likewise (ADR-0031): switched-off
 * fields are marked, not left out, so saved columns and filters that name them keep working.
 */
/**
 * The schema as a client gets it. With the reader's access, each field also says whether the reader may change it on
 * existing records (`editable`), so clients do not offer editors the server would refuse (rule 3).
 */
/**
 * A field's settings as a reader gets them: a formula's source only when they may read every field it reads, so the
 * text names no field they may not see (ADR-0093).
 */
function formulaSettingsFor(s: LoadedSchema, access: Access | undefined, type: string, f: FieldMeta): Record<string, unknown> {
  if (f.storage.kind !== "formula" || !access || access.admin || formulaReadable(s, access, type, f.def.key)) return f.settings;
  const { formula: _hidden, ...rest } = f.settings;
  return rest;
}

export function describeSchema(s: LoadedSchema, project?: number, access?: Access) {
  const editable = (type: string, field: { builtin: boolean; def: { key: string; computed?: boolean } }) =>
    !field.builtin && !field.def.computed && access !== undefined && access.rows(type, "edit") !== "deny" && access.canEditField(type, field.def.key);
  // A create grant under a condition the new record cannot meet does not count: a project role's grant on projects
  // is "this project" (ADR-0044), which no new project is. Other conditions (a rule's `where`) are checked on the
  // write, which says why it was refused.
  const creatable = (type: string) => {
    if (access === undefined) return false;
    const rows = access.rows(type, "create");
    return rows !== "deny" && (type !== PROJECT_TYPE || rows === null);
  };
  /** Whether the reader may give the field a value when creating a record (a create grant and the field allowed). */
  const settable = (type: string, field: { builtin: boolean; def: { key: string; computed?: boolean } }) =>
    !field.builtin && !field.def.computed && creatable(type) && access !== undefined && access.canEditField(type, field.def.key);
  return {
    version: s.version,
    ...(project !== undefined ? { project } : {}),
    entityTypes: [...s.types.values()].map((t) => ({
      key: t.key,
      label: t.label,
      labelPlural: t.labelPlural,
      // Translations as stored (ADR-0119), for editors; `label` is already in the reader's language.
      ...(t.primaryLabel !== undefined ? { primaryLabel: t.primaryLabel } : {}),
      ...(hasNames(t.names) ? { names: t.names } : {}),
      ...(hasNames(t.pluralNames) ? { pluralNames: t.pluralNames } : {}),
      projectScoped: t.projectScoped,
      description: t.description,
      core: t.core,
      projectDefault: t.projectDefault,
      searchable: t.searchable,
      displayField: t.displayField,
      thumbnail: t.thumbnail,
      thumbnailSources: thumbnailSources(t),
      // Whether the reader may create records of the type, so clients offer "New" only where it can work (ADR-0069).
      ...(access ? { creatable: creatable(t.key) } : {}),
      // Whether the reader may move records of the type to the Trash and restore them (a delete grant), so clients
      // offer "Move to Trash" only where it can work (ADR-0077); the row condition is checked on the write.
      ...(access ? { deletable: access.rows(t.key, "delete") !== "deny" } : {}),
      ...(project !== undefined && t.projectScoped ? { enabled: s.enabledIn(project, t.key), enabledOverride: t.core ? null : s.switchIn(project, t.key) } : {}),
      fields: [...t.fields.values()].map((f) => ({
        key: f.def.key,
        label: f.label,
        ...(f.primaryLabel !== undefined ? { primaryLabel: f.primaryLabel } : {}),
        ...(hasNames(f.names) ? { names: f.names } : {}),
        type: f.def.type,
        required: f.required,
        filterable: f.filterable,
        unique: f.unique,
        builtin: f.builtin,
        ...(f.def.computed ? { computed: true } : {}),
        description: f.description,
        ...(f.def.targets ? { targets: f.def.targets } : {}),
        ...(f.def.values ? { values: f.def.values } : {}),
        ...(f.def.formula ? { formula: f.def.formula } : {}),
        // Uses today(), directly or through a nested formula (ADR-0093): the client reads it again when its date changes.
        ...(f.storage.kind === "formula" && f.storage.volatile ? { volatile: true } : {}),
        ...(Object.keys(f.settings).length ? { settings: formulaSettingsFor(s, access, t.key, f) } : {}),
        ...(t.projectScoped ? { projectDefault: f.projectDefault, alwaysOn: f.alwaysOn } : {}),
        ...(access ? { editable: editable(t.key, f), settable: settable(t.key, f) } : {}),
        ...(project !== undefined && t.projectScoped
          ? { enabled: s.fieldEnabledIn(project, t.key, f.def.key), enabledOverride: f.alwaysOn ? null : s.fieldSwitchIn(project, t.key, f.def.key) }
          : {}),
      })),
    })),
    statusLists: Object.fromEntries([...s.statusLists].map(([key, l]) => [key, l])),
  };
}

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof UnauthorizedError) return reply.code(401).send({ error: { code: "unauthorized", message: err.message } });
  if (err instanceof PermissionError) return reply.code(403).send({ error: { code: "forbidden", message: err.message } });
  if (err instanceof AuthError) return reply.code(400).send({ error: { code: "invalid", message: err.message } });
  if (err instanceof FileError) {
    const code = { 400: "invalid", 403: "forbidden", 404: "not_found", 409: "conflict", 413: "too_large", 415: "invalid", 429: "limit_exceeded", 503: "unavailable" }[err.status] ?? "invalid";
    return reply.code(err.status).send({ error: { code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  }
  if (err instanceof ReviewError) {
    const code = { 400: "invalid", 403: "forbidden", 404: "not_found", 409: "conflict", 503: "unavailable" }[err.status] ?? "invalid";
    return reply.code(err.status).send({ error: { code, message: err.message } });
  }
  if (err instanceof MemberError || err instanceof NotificationError || err instanceof MarkError) {
    const code = { 400: "invalid", 404: "not_found" }[err.status] ?? "invalid";
    return reply.code(err.status).send({ error: { code, message: err.message } });
  }
  if (err instanceof BrandingError) return reply.code(err.status).send({ error: { code: { 400: "invalid", 413: "too_large", 503: "unavailable" }[err.status] ?? "invalid", message: err.message } });
  if (err instanceof ClientError) return reply.code(err.status).send({ error: { code: { 400: "invalid", 404: "not_found", 409: "conflict" }[err.status], message: err.message } });
  if (err instanceof RateError) return reply.code(err.status).send({ error: { code: err.status === 403 ? "forbidden" : err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : "invalid", message: err.message } });
  if (err instanceof ExportBusyError) return reply.code(429).send({ error: { code: "busy", message: err.message } });
  if (err instanceof ViewError) {
    const code = { 400: "invalid", 403: "forbidden", 404: "not_found", 409: "conflict" }[err.status] ?? "invalid";
    return reply.code(err.status).send({ error: { code, message: err.message } });
  }
  if (err instanceof WebhookError) {
    const code = { 400: "invalid", 404: "not_found", 409: "conflict", 503: "unavailable" }[err.status] ?? "invalid";
    return reply.code(err.status).send({ error: { code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  }
  if (err instanceof AutomationError) {
    const code = { 400: "invalid", 404: "not_found", 409: "conflict" }[err.status] ?? "invalid";
    return reply.code(err.status).send({ error: { code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  }
  if (err instanceof BulkError) {
    const code = { 400: "invalid", 404: "not_found", 409: "conflict" }[err.status] ?? "invalid";
    return reply.code(err.status).send({ error: { code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  }
  if (err instanceof PipelineError) {
    const code = { 400: "invalid", 403: "forbidden", 404: "not_found", 409: "conflict" }[err.status] ?? "invalid";
    return reply.code(err.status).send({ error: { code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  }
  if (err instanceof DeckReleaseError) return reply.code(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  if (err instanceof DeckError) return reply.code(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  if (err instanceof PathError) return reply.code(400).send({ error: { code: "invalid", message: err.message, ...(err.missing.length ? { details: { missing: err.missing } } : {}) } });
  if (err instanceof ConflictError) return reply.code(409).send({ error: { code: "conflict", message: err.message, index: err.index, current: err.current } });
  if (err instanceof WriteError) return reply.code(400).send({ error: { code: "invalid", message: err.message, index: err.index, field: err.field ?? null } });
  if (err instanceof FormulaCheckError) return reply.code(400).send({ error: { code: "invalid", message: err.message, formulaErrors: err.errors } });
  if (err instanceof QueryError || err instanceof MetaError || err instanceof SettingsError || err instanceof JournalError) return reply.code(400).send({ error: { code: "invalid", message: err.message } });
  const e = err as { validation?: unknown; statusCode?: number; message?: string; code?: unknown };
  // A client account given a role, a studio group or a project membership (ADR-0098): refused by the database.
  if (e.code === "CL001") return reply.code(400).send({ error: { code: "invalid", message: e.message } });
  if (e.validation) return reply.code(400).send({ error: { code: "invalid", message: e.message } });
  if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: { code: e.statusCode === 413 ? "too_large" : "bad_request", message: e.message } });
  reply.log.error(err);
  return reply.code(500).send({ error: { code: "internal", message: "internal error" } });
}
