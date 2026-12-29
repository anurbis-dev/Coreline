// `coreline` command-line interface (ADR-0012). A client of the HTTP API only: JSON out, stable exit codes.

import { parseArgs } from "node:util";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { parseTree, treeNodeCondition, addDays, addWorkdaysTo, dayNumber, LINK_KINDS, linkHolds, PLAIN_TERM, termsById, type Span, withTerm, type LinkKind, availablePlugins, holidaySet, edlRows, enabledPlugins, joinAll, joinPause, parseCsv, parseEdl, PathError, pauseAt, shiftWorkdays, splitAt, type DayRange, type SoftwareDef, type SplitDates, widgetReadBody, linkedReadBody, webPageState, fillEmbedUrl, embedTokens, isFieldToken, hostAllowed, type RecordRef, typesLookup, type LinkWidget, type FieldInfo, parseDuration as parseDurationText, openTab, tabsOf, addTab, renameTab, removeTab, moveTab, moveWidgetToTab, TabEditError, type TabbedDefinition, UI_LANGUAGES } from "@coreline/shared";
import { envVar, makeFolders, nextWorkFile, publishFile, TargetExistsError, type ApiCall } from "@coreline/shared/node";

export const EXIT = { ok: 0, usage: 1, auth: 2, notFound: 3, conflict: 4, invalid: 5, server: 6 } as const;

export interface Io {
  out(text: string): void;
  /** Raw output without a line break (a CSV export to stdout); falls back to out() of the whole text. */
  write?(chunk: string): void;
  err(text: string): void;
  readStdin(): Promise<string>;
  env: Record<string, string | undefined>;
  configPath: string;
  /** Resolves when the user interrupts a stream (Ctrl+C); tests resolve it themselves. */
  interrupted?: Promise<void>;
  /** Opens a URL in the system browser (provider sign-in, ADR-0117); without it the URL is only printed. */
  openUrl?(url: string): void | Promise<void>;
  /** The computer's name, shown to the person approving a provider sign-in (ADR-0117). */
  hostName?: string;
}

interface Config {
  server?: string;
  token?: string;
}

class CliError extends Error {
  readonly code: number;
  readonly details: unknown;
  constructor(code: number, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const USAGE = `coreline <command> [options]   (all output is JSON; add --pretty for indentation)

Session      login --server URL --login NAME [--password-stdin] [--code CODE|--recovery-code CODE] | login --server URL --local | logout | whoami
             login --server URL --sso [--provider KEY] [--device] [--no-browser]   (sign in through the studio's identity provider
                  in the browser, ADR-0117; --device prints a code to enter on any device, for SSH and headless machines)
                  (a second stdin line is the authenticator code; ADR-0114)
             login --server URL --token-stdin   (stores an API key instead: for accounts that sign in through their provider)
My account   me [account] | me sessions | me revoke-sessions [--session ID]   (ADR-0054)
             me password [--keep-sessions]   (stdin: the current password, then the new one, one per line; just the new one if there is none)
             me language [en|ru|auto]   (ADR-0115: the web client's language for you; auto follows the browser; no argument prints it)
API keys     keys list | keys create NAME [--expires ISO] | keys revoke ID
Schema       schema show [--language en|ru|primary] | schema export [--out FILE] | schema import FILE [--dry-run]
             schema add-status-list KEY --label L --statuses wtg:Waiting,ip:In progress
             schema add-type KEY --label L [--plural P] [--global] [--no-thumbnail]
             --name LANG=TEXT (repeatable; add-type|update-type|add-field|update-field|add-status-list|update-status-list) and
                  --plural-name LANG=TEXT (types): names per language (ADR-0119); an empty TEXT removes one on update
             schema names TYPE[.FIELD[.CHOICE]] | status-list:LIST[.STATUS] [LANG=TEXT...] [--plural]   (without pairs: shows them)
             schema add-field TYPE KEY --label L --type T [--required] [--filterable] [--settings JSON] [--default VALUE] [--project-default true|false]
             schema add-field TYPE KEY --label L --query '{"type":"task","via":"entity","op":"count"}'   (query field, ADR-0070: computed, type derived)
             schema add-field TYPE KEY --label L --formula 'bid - logged' [--type T] [--decimals N]   (formula field, ADR-0093; type: the first its result allows)
             schema filterable TYPE FIELD on|off [--wait] | schema jobs TYPE   (newest storage move job per field)
             schema update-type TYPE [--label L] [--plural P] [--description D] [--core|--project-default|--searchable true|false] [--display FIELD|none] [--thumbnail JSON|@file|default]
             schema update-field TYPE FIELD [--label L] [--description D] [--required|--unique|--project-default true|false] [--settings JSON] [--query JSON]
                  [--formula EXPR] [--type T] [--decimals N|null]   (formula fields, ADR-0093)
                  [--default VALUE|null]   (ADR-0030: wtg, 0, true, {"today":true}, {"now":true}, {"me":true}; null removes it)
                  System columns (id, created_at, updated_at, project) take --label and --name only (ADR-0122)
             schema retire-type|restore-type TYPE | retire-field|restore-field TYPE FIELD | retired
             schema order-fields TYPE f1,f2,... | update-status-list KEY [--label L] [--statuses JSON]
             schema project-types PROJECT_ID [--set type=true|false|default...] | schema show [--project ID]
             schema project-fields PROJECT_ID [--set type.field=on|off|default...]   (ADR-0031; without --set: the project's fields)
             schema versions   (ADR-0060: the metadata version and each type's schema version; clients drop what moved)
Formulas     formula check TYPE 'EXPR' [--field KEY] [--id ID...] [--tz ZONE]   (ADR-0093: result type, errors with a pointer, values for up to 5 records)
Records      query TYPE [--filter JSON] [--sort f,-g] [--limit N] [--all] [--deleted] [--columns JSON] [--tz ZONE]
             get TYPE ID | history TYPE ID [--limit N] | count TYPE [--filter JSON] [--tz ZONE] | group TYPE FIELD [--bucket B] [--filter JSON] [--tz ZONE]
             group TYPE --section JSON... [--filter JSON] [--tz ZONE]
             tree TYPE LINK>PARENT[>PARENT...] [--depth N] [--filter JSON] [--tz ZONE]   (ADR-0094: a Filters panel tree with counts, e.g. "entity:shot>sequence>episode")
             query-field records TYPE ID FIELD [--limit N] [--tz ZONE]   (ADR-0104: the filter behind a query field's value for one record,
                  its count and first records, as you may see them; latest gives the record itself)
             aggregate TYPE --agg FIELD:OP[:V1,V2]|count... [--group PATH[:BUCKET]...] [--filter JSON] [--tz ZONE] [--limit N] [--order value|count]
             create TYPE --set k=v... [--tz ZONE] | update TYPE ID --version N --set k=v... | delete TYPE ID --version N
             restore TYPE ID --version N | batch FILE|-
Tasks        tasks templates [TYPE] | tasks apply-template TYPE --ids 1,2,3 [--template ID]   (ADR-0058; undo with the printed tx)
             tasks schedule ID [--start D] [--end D] [--pauses JSON|none] [--shift] [--working-days] [--version V]   (ADR-0059; --shift moves the tasks that wait for it, by working days with --working-days)
             tasks split ID --at DATE [--days N] [--shift] | tasks join ID (--at DATE | --all) [--shift]   (ADR-0071; split tasks)
             tasks move ID[,ID...] --days N [--working-days] [--shift]   (ADR-0071; moves several tasks by N days, or N working days, as one change with one undo)
             tasks log TASK DURATION [--date D] [--note TEXT] | tasks time TASK...   (ADR-0059; DURATION like 1h30m, 90m, 5400)
             tasks schedule|move ... --push   (ADR-0075; waiting tasks move later only as far as their links' kind and lag need)
Dependencies deps list ID | deps add ID --on ID [--type fs|ss|ff|sf] [--lag N] | deps set ID --on ID [--type T] [--lag N]
             deps remove ID --on ID | deps setup   (ADR-0075; lag in working days, a lead as --lag=-2; setup adds the terms field)
Milestones   milestones list [--project ID] | milestones set ID [--off] | milestones setup   (ADR-0075; a checked task is a
                  milestone on its end's day; list names the tasks that miss each; setup adds the checkbox)
Gantt        gantt critical-path [--project ID]   (ADR-0075; the tasks with no slack before the plan's finish, and the links that
                  leave none; slack in working days, below 0 when a link does not hold)
Baselines    baseline create --name NAME [--project ID] | baseline list [--project ID] | baseline show ID [--tasks] [--limit N]
             baseline delete ID   (ADR-0082; a saved copy of the plan's start and end dates; needs edit rights on both dates)
Rates        rates list [--subject TYPE:ID] [--current] [--on DATE] | rates set TYPE:ID AMOUNT [--from DATE] [--unit hour|day]
                  [--bill AMOUNT] [--note TEXT] | rates delete ID | rates status | rates recompute [--project ID]
                  (ADR-0088; finance holders; a rate holds from its date until the subject's next; costs follow)
Budget       budget PROJECT [--type TYPE]   (ADR-0088; finance holders; budget, spent, remaining, burn, cost per week, the
                  logged time without a rate, and the budgeted records of TYPE, most over budget first)
Calendar     calendar holidays list | calendar holidays add DATE NAME... [--yearly] | calendar holidays remove DATE
                  (studio holidays: days off for working days and workload; adding a date again renames it; ADR-0071)
Workload     workload [--from DATE] [--weeks N] [--project ID] [--people 1,2] [--group ID] [--tz ZONE]   (ADR-0064; people × weeks, sums per cell)
             workload --cell PERSON [--from DATE] [--project ID] [--tz ZONE]   (one person's week with its tasks and bookings)
Board        board TYPE --by FIELD [--project ID] [--filter JSON] [--lanes FIELD] [--load [--week DATE] [--tz ZONE]]   (ADR-0073; columns, counts, lanes, people's open tasks, bid and this week)
Bulk         bulk TYPE (--ids 1,2,3 | --filter JSON) [--set k=v...] [--add field=N...] [--append field=JSON...]
                  [--remove field=JSON...] [--expect COUNT]      (one transaction; prints its tx for undo)
                  [--dry-run]   (ADR-0085: writes nothing, lists every refused record: id, code, field, message)
                  [--move field=JSON...] [--before field=JSON...]   (ADR-0043: place appended / moved list items)
             undo TX [--partial] [--tz ZONE]
Trash        trash list [--type T] [--project ID] [--limit N] [--all]   (ADR-0076; newest first, records trashed directly)
             trash put TYPE --ids 1,2 [--expect N] | trash restore TYPE --ids 1,2 [--expect N]   (a parent's tasks go and come back with it; prints tx for undo)
             trash purge TYPE --ids 1,2 --yes   (ADR-0081; administrators; deletes records in the Trash for good, with what went along; cannot be undone)
Automation   automation list | show KEY | runs [KEY] [--errors] [--limit N]   (ADR-0087; administrators)
             automation create --file RULE.json | update KEY --file RULE.json | enable KEY | disable KEY | delete KEY
             automation order KEY...   (those rules first, in this order)
             automation test (KEY | --file RULE.json) --id N   (a dry run on one record: what would change, nothing written)
             automation from-rollup TYPE FIELD [--dry-run]   (a status rollup's rules as automation rules; switches its "auto" off)
             automation import FILE [--dry-run] [--disabled]   (ADR-0096; a rule set such as templates/automation-rules.json;
                  rules whose key is taken or that do not fit the schema are skipped with the reason; --disabled imports them off)
             RULE.json: { key, name, type, description?, enabled?, definition: { projects?, triggers, condition?, actions } }
Webhooks     webhooks list | show KEY   (ADR-0091; administrators)
             webhooks create --file HOOK.json | update KEY --file HOOK.json | enable KEY | disable KEY | delete KEY
             webhooks rotate-secret KEY   (a new secret, printed once; the old one keeps signing for 24 hours)
             webhooks test KEY   (sends a ping and prints the answer) | deliveries KEY [--state S] [--before POS] | delivery ID | redeliver ID
             HOOK.json: { key, name, url, run_as: USER_ID, description?, enabled?, definition: { types, ops, fields?, filter?: { TYPE: FILTER }, projects?, include_record? } }
Duplicate    duplicate TYPE --ids 1,2 [--expect N] [--suffix TEXT]   (copies the fields you may see and edit; names get " (copy)"; prints tx for undo)
             [--with TYPE[.LINK]]... [--no-links] [--reset status,dates,people]   (also copies the records linked under them, e.g. --with task; links among copies re-pointed unless --no-links)
             duplicate related TYPE --ids 1,2   (what may be copied with the records, with counts)
Export       export csv TYPE [--filter JSON] [--sort f,-g] [--columns a,b,link.field] [--ids 1,2] | export csv --view ID [--project ID] [--columns ...]
                  [--out FILE] [--separator ,|;|tab] [--no-bom] [--tz ZONE]   (ADR-0084; rows and fields as you may see them, values as shown;
                  without --columns every field you may see; to stdout without --out)
Import       import TYPE FILE|- [--map COLUMN=field,...] [--match FIELD|id] [--blanks skip|clear] [--project ID] [--dry-run] [--tz ZONE]   (ADR-0063, ADR-0083; CSV with a header row;
                  --dry-run lists every refused cell and record, ADR-0085)
             import TYPE FILE.edl --edl --fps N [--start FRAME] [--handles N] --map name=code,cut_in=cut_in,... (EDL columns: order, name, reel,
                  clip, duration, source_in, source_out, record_in, record_out, head_in, cut_in, cut_out, tail_out; undo with the printed tx)
Lists        links TYPE ID FIELD                          (an ordered list field, e.g. a playlist's versions; ADR-0043)
             links TYPE ID FIELD --add REF... [--before REF] | --add-filter JSON [--sort f,-g] [--before REF]
             links TYPE ID FIELD --move REF... [--before REF] | --remove REF...   (REF: ID or TYPE:ID)
Projects     projects mine | projects members PROJECT_ID
             projects add-member PROJECT_ID USER_ID [--roles r1,r2]   (roles replace the user's roles in the project)
             projects remove-member PROJECT_ID USER_ID
             projects copy-settings PROJECT_ID --from PROJECT_ID [--members] [--views] [--overview] [--task-templates]
             projects new --from PROJECT_ID --set name=... [--set k=v...] [--members] [--views] [--overview] [--task-templates]
                  (ADR-0063: created and filled in one transaction; undo with the printed tx)
Notifications notifications [--unread] [--reason mention|direct|following] [--limit N] [--before ID] | notifications unread
             notifications read (ID,ID... | --all) | notifications mute KEY,KEY...|none   ("follow" mutes followed records)
             notifications rules | notifications rule-set KEY --json JSON|@FILE | notifications rule-delete KEY
             notifications rule-recipients KEY RECORD_ID   (who the rule would tell about that record now, ADR-0109)
             notifications import-rules FILE|-         (templates/notification-rules.json: { "rules": { KEY: rule } })
             follow TYPE ID [--remove] | follows
Favourites   favourites | favourite TYPE ID [--remove]   (your starred records, ADR-0090; at most 500)
             recents [--limit N] | recent TYPE ID       (records you opened last, at most 50; \`recent\` records an open)
Storage      storage status | storage check NAME | storage move --to NAME [--from NAME] [--limit N]   (admin; ADR-0024)
             storage gdrive-auth --client-id ID --client-secret SECRET
                                                       (signs in to Google, creates the files folder, prints GDRIVE_ values)
Views        views list TYPE [--project ID] | views show ID | views delete ID
             views rows ID [--project ID] [--limit N] [--cursor C]   (its columns and up to 50 rows, as a dashboard grid widget reads them; ADR-0074)
             views create TYPE --name N [--project ID] [--shared true|false] --definition JSON|@FILE
             views update ID [--name N] [--shared true|false] [--project ID|none] [--definition JSON] [--version N]
             views default list|set|clear|check TYPE [--project ID] [--role KEY] [--view ID] [--user ID]   (ADR-0065)
Layouts      layouts get TYPE [--project ID]           (the record page and create form layouts I get; ADR-0069)
             layouts list TYPE [--project ID] | layouts check TYPE --user ID [--project ID]
             layouts set TYPE --kind page|form --layout JSON|@FILE [--project ID] [--role KEY]
             layouts clear TYPE --kind page|form [--project ID] [--role KEY]
Search       search TEXT [--project ID] [--types a,b] [--limit N]
Activity     activity [--project ID] [--type T --id N [--related]] [--before SEQ] [--limit N]   (--related: with its tasks, versions, notes, ADR-0062)
             activity ... [--actor USER_ID] [--op create|update|delete|restore] [--from D] [--to D] [--field F]   (the journal as you may see it; --field needs --type, ADR-0068)
             activity ... --feed [--show notes,statuses,changes]   (only what the feed rules show, ADR-0079)
Feeds        feeds show [--type T] [--project ID]      (activity feed rules per type, ADR-0079; the default rule and noise fields)
             feeds set TYPE --rule JSON|@FILE [--project ID] | feeds reset TYPE [--project ID]
             related TYPE ID [--depth 1|2] [--types a,b]   (records linking to it, and to those; ADR-0062)
Overview     overview PROJECT                          (ADR-0062: the project's overview widgets with their data, one request)
             overview PROJECT --set FILE|- | --reset   (ADR-0063: the project's own widget list, such as charts; --reset: the studio's)
Dashboards   dashboards list --project ID | --studio [--context TYPE]   (ADR-0074: pages of widgets you may see; --context: pages about a TYPE record, ADR-0103)
             dashboards show ID [--project ID] [--tab KEY] [--data [--sel KEY:VALUE]... [--record TYPE:ID] [--widget KEY [--cursor C]]]
                                                       (--data: every widget's answer of the open tab, one read-many; --project: the project to read in;
                                                        --sel: a source's selection, a row id or a segment's JSON value; --record: the page's record;
                                                        --widget: that widget only; --cursor: a grid's next page, from its last answer's nextCursor)
             dashboards create --name N (--project ID | --all-projects | --studio) [--shared | --role KEY...] FILE|-
             dashboards update ID [--name N] [--shared | --private | --role KEY...] [--version N] [FILE|-]
             dashboards delete ID                      (FILE: { "widgets": [...], "tabs"?: [{ "key", "title", "widgets": [keys] }] }, widgets as in the overview with grid and options)
             dashboards tabs ID | dashboards tab add ID --title T [--key K] | tab rename ID KEY --title T | tab remove ID KEY
             dashboards tab move ID KEY --left|--right | tab widget ID WIDGET --to KEY   (tabs inside a dashboard, ADR-0103)
             dashboards nav [--project ID]             (your pins and landing dashboard there; no project: the top bar)
             dashboards pin ID [--project ID] [--position N] | dashboards unpin ID [--project ID]   (project_dashboards ability)
             dashboards slots [--project ID]           (every pin and default there; no project: the studio's)
             dashboards embed-hosts [list] | embed-hosts add HOST | embed-hosts remove HOST   (hosts web page widgets may
                  embed, ADR-0103 slice 4; HOST: host, host:port or *.domain; administrators change the list)
             dashboards default set ID [--project ID] [--role KEY] | dashboards default clear [--project ID] [--role KEY]
             read-many FILE|-                          ({ "requests": [{ "key", "read": query|count|aggregate|group-counts|columns|activity|members|view|workload, "body" }] })
Journal      journal [--actor LOGIN|ID] [--type T [--id N]] [--project ID] [--op OP] [--from ISO] [--to ISO]
                     [--limit N] [--before CURSOR]   (admin; every event as stored, newest first; T may be _schema,
                     _settings...; CURSOR is the "next" of the previous page)
Review       review get TYPE ID FIELD | review export TYPE ID FIELD [--out FILE] | review import TYPE ID FIELD FILE|-
                                                       (a file field's review, ADR-0037; FILE is a Sight .srev package)
             review mirror TYPE ID FIELD | review note TYPE ID | review mirror-config
                                                       (review notes mirrored into note records, ADR-0042; mirror-config also gives the note frame fields, ADR-0123)
Files        upload FILE [--attach TYPE:ID:FIELD --version N] [--wait] [--color-space S] [--project ID]
                  (resumable, 8 MB chunks; the file's colour space and project for its previews, ADR-0106)
             files show ID | files limits | files members ID   (a .zip's members; ADR-0040)
             files regenerate ID... | --project P | --before DATE [--dry-run]   (previews again with the current media settings,
                  3D posters included, ADR-0112; a project or a date: administrators; ADR-0072)   files jobs [ID]   (regenerate progress)
             files jobs cancel ID   (waiting files go back to their previous state; files being processed finish)
             files color-space ID SPACE|--clear   (the file's own input colour space, then its previews again; ADR-0106;
                  SPACE: lin_rec709, acescg, aces2065, lin_rec2020, acescct, logc3, srgb, rec709)
Live         watch TYPE [--filter JSON] [--sort f,-g] [--aggregates JSON]   (JSON lines until Ctrl+C; --aggregates '{"paths":[...],"project":ID}' adds aggregates_stale, "project" for one project's)
Admin        users list | users add LOGIN --name N [--email E] [--password-stdin] [--must-change] [--admin] [--person type:id]
             users update ID [--login L] [--name N] [--email E|none] [--active true|false] [--admin true|false] [--password-stdin] [--person type:id|none]
             users access LOGIN|ID [--project ID]      (what the user may see and change, per type and field)
             users account LOGIN|ID | users sessions LOGIN|ID | users revoke-sessions LOGIN|ID [--session ID] | users revoke-key LOGIN|ID KEY_ID
             users set-password LOGIN|ID [--must-change] [--keep-sessions|--revoke-sessions] < password
             users reset-password LOGIN|ID [--keep-sessions|--revoke-sessions]   (prints a one-time password; changed at next sign-in)
             users require-password-change LOGIN|ID [--off]   (sessions end by default for others, stay for yourself; ADR-0054)
             users 2fa-reset LOGIN|ID   (removes a lost second factor and ends the user's sessions; ADR-0114)
             users link LOGIN|ID --provider KEY --subject SUB | users unlink LOGIN|ID IDENTITY_ID   (an SSO identity by subject)
Sign-in      auth providers list | show KEY | check KEY | remove KEY   (OpenID Connect providers, ADR-0114; list shows the redirect URI)
             auth providers add KEY --name N --issuer URL --client-id ID [--client-secret-stdin] [--scopes S] [--claim-email C]
                  [--claim-name C] [--claim-login C] [--jit true|false] [--groups a,b] [--admin-new-users true|false]
                  [--domains a.com,b.com] [--trust-email true|false] [--enabled true|false]
             auth providers update KEY [same options] [--no-client-secret]
             auth policy [show] | auth policy set [--sso-required true|false] [--break-glass LOGIN,...|none]
                  [--two-factor optional|admins|everyone] [--session-days N]
             me 2fa [status] | me 2fa setup (stdin: password) | me 2fa enable CODE | me 2fa recovery-codes CODE
             me 2fa disable --code CODE|--recovery-code CODE (stdin: password)
             groups list | groups add KEY --name N | groups member KEY USER_ID [--remove]
Clients      clients list | clients create LOGIN --name N [--email E]   (ADR-0098; a client account and its one-time invite link)
             clients invite LOGIN|ID   (a new link; the earlier one stops working) | clients revoke LOGIN|ID   (deactivates, ends sessions)
             clients sharing   (what clients may see: shareable types, their client site flag and fields, from the client.sharing setting)
             clients site TYPE ID [--off]   (administrators: ticks or unticks a container's client site flag, e.g. a playlist's "Show on client
                                             site"; every client group of its project sees it and its versions. Anyone else: update TYPE ID --set)
             clients site --project ID   (administrators: what every client group of the project sees now)
             branding show | branding set [--name N] [--color #RRGGBB]   (ADR-0101; the client site's studio name and accent colour;
                                             an empty value clears one) | branding logo FILE   (PNG, JPEG, WebP or SVG up to 1 MiB)
             branding clear [--name] [--color] [--logo]   (no option: everything, back to Coreline's own look)
             client-groups list [--project ID] | show ID | create PROJECT_ID --name N | rename ID --name N | delete ID
             client-groups add ID LOGIN|ID | remove ID LOGIN|ID   (client accounts only)
             client-feedback list TYPE ID   (ADR-0099; per item of a shared container: the client decision and client notes)
             client-feedback show TYPE ID | reply TYPE ID --text T [--reply-to NOTE_ID] [--group GROUP_ID] [--attach FILE]   (a client-visible reply; show lists client drawings with their frame, and a 3D note's view: camera, hidden meshes, explode, pose)
             roles list | roles set KEY --name N --rules JSON|@FILE [--abilities project_views,project_layouts,project_dashboards|none]
             roles assign KEY (--user ID | --group KEY) [--project ID] [--remove]
             roles import FILE|-                       (templates/roles.json: { "format": "coreline-roles", "roles": { KEY: { name, rules, abilities? } } })
Pipeline     pipeline show [--project ID] [--effective] [--version N] | pipeline history   (the project configuration, ADR-0051)
             pipeline plugins SOFTWARE [--project ID] [--set A,B | --none | --default]   (plugins enabled for a program)
             pipeline set FILE|- [--project ID] [--expect-version N]   (studio document, or {"override": ...} for a project)
             pipeline pin --project ID [--version N|latest]   (keep a project on a studio version; latest unpins)
Paths        paths TYPE ID [--set key=value...] [--template KEY...] [--project ID]
             paths parse PATH --project ID [--find TYPE]
             folders TYPE ID                           (creates every folder template that fits the record)
             workfile TYPE ID --template KEY [--set key=value...]   (path of the next work file version on disk)
             publish FILE --record TYPE:ID --template KEY [--set key=value...] [--description TEXT]
                                                       (FILE may be a sequence: render.####.exr)
Deck         decks                                     (your Coreline Decks online now: device, name, installed software)
             deck launch TYPE ID [--program KEY] [--version V] [--device ID] [--entity]   (start a program on your
                                                       workstation with that task; --entity: with any record of a
                                                       project instead, e.g. a shot; without --device, the only Deck)
             deck context TYPE ID [--device ID]        (make the task the active one on your workstation)
             deck release publish DIR|FILE... [--channel stable] [--version V] [--notes TEXT] [--no-publish] [--mandatory]
                                                       (admin, ADR-0053: upload installers and latest*.yml, publish;
                                                       --mandatory: Decks below it on that channel update at once)
             deck release list | deck release rollback VERSION [--channel stable]
             deck release promote VERSION [--from beta] [--to stable] [--mandatory]   (admin, ADR-0056: the beta
                                                       release goes to the rest of the studio)
             deck channels                             (admin: who is on which update channel, workstations seen)
             deck channel set CHANNEL --user LOGIN|ID | --device ID   (admin: put a person or workstation on a channel)
             deck channel clear --user LOGIN|ID | --device ID          (admin: back to the studio channel)
Settings     settings show | settings ui | settings set KEY=VALUE... | settings reset KEY...

JSON values may be given inline, as @FILE, or as - for stdin. --set takes JSON values; text that is not JSON is taken as text.
Credentials: ~/.coreline/cli.json after login, or CORELINE_SERVER and CORELINE_TOKEN (an API key).
Exit codes: 0 ok, 1 usage, 2 not signed in or not allowed, 3 not found, 4 version conflict, 5 invalid input, 6 server or network.`;

export async function run(argv: string[], io: Io): Promise<number> {
  const pretty = argv.includes("--pretty");
  const args = argv.filter((a) => a !== "--pretty");
  const print = (value: unknown) => io.out(JSON.stringify(value, null, pretty ? 2 : undefined));
  try {
    const result = await dispatch(args, io, print);
    if (result !== undefined) print(result);
    return EXIT.ok;
  } catch (e) {
    if (e instanceof CliError) {
      io.err(JSON.stringify({ error: { message: e.message, ...(e.details ? { details: e.details } : {}) } }));
      return e.code;
    }
    io.err(JSON.stringify({ error: { message: (e as Error).message } }));
    return EXIT.server;
  }
}

async function dispatch(args: string[], io: Io, print: (v: unknown) => void): Promise<unknown> {
  const [command, ...rest] = args;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
      io.out(USAGE);
      return undefined;
    case "login":
      return login(rest, io);
    case "logout": {
      const api = await client(io);
      await api.call("POST", "/api/auth/logout");
      await saveConfig(io, {});
      return { ok: true };
    }
    case "whoami":
      return (await client(io)).call("GET", "/api/auth/me");
    case "keys":
      return keys(rest, io);
    case "schema":
      return schema(rest, io);
    case "formula":
      return formula(rest, io);
    case "query":
      return query(rest, io);
    case "get": {
      const [type, id] = positional(rest, 2, "get TYPE ID");
      return (await client(io)).call("GET", `/api/records/${enc(type)}/${int(id, "ID")}`);
    }
    case "history": {
      const { values, positionals } = parse(rest, { limit: { type: "string" } });
      const [type, id] = need(positionals, 2, "history TYPE ID");
      const q = values.limit ? `?limit=${int(values.limit, "--limit")}` : "";
      return (await client(io)).call("GET", `/api/records/${enc(type)}/${int(id, "ID")}/history${q}`);
    }
    case "count": {
      const { values, positionals } = parse(rest, { filter: { type: "string" }, tz: { type: "string" } });
      const [type] = need(positionals, 1, "count TYPE");
      return (await client(io)).call("POST", "/api/count", { type, ...(values.filter ? { filter: await json(values.filter, io) } : {}), ...(values.tz ? { timeZone: values.tz } : {}) });
    }
    case "group":
    case "group-counts":
      return groupCounts(rest, io);
    case "aggregate":
      return aggregate(rest, io);
    case "tree":
      return treeCounts(rest, io);
    case "query-field":
      return queryFieldRecords(rest, io);
    case "create":
    case "update":
    case "delete":
    case "restore":
      return writeOne(command, rest, io);
    case "batch": {
      const [source] = positional(rest, 1, "batch FILE|-");
      const doc = await json(source === "-" ? "-" : `@${source}`, io);
      const ops = Array.isArray(doc) ? doc : (doc as { ops?: unknown }).ops;
      return (await client(io)).call("POST", "/api/batch", { ops });
    }
    case "watch":
      return watch(rest, io, print);
    case "upload":
      return upload(rest, io);
    case "review":
      return review(rest, io);
    case "files": {
      const [sub, id] = rest;
      if (sub === "regenerate") return regenerateFiles(rest.slice(1), io);
      if (sub === "color-space") {
        const { values, positionals } = parse(rest.slice(1), { clear: { type: "boolean" } });
        const usage = "files color-space ID SPACE|--clear";
        const [fileId, space] = positionals;
        if (!fileId || (values.clear ? space !== undefined : space === undefined)) throw new CliError(EXIT.usage, usage);
        return (await client(io)).call("PUT", `/api/files/${int(fileId, "ID")}/color-space`, { colorSpace: values.clear ? null : space });
      }
      if (sub === "jobs" && id === "cancel") {
        const [job] = need(rest.slice(2), 1, "files jobs cancel ID");
        return (await client(io)).call("POST", `/api/files/jobs/${int(job, "ID")}/cancel`);
      }
      if (sub === "jobs") return (await client(io)).call("GET", id ? `/api/files/jobs/${int(id, "ID")}` : "/api/files/jobs");
      if (sub === "limits") return (await client(io)).call("GET", "/api/uploads/limits");
      if ((sub !== "show" && sub !== "members") || !id) throw new CliError(EXIT.usage, "files show ID | files limits | files members ID | files regenerate | files jobs [ID] | files jobs cancel ID | files color-space ID SPACE|--clear");
      const api = await client(io);
      const file = (await api.call("GET", `/api/files/${int(id, "ID")}`)) as { urls?: { zip?: string } };
      if (sub === "show") return file;
      if (!file.urls?.zip) throw new CliError(EXIT.invalid, `file ${id} is not a zip archive`);
      return api.call("GET", file.urls.zip);
    }
    case "settings":
      return settings(rest, io);
    case "pipeline":
      return pipeline(rest, io);
    case "bulk":
      return bulk(rest, io);
    case "links":
      return links(rest, io);
    case "tasks":
      return tasks(rest, io);
    case "deps":
      return deps(rest, io);
    case "milestones":
      return milestones(rest, io);
    case "gantt":
      return gantt(rest, io);
    case "baseline":
    case "baselines":
      return baseline(rest, io);
    case "rates":
    case "rate":
      return rates(rest, io);
    case "budget":
      return budget(rest, io);
    case "workload":
      return workload(rest, io);
    case "calendar":
      return calendar(rest, io);
    case "board":
      return board(rest, io);
    case "storage":
      return storage(args.slice(1), io);
    case "notifications":
      return notifications(args.slice(1), io);
    case "follow": {
      const { values, positionals } = parse(args.slice(1), { remove: { type: "boolean" } });
      const [type, id] = need(positionals, 2, "follow TYPE ID [--remove]");
      await (await client(io)).call(values.remove ? "DELETE" : "PUT", `/api/follows/${type}/${int(id, "ID")}`);
      return { [values.remove ? "unfollowed" : "following"]: { type, id: Number(id) } };
    }
    case "follows":
      return (await client(io)).call("GET", "/api/follows");
    case "favourite": {
      const { values, positionals } = parse(args.slice(1), { remove: { type: "boolean" } });
      const [type, id] = need(positionals, 2, "favourite TYPE ID [--remove]");
      await (await client(io)).call(values.remove ? "DELETE" : "PUT", `/api/me/favourites/${type}/${int(id, "ID")}`);
      return { [values.remove ? "unstarred" : "starred"]: { type, id: Number(id) } };
    }
    case "favourites":
      return (await client(io)).call("GET", "/api/me/favourites");
    case "recent": {
      const [type, id] = need(args.slice(1), 2, "recent TYPE ID");
      return (await client(io)).call("PUT", `/api/me/recents/${type}/${int(id, "ID")}`);
    }
    case "recents": {
      const { values } = parse(args.slice(1), { limit: { type: "string" } });
      return (await client(io)).call("GET", `/api/me/recents${values.limit ? `?limit=${int(values.limit, "--limit")}` : ""}`);
    }
    case "projects":
      return projects(args.slice(1), io);
    case "decks":
      return (await client(io)).call("GET", "/api/me/decks");
    case "deck":
      return deck(rest, io);
    case "views":
      return views(rest, io);
    case "layouts":
      return layouts(rest, io);
    case "feeds":
      return feeds(rest, io);
    case "search": {
      const { values, positionals } = parse(rest, { project: { type: "string" }, types: { type: "string" }, limit: { type: "string" } });
      const q = positionals.join(" ");
      if (!q.trim()) throw new CliError(EXIT.usage, "search TEXT [--project ID] [--types a,b] [--limit N]");
      const params = new URLSearchParams({ q });
      if (values.project) params.set("project", String(int(values.project, "--project")));
      if (values.types) params.set("types", values.types);
      if (values.limit) params.set("limit", String(int(values.limit, "--limit")));
      return (await client(io)).call("GET", `/api/search?${params}`);
    }
    case "activity": {
      const { values } = parse(rest, {
        project: { type: "string" },
        type: { type: "string" },
        id: { type: "string" },
        related: { type: "boolean" },
        before: { type: "string" },
        limit: { type: "string" },
        actor: { type: "string" },
        op: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        field: { type: "string" },
        feed: { type: "boolean" },
        show: { type: "string" },
      });
      const params = new URLSearchParams();
      for (const k of ["project", "id", "before", "limit", "actor"] as const) if (values[k]) params.set(k, String(int(values[k]!, `--${k}`)));
      if (values.type) params.set("type", values.type);
      // The reader's journal (ADR-0068): times as ISO 8601 (a date alone is its start in UTC).
      for (const k of ["op", "field"] as const) if (values[k]) params.set(k, values[k]!);
      for (const k of ["from", "to"] as const) if (values[k]) params.set(k, isoTime(values[k]!, `--${k}`));
      if (values.related) params.set("related", "true");
      // The feed rules (ADR-0079), narrowed like the quick filter.
      if (values.feed) params.set("feed", "true");
      if (values.show !== undefined) {
        if (!values.feed) throw new CliError(EXIT.usage, "--show needs --feed");
        params.set("show", values.show);
      }
      return (await client(io)).call("GET", `/api/activity?${params}`);
    }
    case "journal":
      return journal(rest, io);
    case "related": {
      const { values, positionals } = parse(rest, { depth: { type: "string" }, types: { type: "string" } });
      const [type, id] = need(positionals, 2, "related TYPE ID [--depth 1|2] [--types a,b]");
      return (await client(io)).call("POST", "/api/related", {
        type,
        id: int(id!, "ID"),
        ...(values.depth ? { depth: int(values.depth, "--depth") } : {}),
        ...(values.types ? { types: values.types.split(",").filter(Boolean) } : {}),
      });
    }
    case "read-many": {
      const [source] = positional(rest, 1, "read-many FILE|-");
      const doc = await json(source === "-" ? "-" : `@${source}`, io);
      return (await client(io)).call("POST", "/api/read-many", Array.isArray(doc) ? { requests: doc } : doc);
    }
    case "overview":
      return overview(rest, io);
    case "dashboards":
    case "dashboard":
      return dashboards(rest, io);
    case "trash":
      return trash(rest, io, print);
    case "duplicate":
      return duplicate(rest, io);
    case "automation":
      return automation(rest, io);
    case "webhooks":
      return webhooks(rest, io);
    case "undo": {
      const { values, positionals } = parse(rest, { partial: { type: "boolean" }, tz: { type: "string" } });
      const [tx] = need(positionals, 1, "undo TX [--partial] [--tz ZONE]");
      // The rules the undo settles count dates in this zone (ADR-0087), the computer's by default.
      return (await client(io)).call("POST", "/api/undo", { tx: int(tx, "TX"), partial: values.partial ?? false, timeZone: values.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone });
    }
    case "import":
      return importFile(rest, io);
    case "export":
      return exportFile(rest, io);
    case "folders":
    case "workfile":
    case "publish":
      return filesOnDisk(command, rest, io);
    case "paths":
      return paths(rest, io);
    case "users":
      return users(rest, io);
    case "me":
      return me(rest, io);
    case "groups":
      return groups(rest, io);
    case "clients":
      return clients(rest, io);
    case "client-groups":
      return clientGroups(rest, io);
    case "branding":
      return branding(rest, io);
    case "client-feedback":
      return clientFeedback(rest, io);
    case "roles":
      return roles(rest, io);
    case "auth":
      return authAdmin(rest, io);
    default:
      throw new CliError(EXIT.usage, `unknown command "${command}"; run "coreline help"`);
  }
}

// --- Commands -------------------------------------------------------------------------------------

/** CSV or EDL rows into POST /api/import (ADR-0063). Without --map a CSV header names the fields itself. */
async function exportFile(rest: string[], io: Io): Promise<unknown> {
  const [format, ...more] = rest;
  const usage = "export csv TYPE [--filter JSON] [--sort f,-g] [--columns a,b] [--ids 1,2] | export csv --view ID [--project ID] [--out FILE] [--separator ,|;|tab] [--no-bom] [--tz ZONE]";
  if (format !== "csv") throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  const { values, positionals } = parse(more, {
    view: { type: "string" },
    project: { type: "string" },
    filter: { type: "string" },
    sort: { type: "string" },
    columns: { type: "string" },
    ids: { type: "string" },
    out: { type: "string" },
    separator: { type: "string" },
    "no-bom": { type: "boolean" },
    tz: { type: "string" },
  });
  if (positionals.length > 1 || (positionals.length === 0 && values.view === undefined)) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  const [type] = positionals;
  if (values.view !== undefined && (values.filter !== undefined || values.sort !== undefined)) throw new CliError(EXIT.usage, "--view brings its own filter and sort");
  if (values.project !== undefined && values.view === undefined) throw new CliError(EXIT.usage, "--project is for --view; filter by project with --filter");
  const separator = values.separator === undefined ? undefined : values.separator === "tab" || values.separator === "\\t" ? "\t" : values.separator;
  if (separator !== undefined && ![",", ";", "\t"].includes(separator)) throw new CliError(EXIT.usage, "--separator is , or ; or tab");
  const api = await client(io);
  if (values.view !== undefined && type !== undefined) {
    // The view's own type must be the one named, so a script never exports other records than it meant to.
    const view = (await api.call("GET", `/api/views/${int(values.view, "--view")}`)) as { entityType: string };
    if (view.entityType !== type) throw new CliError(EXIT.invalid, `view ${values.view} lists ${view.entityType} records, not ${type}`);
  }
  const body = {
    ...(values.view !== undefined ? { view: int(values.view, "--view"), ...(values.project ? { project: int(values.project, "--project") } : {}) } : { type }),
    ...(values.filter ? { filter: await json(values.filter, io) } : {}),
    ...(values.sort ? { sort: sortOf(values.sort) } : {}),
    ...(values.columns ? { columns: values.columns.split(",").map((c) => c.trim()).filter(Boolean) } : {}),
    ...(values.ids ? { ids: values.ids.split(",").map((id) => int(id.trim(), "--ids")) } : {}),
    ...(separator ? { separator } : {}),
    ...(values["no-bom"] ? { bom: false } : {}),
    ...(values.tz ? { timeZone: values.tz } : {}),
  };
  const res = await api.stream("POST", "/api/export/csv", body);
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let bytes = 0;
  if (values.out) {
    // The file and the response as one pipeline: a failure on either side (no such folder, a full disk, a cut
    // connection) ends both and is reported, never left unhandled.
    const { createWriteStream } = await import("node:fs");
    const { pipeline } = await import("node:stream/promises");
    const { Readable, Transform } = await import("node:stream");
    const file = createWriteStream(values.out);
    let fileError: Error | null = null;
    file.on("error", (e) => (fileError = e));
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        cb(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>), counter, file);
    } catch (e) {
      if (fileError) throw new CliError(EXIT.usage, `cannot write ${values.out}: ${(fileError as Error).message}`);
      throw new CliError(EXIT.server, `the export stopped before its end: ${(e as Error).message}; ${values.out} is incomplete`);
    }
    return { written: values.out, bytes };
  }
  let whole = "";
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const text = decoder.decode(chunk, { stream: true });
      if (io.write) io.write(text);
      else whole += text;
    }
  } catch (e) {
    throw new CliError(EXIT.server, `the export stopped before its end: ${(e as Error).message}`);
  }
  const rest2 = decoder.decode();
  if (io.write) io.write(rest2);
  else io.out(whole + rest2);
  return undefined;
}

async function importFile(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, {
    map: { type: "string" },
    match: { type: "string" },
    blanks: { type: "string" },
    project: { type: "string" },
    "dry-run": { type: "boolean" },
    tz: { type: "string" },
    edl: { type: "boolean" },
    fps: { type: "string" },
    start: { type: "string" },
    handles: { type: "string" },
  });
  const [type, file] = need(positionals, 2, "import TYPE FILE|- [--map COLUMN=field,...] [--match FIELD|id] [--blanks skip|clear] [--project ID] [--dry-run]");
  const text = file === "-" ? await io.readStdin() : await readFile(file!, "utf8");
  let header: string[];
  let rows: string[][];
  if (values.edl) {
    if (!values.fps) throw new CliError(EXIT.usage, "--edl needs --fps");
    const fps = Number(values.fps);
    if (!(fps > 0)) throw new CliError(EXIT.usage, "--fps must be a positive number");
    const table = edlRows(parseEdl(text), {
      fps,
      ...(values.start ? { startFrame: int(values.start, "--start") } : {}),
      ...(values.handles ? { handles: int(values.handles, "--handles") } : {}),
    });
    if (!values.map) throw new CliError(EXIT.usage, "--edl needs --map, e.g. --map name=code,order=cut_order,cut_in=cut_in,cut_out=cut_out");
    header = [...table.columns];
    rows = table.rows;
  } else {
    // Blank lines stay, so the server's row numbers are the file's data rows (row 1: the line after the header).
    [header = [], ...rows] = parseCsv(text);
  }
  let columns: Array<string | null> = header.map((h) => h.trim() || null);
  if (values.map) {
    const map = new Map<string, string>();
    for (const pair of values.map.split(",")) {
      const at = pair.lastIndexOf("=");
      if (at <= 0 || at === pair.length - 1) throw new CliError(EXIT.usage, `--map wants COLUMN=field, got "${pair}"`);
      map.set(pair.slice(0, at).trim().toLowerCase(), pair.slice(at + 1).trim());
    }
    const known = new Set(header.map((h) => h.trim().toLowerCase()));
    for (const name of map.keys()) if (!known.has(name)) throw new CliError(EXIT.usage, `--map names column "${name}", which the file does not have`);
    columns = header.map((h) => map.get(h.trim().toLowerCase()) ?? null);
  }
  return (await client(io)).call("POST", "/api/import", {
    type,
    columns,
    rows,
    ...(values.project ? { project: int(values.project, "--project") } : {}),
    ...(values.match ? { match: values.match } : {}),
    ...(values.blanks ? { blanks: values.blanks } : {}),
    ...(values["dry-run"] ? { dryRun: true } : {}),
    // Date-times without an offset are read in this computer's zone unless --tz says otherwise.
    timeZone: values.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
}

async function login(rest: string[], io: Io): Promise<unknown> {
  const { values } = parse(rest, {
    server: { type: "string" },
    login: { type: "string" },
    "password-stdin": { type: "boolean" },
    local: { type: "boolean" },
    code: { type: "string" },
    "recovery-code": { type: "string" },
    "token-stdin": { type: "boolean" },
    sso: { type: "boolean" },
    provider: { type: "string" },
    device: { type: "boolean" },
    "no-browser": { type: "boolean" },
  });
  const config = await loadConfig(io);
  const server = (values.server ?? envVar(io.env, "SERVER") ?? config.server)?.replace(/\/$/, "");
  if (values.sso || values.device) {
    if (!server) throw new CliError(EXIT.usage, "login --sso needs --server URL");
    const res = values.device ? await deviceSignIn(server, io) : await loopbackSignIn(server, await ssoProvider(server, values.provider), io, !values["no-browser"]);
    await saveConfig(io, { server, token: res.token });
    return { user: res.user, expiresAt: res.expiresAt, server, via: "sso" };
  }
  if (values["token-stdin"]) {
    // An API key instead of a sign-in (ADR-0114): how an account that signs in through its provider uses the CLI.
    if (!server) throw new CliError(EXIT.usage, "login --token-stdin needs --server URL");
    const token = (await stdinLine(io)).trim();
    if (!/^ctk_/.test(token)) throw new CliError(EXIT.usage, "give an API key (ctk_...) on stdin; create one in the web client under My account");
    const me = (await new Api(server, token).call("GET", "/api/auth/me")) as { user: unknown };
    await saveConfig(io, { server, token });
    return { user: me.user, server, via: "api_key" };
  }
  if (server && values.local) {
    // Without a password, on the server's own machine when it allows it (ADR-0029).
    const res = (await new Api(server, null).call("POST", "/api/auth/local", { returnToken: true })) as { token: string; user: unknown; expiresAt: string };
    await saveConfig(io, { server, token: res.token });
    return { user: res.user, expiresAt: res.expiresAt, server };
  }
  if (!server || !values.login) throw new CliError(EXIT.usage, "login needs --server URL and --login NAME");
  // With --password-stdin, a second line is the authenticator code (ADR-0114).
  const lines = values["password-stdin"] ? (await io.readStdin()).split(/\r?\n/) : [];
  const password = values["password-stdin"] ? lines[0] : envVar(io.env, "PASSWORD");
  if (!password) throw new CliError(EXIT.usage, "give the password on stdin with --password-stdin (or CORELINE_PASSWORD)");
  const api = new Api(server, null);
  type SignedIn = { token: string; user: unknown; expiresAt: string; passwordChangeRequired?: boolean; twoFactorSetupRequired?: boolean };
  let res = (await api.call("POST", "/api/auth/login", { login: values.login, password, returnToken: true })) as SignedIn & { twoFactorRequired?: boolean; challenge?: string };
  if (res.twoFactorRequired) {
    const code = values.code || lines[1]?.trim() || envVar(io.env, "TOTP");
    const recoveryCode = values["recovery-code"];
    if (!code && !recoveryCode) throw new CliError(EXIT.auth, "this account has two-factor authentication: give --code CODE (or a second stdin line), or --recovery-code CODE");
    res = (await api.call("POST", "/api/auth/login/2fa", { challenge: res.challenge, ...(recoveryCode ? { recoveryCode } : { code }), returnToken: true })) as SignedIn;
  }
  await saveConfig(io, { server, token: res.token });
  // Until a new password is set, this session may do nothing else (ADR-0054); the same for an enforced second factor (ADR-0114).
  const forced = res.passwordChangeRequired
    ? { passwordChangeRequired: true, note: 'set a new password with "coreline me password"' }
    : res.twoFactorSetupRequired
      ? { twoFactorSetupRequired: true, note: 'the studio requires two-factor authentication: "coreline me 2fa setup", then "coreline me 2fa enable CODE"' }
      : {};
  return { user: res.user, expiresAt: res.expiresAt, server, ...forced };
}

// --- Provider sign-in handed off from the browser (ADR-0117) ------------------------------------------

type SsoSession = { token: string; user: unknown; expiresAt: string };
/** How long the CLI waits for the browser: the server forgets the request after ten minutes. */
const SSO_WAIT_MS = 10 * 60 * 1000;

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** The provider to sign in with: the one named, or the only enabled one. */
async function ssoProvider(server: string, wanted: string | undefined): Promise<string> {
  const { providers } = (await new Api(server, null).call("GET", "/api/auth/providers")) as { providers: Array<{ key: string; name: string }> };
  if (wanted) {
    if (!providers.some((p) => p.key === wanted)) throw new CliError(EXIT.notFound, `no enabled provider "${wanted}"`, { providers });
    return wanted;
  }
  if (providers.length === 1) return providers[0]!.key;
  if (!providers.length) throw new CliError(EXIT.notFound, "this server has no identity provider to sign in with");
  throw new CliError(EXIT.usage, "this server has several identity providers: choose one with --provider KEY", { providers });
}

/**
 * RFC 8252 loopback sign-in: a one-off listener on 127.0.0.1 receives the one-time code from the browser, which the CLI
 * exchanges with its PKCE verifier. The browser is then sent to the server's "you can close this tab" page.
 */
async function loopbackSignIn(server: string, provider: string, io: Io, openBrowser: boolean): Promise<SsoSession> {
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(24).toString("base64url");
  let finish: (v: SsoSession | CliError) => void = () => {};
  const result = new Promise<SsoSession | CliError>((r) => (finish = r));
  const done = (error?: string) => `${server}/app-signed-in?${new URLSearchParams({ app: "cli", ...(error ? { error } : {}) })}`;
  let redirect = "";
  let busy = false;
  const listener = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    // Only the expected path with the expected state counts; anything else (a stray request, a forged redirect) is
    // ignored and the CLI keeps waiting.
    if (req.method !== "GET" || u.pathname !== "/callback" || u.searchParams.get("state") !== state || busy) return void res.writeHead(404).end();
    busy = true;
    const code = u.searchParams.get("code");
    const error = u.searchParams.get("error");
    const answer = (location: string) => res.writeHead(303, { location, "cache-control": "no-store" }).end();
    if (!code) {
      answer(done(error ?? "failed"));
      return finish(new CliError(EXIT.auth, `the provider sign-in was refused: ${error ?? "no code"}`));
    }
    new Api(server, null).call("POST", "/api/auth/handoff/token", { code, codeVerifier: verifier, redirectUri: redirect }).then(
      (session) => {
        answer(done());
        finish(session as SsoSession);
      },
      (e: unknown) => {
        answer(done("failed"));
        finish(e instanceof CliError ? e : new CliError(EXIT.server, (e as Error).message));
      },
    );
  });
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  redirect = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/callback`;
  let timer: NodeJS.Timeout | undefined;
  try {
    const url = `${server}/api/auth/handoff/authorize?${new URLSearchParams({
      provider,
      client: "cli",
      ...(io.hostName ? { name: io.hostName } : {}),
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    })}`;
    io.err(`Sign in through your identity provider in the browser. If it did not open, open this link on this computer:\n${url}\n`);
    if (openBrowser && io.openUrl) {
      try {
        await io.openUrl(url);
      } catch {
        // The link above still works.
      }
    }
    const timeout = new Promise<CliError>((r) => (timer = setTimeout(() => r(new CliError(EXIT.auth, "gave up waiting for the browser sign-in")), SSO_WAIT_MS)));
    const interrupted = io.interrupted?.then(() => new CliError(EXIT.auth, "interrupted")) ?? new Promise<never>(() => {});
    const got = await Promise.race([result, timeout, interrupted]);
    if (got instanceof CliError) throw got;
    return got;
  } finally {
    clearTimeout(timer);
    listener.close();
  }
}

/** RFC 8628 device sign-in: print a code to enter on any device, then poll at the server's pace. */
async function deviceSignIn(server: string, io: Io): Promise<SsoSession> {
  const api = new Api(server, null);
  const { verifier, challenge } = pkcePair();
  const start = (await api.call("POST", "/api/auth/handoff/device", {
    client: "cli",
    ...(io.hostName ? { name: io.hostName } : {}),
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
  })) as { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number };
  io.err(`On any device, open ${start.verificationUri} and enter the code ${start.userCode}\n(the code works for ${Math.round(start.expiresIn / 60)} minutes)\n`);
  let interval = start.interval;
  const deadline = Date.now() + start.expiresIn * 1000;
  let stop = false;
  void io.interrupted?.then(() => (stop = true));
  while (Date.now() < deadline) {
    await new Promise<void>((r) => {
      const t = setTimeout(r, interval * 1000);
      void io.interrupted?.then(() => {
        clearTimeout(t);
        r();
      });
    });
    if (stop) throw new CliError(EXIT.auth, "interrupted");
    try {
      return (await api.call("POST", "/api/auth/handoff/device/token", { deviceCode: start.deviceCode, codeVerifier: verifier })) as SsoSession;
    } catch (e) {
      const code = e instanceof CliError ? ((e.details as { code?: string } | undefined)?.code ?? "") : "";
      if (code === "authorization_pending") continue;
      if (code === "slow_down") {
        interval = Number(((e as CliError).details as { interval?: number } | undefined)?.interval) || interval + 5;
        continue;
      }
      if (code === "access_denied") throw new CliError(EXIT.auth, "the sign-in was refused in the browser");
      if (code === "expired_token") throw new CliError(EXIT.auth, "the code expired; run the command again");
      throw e;
    }
  }
  throw new CliError(EXIT.auth, "the code expired; run the command again");
}

async function keys(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  if (sub === "list") return api.call("GET", "/api/auth/api-keys");
  if (sub === "create") {
    const { values, positionals } = parse(more, { expires: { type: "string" } });
    const [name] = need(positionals, 1, "keys create NAME");
    return api.call("POST", "/api/auth/api-keys", { name, ...(values.expires ? { expiresAt: values.expires } : {}) });
  }
  if (sub === "revoke") {
    const [id] = positional(more, 1, "keys revoke ID");
    return api.call("DELETE", `/api/auth/api-keys/${int(id, "ID")}`);
  }
  throw new CliError(EXIT.usage, "keys list | create NAME | revoke ID");
}

/**
 * LANG=TEXT pairs as a names map (ADR-0119). On an update (`patch`) an empty TEXT removes the language (null); on a
 * create it is refused. The server checks the languages.
 */
export function namePairs(pairs: readonly string[], patch: boolean, flag: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    const language = at > 0 ? pair.slice(0, at).trim() : "";
    if (!/^[a-z]{2,3}$/.test(language)) throw new CliError(EXIT.usage, `${flag} expects LANG=TEXT (for example ru=Шот), got "${pair}"`);
    const text = pair.slice(at + 1).trim();
    if (!text && !patch) throw new CliError(EXIT.usage, `${flag} ${language}= is empty: give the name`);
    out[language] = text || null;
  }
  return out;
}

type StoredChoice = { key: string; label: string; color?: string; hidden?: boolean; names?: Record<string, string> };

/**
 * `schema names TARGET [LANG=TEXT...] [--plural]` (ADR-0119): shows or changes the names of a type, field, choice,
 * status list or status. Choices and statuses are saved as their whole list, read as stored first.
 */
async function schemaNames(api: Awaited<ReturnType<typeof client>>, args: string[]): Promise<unknown> {
  const { values, positionals } = parse(args, { plural: { type: "boolean" } });
  const usage = "schema names TYPE[.FIELD[.CHOICE]] | status-list:LIST[.STATUS] [LANG=TEXT...] [--plural]";
  const [target, ...pairs] = positionals;
  if (!target) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  const patch = pairs.length ? namePairs(pairs, true, "LANG=TEXT") : null;
  const schema = (await api.call("GET", "/api/schema?language=primary")) as {
    entityTypes: Array<{ key: string; label: string; labelPlural: string; names?: Record<string, string>; pluralNames?: Record<string, string>; fields: Array<{ key: string; label: string; type: string; computed?: boolean; names?: Record<string, string>; settings?: { values?: StoredChoice[] } }> }>;
    statusLists: Record<string, { label: string; names?: Record<string, string>; statuses: StoredChoice[] }>;
  };
  const merged = (before: Record<string, string> | undefined) => {
    const out: Record<string, string> = { ...before };
    for (const [k, v] of Object.entries(patch ?? {})) if (v === null) delete out[k];
    else out[k] = v;
    return out;
  };
  const shown = (label: string, names: Record<string, string> | undefined) => ({ label, names: names ?? {} });
  if (target.startsWith("status-list:")) {
    const [listKey = "", statusKey, ...extra] = target.slice("status-list:".length).split(".");
    const list = schema.statusLists[listKey];
    if (!list || extra.length) throw new CliError(EXIT.usage, `unknown status list "${listKey}" (${usage})`);
    if (statusKey === undefined) {
      if (!patch) return shown(list.label, list.names);
      await api.call("PATCH", `/api/schema/status-lists/${enc(listKey)}`, { names: patch });
      return shown(list.label, merged(list.names));
    }
    const status = list.statuses.find((x) => x.key === statusKey);
    if (!status) throw new CliError(EXIT.usage, `unknown status "${statusKey}" of ${listKey}`);
    if (!patch) return shown(status.label, status.names);
    await api.call("PATCH", `/api/schema/status-lists/${enc(listKey)}`, { statuses: list.statuses.map((x) => (x.key === statusKey ? withChoiceNames(x, merged(x.names)) : x)) });
    return shown(status.label, merged(status.names));
  }
  const [typeKey = "", fieldKey, choiceKey, ...extra] = target.split(".");
  const type = schema.entityTypes.find((x) => x.key === typeKey);
  if (!type || extra.length) throw new CliError(EXIT.usage, `unknown entity type "${typeKey}" (${usage})`);
  if (fieldKey === undefined) {
    const [label, names, key] = values.plural ? [type.labelPlural, type.pluralNames, "pluralNames"] : [type.label, type.names, "names"];
    if (!patch) return shown(label, names);
    await api.call("PATCH", `/api/schema/entity-types/${enc(typeKey)}`, { [key]: patch });
    return shown(label, merged(names));
  }
  const field = type.fields.find((x) => x.key === fieldKey);
  if (!field) throw new CliError(EXIT.usage, `unknown field "${fieldKey}" of ${typeKey}`);
  if (choiceKey === undefined) {
    if (!patch) return shown(field.label, field.names);
    await api.call("PATCH", `/api/schema/entity-types/${enc(typeKey)}/fields/${enc(fieldKey)}`, { names: patch });
    return shown(field.label, merged(field.names));
  }
  const choices = field.settings?.values ?? [];
  const choice = choices.find((x) => x.key === choiceKey);
  if (!choice || field.computed || (field.type !== "enum" && field.type !== "multi_enum"))
    throw new CliError(EXIT.usage, `"${choiceKey}" is not a choice of ${typeKey}.${fieldKey} (a status field's names are its list's: status-list:LIST.STATUS)`);
  if (!patch) return shown(choice.label, choice.names);
  await api.call("PATCH", `/api/schema/entity-types/${enc(typeKey)}/fields/${enc(fieldKey)}`, { settings: { values: choices.map((x) => (x.key === choiceKey ? withChoiceNames(x, merged(x.names)) : x)) } });
  return shown(choice.label, merged(choice.names));
}

/** A choice or status with its names replaced; without `names` when none are left. */
function withChoiceNames(c: StoredChoice, names: Record<string, string>): StoredChoice {
  const { names: _, ...rest } = c;
  return Object.keys(names).length ? { ...rest, names } : rest;
}

async function schema(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  switch (sub) {
    case "versions": {
      const me = (await api.call("GET", "/api/auth/me")) as { metaVersion?: number; typeVersions?: Record<string, number> };
      return { metaVersion: me.metaVersion ?? null, typeVersions: me.typeVersions ?? {} };
    }
    case "show": {
      const { values } = parse(more, { project: { type: "string" }, language: { type: "string" } });
      // Names in one language, or as stored ("primary"); without it, the account's language (ADR-0119).
      const query = new URLSearchParams({ ...(values.project ? { project: String(int(values.project, "--project")) } : {}), ...(values.language ? { language: values.language } : {}) });
      return api.call("GET", `/api/schema${query.size ? `?${query}` : ""}`);
    }
    case "names":
      return schemaNames(api, more);
    case "update-type": {
      const { values, positionals } = parse(more, {
        label: { type: "string" },
        plural: { type: "string" },
        description: { type: "string" },
        core: { type: "string" },
        "project-default": { type: "string" },
        searchable: { type: "string" },
        display: { type: "string" },
        thumbnail: { type: "string" },
        name: { type: "string", multiple: true },
        "plural-name": { type: "string", multiple: true },
      });
      const [type] = need(positionals, 1, "schema update-type TYPE [--label L] [--plural P] [--description D] [--core|--project-default|--searchable true|false] [--display FIELD|none] [--thumbnail JSON|@file|default]");
      const body: Record<string, unknown> = {};
      if (values.label !== undefined) body.label = values.label;
      if (values.plural !== undefined) body.labelPlural = values.plural;
      if (values.name) body.names = namePairs(values.name, true, "--name");
      if (values["plural-name"]) body.pluralNames = namePairs(values["plural-name"], true, "--plural-name");
      if (values.description !== undefined) body.description = values.description;
      if (values.core !== undefined) body.core = bool(values.core, "--core");
      if (values["project-default"] !== undefined) body.projectDefault = bool(values["project-default"], "--project-default");
      if (values.searchable !== undefined) body.searchable = bool(values.searchable, "--searchable");
      if (values.display !== undefined) body.displayField = values.display === "none" ? null : values.display;
      // Thumbnail sources (ADR-0028); "default" goes back to the type's thumbnail or first image field.
      if (values.thumbnail !== undefined) body.thumbnail = values.thumbnail === "default" ? null : await json(values.thumbnail, io);
      return api.call("PATCH", `/api/schema/entity-types/${type}`, body);
    }
    case "retire-type":
    case "restore-type": {
      const [type] = need(more, 1, `schema ${sub} TYPE`);
      return api.call("POST", `/api/schema/entity-types/${type}/${sub === "retire-type" ? "retire" : "restore"}`);
    }
    case "update-field": {
      const { values, positionals } = parse(more, {
        label: { type: "string" },
        description: { type: "string" },
        required: { type: "string" },
        unique: { type: "string" },
        "project-default": { type: "string" },
        settings: { type: "string" },
        default: { type: "string" },
        query: { type: "string" },
        formula: { type: "string" },
        type: { type: "string" },
        decimals: { type: "string" },
        name: { type: "string", multiple: true },
      });
      const [type, field] = need(positionals, 2, "schema update-field TYPE FIELD [--label L] [--description D] [--required|--unique|--project-default true|false] [--settings JSON] [--default VALUE|null] [--query JSON] [--formula EXPR] [--type T] [--decimals N|null]");
      const body: Record<string, unknown> = {};
      if (values.label !== undefined) body.label = values.label;
      if (values.name) body.names = namePairs(values.name, true, "--name");
      if (values.description !== undefined) body.description = values.description;
      if (values.required !== undefined) body.required = bool(values.required, "--required");
      if (values.unique !== undefined) body.unique = bool(values.unique, "--unique");
      // Used in projects that did not switch the field (ADR-0031).
      if (values["project-default"] !== undefined) body.projectDefault = bool(values["project-default"], "--project-default");
      if (values.settings !== undefined) body.settings = await json(values.settings, io);
      // A default value (ADR-0030), JSON or plain text like --set; null removes it.
      if (values.default !== undefined) body.settings = { ...(body.settings as object | undefined), default: jsonOrText(values.default) };
      // A query field's new definition (ADR-0070).
      if (values.query !== undefined) body.settings = { ...(body.settings as object | undefined), query: await json(values.query, io) };
      // A formula field's new source, type and decimals (ADR-0093).
      if (values.formula !== undefined) body.settings = { ...(body.settings as object | undefined), formula: values.formula };
      if (values.decimals !== undefined) body.settings = { ...(body.settings as object | undefined), decimals: values.decimals === "null" ? null : int(values.decimals, "--decimals") };
      if (values.type !== undefined) body.type = values.type;
      return api.call("PATCH", `/api/schema/entity-types/${type}/fields/${field}`, body);
    }
    case "retire-field":
    case "restore-field": {
      const [type, field] = need(more, 2, `schema ${sub} TYPE FIELD`);
      return api.call("POST", `/api/schema/entity-types/${type}/fields/${field}/${sub === "retire-field" ? "retire" : "restore"}`);
    }
    case "order-fields": {
      const [type, list] = need(more, 2, "schema order-fields TYPE field1,field2,...");
      return api.call("PUT", `/api/schema/entity-types/${type}/field-order`, { fields: list.split(",").map((x) => x.trim()) });
    }
    case "update-status-list": {
      const { values, positionals } = parse(more, { label: { type: "string" }, statuses: { type: "string" }, name: { type: "string", multiple: true } });
      const [key] = need(positionals, 1, "schema update-status-list KEY [--label L] [--name LANG=TEXT...] [--statuses JSON]");
      const body: Record<string, unknown> = {};
      if (values.label !== undefined) body.label = values.label;
      if (values.name) body.names = namePairs(values.name, true, "--name");
      if (values.statuses !== undefined) body.statuses = await json(values.statuses, io);
      return api.call("PATCH", `/api/schema/status-lists/${key}`, body);
    }
    case "retired":
      return api.call("GET", "/api/schema/retired");
    case "project-types": {
      const { values, positionals } = parse(more, { set: { type: "string", multiple: true } });
      const [project] = need(positionals, 1, "schema project-types PROJECT_ID --set type=true|false|default...");
      const types: Record<string, boolean | null> = {};
      for (const pair of values.set ?? []) {
        const [k, v] = pair.split("=");
        if (!k || !v) throw new CliError(EXIT.usage, `--set expects type=true|false|default, got "${pair}"`);
        types[k] = v === "default" ? null : bool(v, `--set ${k}`);
      }
      if (!Object.keys(types).length) return api.call("GET", `/api/schema?project=${int(project, "PROJECT_ID")}`);
      return api.call("PUT", `/api/projects/${int(project, "PROJECT_ID")}/entity-types`, { types });
    }
    case "project-fields": {
      // Field switches per project (ADR-0031): on, off, or back to the field's default.
      const { values, positionals } = parse(more, { set: { type: "string", multiple: true } });
      const [project] = need(positionals, 1, "schema project-fields PROJECT_ID --set type.field=on|off|default...");
      const id = int(project, "PROJECT_ID");
      const fields: Record<string, boolean | null> = {};
      for (const pair of values.set ?? []) {
        const [k, v] = pair.split("=");
        if (!k || !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(k) || !v) throw new CliError(EXIT.usage, `--set expects type.field=on|off|default, got "${pair}"`);
        const state = ({ on: true, true: true, off: false, false: false, default: null } as Record<string, boolean | null>)[v];
        if (state === undefined) throw new CliError(EXIT.usage, `--set ${k} must be on, off, or default`);
        fields[k] = state;
      }
      const schema = (Object.keys(fields).length ? await api.call("PUT", `/api/projects/${id}/fields`, { fields }) : await api.call("GET", `/api/schema?project=${id}`)) as {
        entityTypes: Array<{ key: string; projectScoped: boolean; enabled?: boolean; fields: Array<{ key: string; enabled?: boolean; enabledOverride?: boolean | null; projectDefault?: boolean; alwaysOn?: string | null }> }>;
      };
      // The project's fields as a short table: one row per field of a project-scoped type.
      return {
        project: id,
        fields: schema.entityTypes
          .filter((t) => t.projectScoped)
          .flatMap((t) =>
            t.fields.map((f) => ({
              field: `${t.key}.${f.key}`,
              enabled: f.enabled ?? true,
              switch: f.alwaysOn ? "always" : f.enabledOverride === true ? "on" : f.enabledOverride === false ? "off" : "default",
              ...(f.alwaysOn ? { alwaysOn: f.alwaysOn } : {}),
              ...(t.enabled === false ? { typeEnabled: false } : {}),
            })),
          ),
      };
    }
    case "export": {
      const { values } = parse(more, { out: { type: "string" } });
      const doc = await api.call("GET", "/api/schema/export");
      if (!values.out) return doc;
      await writeFile(values.out, JSON.stringify(doc, null, 2));
      return { written: values.out };
    }
    case "import": {
      const { values, positionals } = parse(more, { "dry-run": { type: "boolean" } });
      const [file] = need(positionals, 1, "schema import FILE");
      const document = await json(file === "-" ? "-" : `@${file}`, io);
      return api.call("POST", "/api/schema/import", { document, dryRun: values["dry-run"] ?? false });
    }
    case "add-status-list": {
      const { values, positionals } = parse(more, { label: { type: "string" }, statuses: { type: "string" }, name: { type: "string", multiple: true } });
      const [key] = need(positionals, 1, "schema add-status-list KEY --label L --statuses k:Label,... [--name LANG=TEXT...]");
      if (!values.label || !values.statuses) throw new CliError(EXIT.usage, "--label and --statuses are required");
      const statuses = values.statuses.split(",").map((pair) => {
        const [k, ...label] = pair.split(":");
        return { key: k!.trim(), label: (label.join(":") || k!).trim() };
      });
      return api.call("POST", "/api/schema/status-lists", { key, label: values.label, ...(values.name ? { names: namePairs(values.name, false, "--name") } : {}), statuses });
    }
    case "add-type": {
      const { values, positionals } = parse(more, {
        label: { type: "string" },
        plural: { type: "string" },
        global: { type: "boolean" },
        "no-thumbnail": { type: "boolean" },
        name: { type: "string", multiple: true },
        "plural-name": { type: "string", multiple: true },
      });
      const [key] = need(positionals, 1, "schema add-type KEY --label L");
      if (!values.label) throw new CliError(EXIT.usage, "--label is required");
      return api.call("POST", "/api/schema/entity-types", {
        key,
        label: values.label,
        ...(values.plural ? { labelPlural: values.plural } : {}),
        ...(values.name ? { names: namePairs(values.name, false, "--name") } : {}),
        ...(values["plural-name"] ? { pluralNames: namePairs(values["plural-name"], false, "--plural-name") } : {}),
        ...(values.global ? { projectScoped: false } : {}),
        ...(values["no-thumbnail"] ? { thumbnailField: false } : {}),
      });
    }
    case "add-field": {
      const { values, positionals } = parse(more, {
        label: { type: "string" },
        type: { type: "string" },
        required: { type: "boolean" },
        filterable: { type: "boolean" },
        settings: { type: "string" },
        default: { type: "string" },
        "project-default": { type: "string" },
        query: { type: "string" },
        formula: { type: "string" },
        decimals: { type: "string" },
        name: { type: "string", multiple: true },
      });
      const [type, key] = need(positionals, 2, "schema add-field TYPE KEY --label L --type T | --query JSON | --formula EXPR");
      // A query field (ADR-0070) derives its type from its definition; a formula field (ADR-0093) from its result.
      if (!values.label || (!values.type && values.query === undefined && values.formula === undefined)) throw new CliError(EXIT.usage, "--label and --type (or --query, or --formula) are required");
      const settings = {
        ...(values.settings ? ((await json(values.settings, io)) as object) : {}),
        ...(values.default !== undefined ? { default: jsonOrText(values.default) } : {}),
        ...(values.query !== undefined ? { query: await json(values.query, io) } : {}),
        ...(values.formula !== undefined ? { formula: values.formula } : {}),
        ...(values.decimals !== undefined ? { decimals: int(values.decimals, "--decimals") } : {}),
      };
      return api.call("POST", `/api/schema/entity-types/${enc(type)}/fields`, {
        key,
        label: values.label,
        ...(values.name ? { names: namePairs(values.name, false, "--name") } : {}),
        ...(values.type ? { type: values.type } : {}),
        required: values.required ?? false,
        filterable: values.filterable ?? false,
        ...(Object.keys(settings).length ? { settings } : {}),
        ...(values["project-default"] !== undefined ? { projectDefault: bool(values["project-default"], "--project-default") } : {}),
      });
    }
    case "filterable": {
      const { values, positionals } = parse(more, { wait: { type: "boolean" } });
      const [type, field, state] = need(positionals, 3, "schema filterable TYPE FIELD on|off");
      if (state !== "on" && state !== "off") throw new CliError(EXIT.usage, "the last argument must be on or off");
      let job = (await api.call("POST", `/api/schema/entity-types/${enc(type)}/fields/${enc(field)}/filterable`, { filterable: state === "on" })) as {
        id: number;
        state: string;
      };
      while (values.wait && job.state !== "done" && job.state !== "failed") {
        await new Promise((r) => setTimeout(r, 500));
        job = (await api.call("GET", `/api/schema/jobs/${job.id}`)) as typeof job;
      }
      if (job.state === "failed") throw new CliError(EXIT.server, "the field job failed", job);
      return job;
    }
    case "jobs": {
      const [type] = need(more, 1, "schema jobs TYPE");
      return api.call("GET", `/api/schema/jobs?entityType=${enc(type)}`);
    }
    default:
      throw new CliError(
        EXIT.usage,
        "schema show | names | export | import | add-status-list | add-type | add-field | filterable | jobs | update-type | retire-type | restore-type | update-field | retire-field | restore-field | order-fields | update-status-list | retired | project-types | project-fields",
      );
  }
}

/** Counts per value (ADR-0048): one field or path, or the filter panel's sections with --section. */
async function groupCounts(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { filter: { type: "string" }, bucket: { type: "string" }, tz: { type: "string" }, section: { type: "string", multiple: true } });
  const usage = "group TYPE FIELD [--bucket day|week|month|year|WIDTH] | group TYPE --section JSON...";
  const sections = values.section ?? [];
  const [type, field] = sections.length ? need(positionals, 1, usage) : need(positionals, 2, usage);
  if (sections.length && values.bucket) throw new CliError(EXIT.usage, "--bucket goes into each --section");
  const body: Record<string, unknown> = {
    type,
    ...(values.filter ? { filter: await json(values.filter, io) } : {}),
    ...(values.tz ? { timeZone: values.tz } : {}),
  };
  if (sections.length) body.sections = await Promise.all(sections.map((s) => json(s, io)));
  else {
    body.field = field;
    if (values.bucket) body.bucket = bucketOf(values.bucket);
  }
  return (await client(io)).call("POST", "/api/group-counts", body);
}

/** Nodes a tree opens per level at most, so a tree with thousands of leaves is not read one request per node. */
const TREE_OPEN_LIMIT = 200;

type TreeNode = { value: unknown; count: number; children?: TreeNode[]; truncated?: boolean };

/**
 * A Filters panel tree with counts (ADR-0094): the top level, then each node's children down to --depth levels, read
 * as the panel reads them (one /api/group-counts piece per open node, the reader's permissions on every hop).
 */
async function treeCounts(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { filter: { type: "string" }, tz: { type: "string" }, depth: { type: "string" } });
  const usage = "tree TYPE LINK>PARENT[>PARENT...] [--depth N] [--filter JSON] [--tz ZONE]";
  const [type, key] = need(positionals, 2, usage);
  const tree = parseTree(key!);
  if (!tree) throw new CliError(EXIT.usage, `not a tree: ${key} (${usage})`);
  const depth = values.depth === undefined ? tree.fields.length : Number(values.depth);
  if (!Number.isInteger(depth) || depth < 1) throw new CliError(EXIT.usage, "--depth is a whole number from 1");
  const api = await client(io);
  const base = { type, ...(values.filter ? { filter: await json(values.filter, io) } : {}), ...(values.tz ? { timeZone: values.tz } : {}) };
  type Piece = { key: string; field: string; group: string; within?: unknown };
  const run = async (pieces: Piece[]): Promise<Record<string, { groups: Array<{ value: unknown; count: number }>; truncated: boolean }>> => {
    const out: Record<string, { groups: Array<{ value: unknown; count: number }>; truncated: boolean }> = {};
    for (let i = 0; i < pieces.length; i += 20) {
      const r = (await api.call("POST", "/api/group-counts", { ...base, sections: pieces.slice(i, i + 20) })) as { sections: typeof out };
      Object.assign(out, r.sections);
    }
    return out;
  };
  const nodes = (r: { groups: Array<{ value: unknown; count: number }> }): TreeNode[] => r.groups.map((g) => ({ value: g.value, count: g.count }));
  const top = (await run([{ key: "top", field: tree.fields[0]!, group: "tree", ...(tree.scope ? { within: tree.scope } : {}) }])).top!;
  const root: TreeNode = { value: null, count: 0, children: nodes(top), truncated: top.truncated };
  let level = [...root.children!];
  for (let l = 0; l + 1 < Math.min(depth, tree.fields.length) && level.length; l++) {
    const open = level.slice(0, TREE_OPEN_LIMIT);
    const got = await run(open.map((n, i) => ({ key: `n${i}`, field: tree.fields[l + 1]!, group: "tree", within: treeNodeCondition(tree, l, n.value) })));
    open.forEach((n, i) => {
      n.children = nodes(got[`n${i}`]!);
      if (got[`n${i}`]!.truncated) n.truncated = true;
    });
    // Nodes past the limit are not opened: they say so, rather than look like nodes with nothing under them.
    for (const n of level.slice(TREE_OPEN_LIMIT)) n.truncated = true;
    level = open.flatMap((n) => n.children ?? []);
  }
  return { tree: key, levels: tree.fields, nodes: root.children, truncated: Boolean(root.truncated) };
}

/**
 * Summaries (ADR-0048): --agg FIELD:OP[:V1,V2] (or just "count"), --group PATH[:BUCKET], over the filter's records.
 * Values of percent are parsed as JSON when they can be (true, 3), else kept as text.
 */
async function aggregate(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, {
    agg: { type: "string", multiple: true },
    group: { type: "string", multiple: true },
    filter: { type: "string" },
    tz: { type: "string" },
    limit: { type: "string" },
    order: { type: "string" },
  });
  const usage = "aggregate TYPE --agg FIELD:OP[:V1,V2]... [--group PATH[:BUCKET]...] [--filter JSON] [--tz ZONE] [--limit N] [--order value|count]";
  const [type] = need(positionals, 1, usage);
  const aggs = values.agg ?? [];
  if (!aggs.length) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  const ops = ["count", "count_value", "count_empty", "count_distinct", "sum", "avg", "min", "max", "earliest", "latest", "breakdown", "percent"];
  const aggregates = aggs.map((spec) => {
    if (spec === "count") return { op: "count" };
    // The field is a path that may hold ":" (entity:shot.cut_in), so the operation is the last known op name.
    const parts = spec.split(":");
    let i = parts.length - 1;
    while (i > 0 && !ops.includes(parts[i]!)) i--;
    if (i <= 0) throw new CliError(EXIT.usage, `--agg expects FIELD:OP[:V1,V2] or count, got "${spec}"`);
    const field = parts.slice(0, i).join(":");
    const list = parts.slice(i + 1).join(":");
    // Values are text, except true and false (checkboxes) and quoted JSON for anything else ("\"a, b\"").
    const parsed = list
      ? list.split(",").map((v) => {
          if (v === "true" || v === "false") return v === "true";
          if (v.startsWith('"')) {
            try {
              return JSON.parse(v) as unknown;
            } catch {
              throw new CliError(EXIT.usage, `invalid quoted value ${v}`);
            }
          }
          return v;
        })
      : null;
    return { field, op: parts[i]!, ...(parsed ? { values: parsed } : {}) };
  });
  // A path can hold ":" (entity:shot.code): the bucket is only a known period name or a number after the last one.
  const groupBy = (values.group ?? []).map((g) => {
    const i = g.lastIndexOf(":");
    const tail = i > 0 ? g.slice(i + 1) : "";
    return tail && (["day", "week", "month", "year"].includes(tail) || /^\d+(\.\d+)?$/.test(tail)) ? { field: g.slice(0, i), bucket: bucketOf(tail) } : { field: g };
  });
  if (values.order && values.order !== "value" && values.order !== "count") throw new CliError(EXIT.usage, "--order is value or count");
  return (await client(io)).call("POST", "/api/aggregate", {
    type,
    aggregates,
    ...(groupBy.length ? { groupBy } : {}),
    ...(values.filter ? { filter: await json(values.filter, io) } : {}),
    ...(values.tz ? { timeZone: values.tz } : {}),
    ...(values.limit ? { limit: int(values.limit, "--limit") } : {}),
    ...(values.order ? { order: values.order } : {}),
  });
}

/** A project's overview (ADR-0062): its widgets, each with the data its read returns, loaded in one request. */
async function overview(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { set: { type: "string" }, reset: { type: "boolean" } });
  const [idText] = need(positionals, 1, "overview PROJECT [--set FILE|- | --reset]");
  const project = int(idText!, "PROJECT");
  const api = await client(io);
  // The project's own list (ADR-0063): a JSON array of widgets, or { widgets }; --reset returns it to the studio's.
  if (values.set !== undefined && values.reset) throw new CliError(EXIT.usage, "--set and --reset do not go together");
  if (values.set !== undefined) {
    const doc = await json(values.set === "-" ? "-" : `@${values.set}`, io);
    const widgets = Array.isArray(doc) ? doc : doc !== null && typeof doc === "object" && "widgets" in doc ? (doc as { widgets: unknown }).widgets : undefined;
    if (widgets === undefined) throw new CliError(EXIT.usage, "--set takes a JSON array of widgets or { \"widgets\": [...] }");
    return api.call("PUT", `/api/projects/${project}/overview`, { widgets });
  }
  if (values.reset) return api.call("PUT", `/api/projects/${project}/overview`, { widgets: null });
  type Widget = { key: string; read: string; body: Record<string, unknown>; title?: string; titleKey?: string; display: string; type?: string; filter?: unknown };
  const setting = ((await api.call("GET", "/api/ui-settings")) as { settings: { "ui.overview": { widgets: Widget[]; projects: Record<string, { widgets: Widget[] }> } } }).settings["ui.overview"];
  const widgets = setting.projects[String(project)]?.widgets ?? setting.widgets;
  if (!widgets.length) return { widgets: [] };
  // The server limits each read to the project and counts relative dates in this machine's zone.
  // A note reads nothing (ADR-0074).
  const requests = widgets.filter((w) => w.read !== "none").map((w) => ({ key: w.key, read: w.read, body: widgetReadBody(w) }));
  if (!requests.length) return { widgets: widgets.map((w) => ({ key: w.key, title: w.title ?? w.titleKey ?? null, display: w.display, status: null, data: null })) };
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { results } = (await api.call("POST", "/api/read-many", { project, ...(timeZone ? { timeZone } : {}), requests })) as { results: Record<string, { status: number; body: unknown }> };
  return { widgets: widgets.map((w) => ({ key: w.key, title: w.title ?? w.titleKey ?? null, display: w.display, type: w.type ?? null, filter: w.filter ?? null, status: results[w.key]?.status ?? null, data: results[w.key]?.body ?? null })) };
}

/**
 * A page's selection and record from `--sel KEY:VALUE` (a row id, or a segment's value as JSON, else as text) and
 * `--record TYPE:ID` (ADR-0103).
 */
export function pageSelection(sel: string[], record: string | undefined): { selection: Record<string, unknown>; record: { type: string; id: number } | null } {
  const selection: Record<string, unknown> = {};
  for (const s of sel) {
    const at = s.indexOf(":");
    if (at < 1) throw new CliError(EXIT.usage, `--sel ${s}: expected KEY:VALUE`);
    const raw = s.slice(at + 1);
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      // Plain text: a choice key such as ip.
    }
    selection[s.slice(0, at)] = value;
  }
  if (record === undefined) return { selection, record: null };
  const m = /^([a-z][a-z0-9_]{0,39}):([1-9]\d*)$/.exec(record);
  if (!m) throw new CliError(EXIT.usage, `--record ${record}: expected TYPE:ID`);
  return { selection, record: { type: m[1]!, id: Number(m[2]) } };
}

/** Dashboards (ADR-0074): `dashboards list | show | create | update | delete`. */
async function dashboards(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const { values, positionals } = parse(more, {
    project: { type: "string" },
    studio: { type: "boolean" },
    "all-projects": { type: "boolean" },
    name: { type: "string" },
    shared: { type: "boolean" },
    private: { type: "boolean" },
    role: { type: "string", multiple: true },
    version: { type: "string" },
    data: { type: "boolean" },
    context: { type: "string" },
    sel: { type: "string", multiple: true },
    record: { type: "string" },
    widget: { type: "string" },
    cursor: { type: "string" },
    tab: { type: "string" },
    title: { type: "string" },
    key: { type: "string" },
    left: { type: "boolean" },
    right: { type: "boolean" },
    to: { type: "string" },
    position: { type: "string" },
  });
  const api = await client(io);
  const place = () => (values.project !== undefined ? `?project=${int(values.project, "--project")}` : "");
  const projectOrNull = () => (values.project !== undefined ? int(values.project, "--project") : null);
  const position = (v: string) => {
    if (!/^\d{1,3}$/.test(v)) throw new CliError(EXIT.usage, `--position ${v}: expected 0 or more`);
    return Number(v);
  };
  const visibility = (): Record<string, unknown> => {
    const picked = [values.shared, values.private, values.role?.length].filter(Boolean).length;
    if (picked > 1) throw new CliError(EXIT.usage, "--shared, --private and --role do not go together");
    if (values.shared) return { visibility: "shared" };
    if (values.private) return { visibility: "private", roles: [] };
    if (values.role?.length) return { visibility: "roles", roles: values.role };
    return {};
  };
  const definition = async (file: string | undefined): Promise<unknown> => {
    const doc = await json(file === "-" ? "-" : `@${file}`, io);
    return Array.isArray(doc) ? { widgets: doc } : doc;
  };
  switch (sub) {
    case "list": {
      if (values.studio === (values.project !== undefined)) throw new CliError(EXIT.usage, "dashboards list --project ID | --studio [--context TYPE]");
      const context = values.context ? `&context=${encodeURIComponent(values.context)}` : "";
      return api.call("GET", values.studio ? `/api/dashboards?scope=studio${context}` : `/api/dashboards?scope=project&project=${int(values.project!, "--project")}${context}`);
    }
    case "show": {
      const [id] = need(positionals, 1, "dashboards show ID [--project ID] [--data [--sel KEY:VALUE]... [--record TYPE:ID] [--widget KEY [--cursor C]]]");
      const project = values.project ? int(values.project, "--project") : undefined;
      type Widget = LinkWidget & { title?: string; titleKey?: string };
      const d = (await api.call("GET", `/api/dashboards/${int(id, "ID")}${project ? `?project=${project}` : ""}`)) as { scope: string; project: number | null; definition: { widgets: Widget[]; tabs?: unknown } };
      // Tabs (ADR-0103 slice 3): the page reads its open tab only, and so does --data.
      const tabs = tabsOf(d.definition);
      if (values.tab !== undefined && !tabs.some((t) => t.key === values.tab)) throw new CliError(EXIT.usage, `no tab "${values.tab}" on this dashboard${tabs.length ? ` (tabs: ${tabs.map((t) => t.key).join(", ")})` : ""}`);
      const open = openTab(d.definition, values.tab);
      if (!values.data) {
        if (values.sel?.length || values.record || values.widget || values.cursor) throw new CliError(EXIT.usage, "--sel, --record, --widget and --cursor go with --data");
        return d;
      }
      // A dashboard of every project reads in the project given; the server limits each read to it (ADR-0062).
      const where = d.project ?? project;
      if (d.scope === "project" && where === undefined) throw new CliError(EXIT.usage, "this dashboard is for every project: --data needs --project ID");
      const { selection, record } = pageSelection(values.sel ?? [], values.record);
      const widgets = open.widgets;
      // One widget (ADR-0103 slice 2): a grid's next page with the cursor of its last answer.
      if (values.cursor && !values.widget) throw new CliError(EXIT.usage, "--cursor goes with --widget KEY");
      const only = values.widget ? widgets.find((w) => w.key === values.widget) : undefined;
      if (values.widget && !only) throw new CliError(EXIT.usage, `no widget "${values.widget}" on this ${open.tab ? `tab ("${open.tab.key}")` : "dashboard"} (or not one you may see)`);
      if (values.cursor && only?.read !== "query") throw new CliError(EXIT.usage, "--cursor pages a grid widget set up in place (read: query)");
      // Linked widgets (ADR-0103) need the reader's fields to build a follower's condition.
      const linked = widgets.some((w) => w.follow);
      const fieldOf = linked
        ? typesLookup(((await api.call("GET", `/api/schema${where !== undefined && where !== null ? `?project=${where}` : ""}`)) as { entityTypes: Array<{ key: string; fields: FieldInfo[] }> }).entityTypes)
        : () => undefined;
      // The same bodies as the web client sends (a KPI over a date bucket reads its two periods, ADR-0074; a follower
      // its source's selection, a page about a record that record, ADR-0103). Widgets still waiting say what for.
      const waiting: Record<string, unknown> = {};
      const requests: Array<{ key: string; read: string; body: Record<string, unknown> }> = [];
      for (const w of widgets.filter((x) => x.read !== "none" && (!only || x.key === only.key))) {
        const r = linkedReadBody(w, { widgets, selection, record, fieldOf });
        if (r.ok) requests.push({ key: w.key, read: w.read, body: values.cursor ? { ...r.body, cursor: values.cursor } : r.body });
        else waiting[w.key] = r.wait === "selection" ? { waiting: "selection", source: r.source } : { waiting: "record" };
      }
      // Web page widgets (ADR-0103 slice 4) read nothing: their address, filled as the web client fills it, and whether
      // its host is on the studio's allow-list.
      const webs = widgets.filter((x) => x.display === "web" && (!only || x.key === only.key));
      if (webs.length) {
        const hosts = ((await api.call("GET", "/api/embed-hosts")) as { hosts: string[] }).hosts;
        const fieldsOf = async (ref: RecordRef | null, keys: string[]) => {
          if (!ref || !keys.length) return {};
          const r = (await api.call("POST", "/api/query", { type: ref.type, filter: { field: "id", op: "in", value: [ref.id] }, limit: 1 })) as { records: Array<{ fields: Record<string, unknown> }> };
          return r.records[0]?.fields ?? {};
        };
        for (const w of webs) {
          const state = webPageState(w, { widgets, selection, record, fieldOf });
          if (!state.ok) {
            waiting[w.key] = state.wait === "selection" ? { waiting: "selection", source: state.source } : { waiting: "record" };
            continue;
          }
          const url = String(w.options?.url ?? "");
          const want = (scope: string) => embedTokens(url).filter((t) => t.scope === scope && isFieldToken(t)).map((t) => t.key);
          const filled = fillEmbedUrl(url, {
            record: state.record ? { ...state.record, fields: await fieldsOf(state.record, want("record")) } : null,
            project: typeof where === "number" ? where : null,
            selection: state.selection ? { ...state.selection, fields: await fieldsOf(state.selection, want("selection")) } : null,
          });
          waiting[w.key] = filled.ok ? { url: filled.url, allowed: hostAllowed(filled.url, hosts) } : { missing: `{${filled.missing.scope}.${filled.missing.key}}` };
        }
      }
      const opened = open.tab ? { tab: open.tab.key } : {};
      if (!requests.length) return { ...d, ...opened, data: waiting };
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const { results } = (await api.call("POST", "/api/read-many", { ...(d.scope === "project" ? { project: where } : {}), ...(timeZone ? { timeZone } : {}), requests })) as {
        results: Record<string, unknown>;
      };
      return { ...d, ...opened, data: { ...waiting, ...results } };
    }
    case "embed-hosts": {
      const [action = "list", host] = positionals;
      if (action === "list") return api.call("GET", "/api/embed-hosts");
      if (action === "add" && host) return api.call("POST", "/api/embed-hosts", { host });
      if (action === "remove" && host) return api.call("DELETE", `/api/embed-hosts/${enc(host)}`);
      throw new CliError(EXIT.usage, "dashboards embed-hosts [list] | dashboards embed-hosts add HOST | dashboards embed-hosts remove HOST");
    }
    case "tabs": {
      const [id] = need(positionals, 1, "dashboards tabs ID");
      const d = (await api.call("GET", `/api/dashboards/${int(id, "ID")}`)) as { definition: TabbedDefinition };
      return { tabs: tabsOf(d.definition) };
    }
    case "tab": {
      // Edits of the tab list (ADR-0103 slice 3): read, change with the shared helpers, save with the version.
      const [action, id, arg] = positionals;
      const usage = "dashboards tab add ID --title T [--key K] | rename ID KEY --title T | remove ID KEY | move ID KEY --left|--right | widget ID WIDGET --to KEY";
      if (!action || !id) throw new CliError(EXIT.usage, usage);
      const d = (await api.call("GET", `/api/dashboards/${int(id, "ID")}`)) as { version: number; definition: TabbedDefinition };
      let definition: TabbedDefinition;
      const extra: Record<string, unknown> = {};
      try {
        switch (action) {
          case "add": {
            if (!values.title) throw new CliError(EXIT.usage, "dashboards tab add ID --title T [--key K]");
            const r = addTab(d.definition, values.title, "Main", values.key);
            definition = r.definition;
            extra.added = r.key;
            break;
          }
          case "rename":
            if (!arg || !values.title) throw new CliError(EXIT.usage, "dashboards tab rename ID KEY --title T");
            definition = renameTab(d.definition, arg, values.title);
            break;
          case "remove":
            if (!arg) throw new CliError(EXIT.usage, "dashboards tab remove ID KEY");
            definition = removeTab(d.definition, arg);
            break;
          case "move":
            if (!arg || values.left === values.right) throw new CliError(EXIT.usage, "dashboards tab move ID KEY --left|--right");
            definition = moveTab(d.definition, arg, values.left ? -1 : 1);
            break;
          case "widget": {
            if (!arg || !values.to) throw new CliError(EXIT.usage, "dashboards tab widget ID WIDGET --to KEY");
            const r = moveWidgetToTab(d.definition, arg, values.to);
            definition = r.definition;
            if (r.unlinked.length) extra.unlinked = r.unlinked;
            break;
          }
          default:
            throw new CliError(EXIT.usage, usage);
        }
      } catch (e) {
        if (e instanceof TabEditError) throw new CliError(EXIT.usage, e.message);
        throw e;
      }
      const saved = (await api.call("PATCH", `/api/dashboards/${int(id, "ID")}`, { definition, version: d.version })) as { definition: TabbedDefinition };
      return { tabs: tabsOf(saved.definition), ...extra };
    }
    case "nav":
      return api.call("GET", `/api/dashboards/nav${place()}`);
    case "slots":
      return api.call("GET", `/api/dashboards/slots${place()}`);
    case "pin": {
      const [id] = need(positionals, 1, "dashboards pin ID [--project ID] [--position N]");
      return api.call("PUT", `/api/dashboards/${int(id, "ID")}/pin`, { project: projectOrNull(), ...(values.position !== undefined ? { position: position(values.position) } : {}) });
    }
    case "unpin": {
      const [id] = need(positionals, 1, "dashboards unpin ID [--project ID]");
      await api.call("DELETE", `/api/dashboards/${int(id, "ID")}/pin${place()}`);
      return { unpinned: Number(id), project: projectOrNull() };
    }
    case "default": {
      const [action, id] = positionals;
      if (action === "set") {
        if (!id) throw new CliError(EXIT.usage, "dashboards default set ID [--project ID] [--role KEY]");
        return api.call("PUT", "/api/dashboard-defaults", { project: projectOrNull(), role: values.role?.[0] ?? null, dashboard: int(id, "ID") });
      }
      if (action === "clear") return api.call("PUT", "/api/dashboard-defaults", { project: projectOrNull(), role: values.role?.[0] ?? null, dashboard: null });
      throw new CliError(EXIT.usage, "dashboards default set ID [--project ID] [--role KEY] | dashboards default clear [--project ID] [--role KEY]");
    }
    case "create": {
      const [file] = need(positionals, 1, "dashboards create --name N (--project ID | --all-projects | --studio) [--shared | --role KEY...] FILE|-");
      if (!values.name) throw new CliError(EXIT.usage, "dashboards create needs --name");
      const places = [values.project !== undefined, values["all-projects"], values.studio].filter(Boolean).length;
      if (places !== 1) throw new CliError(EXIT.usage, "dashboards create needs one of --project ID, --all-projects, --studio");
      return api.call("POST", "/api/dashboards", {
        scope: values.studio ? "studio" : "project",
        ...(values.project !== undefined ? { project: int(values.project, "--project") } : values["all-projects"] ? { project: null } : {}),
        name: values.name,
        ...visibility(),
        definition: await definition(file),
      });
    }
    case "update": {
      const [id, file] = positionals;
      if (!id) throw new CliError(EXIT.usage, "dashboards update ID [--name N] [--shared | --private | --role KEY...] [--version N] [FILE|-]");
      const body: Record<string, unknown> = { ...visibility() };
      if (values.name) body.name = values.name;
      if (values.version) body.version = int(values.version, "--version");
      if (file) body.definition = await definition(file);
      if (!Object.keys(body).length) throw new CliError(EXIT.usage, "dashboards update: nothing to change");
      return api.call("PATCH", `/api/dashboards/${int(id, "ID")}`, body);
    }
    case "delete": {
      const [id] = need(positionals, 1, "dashboards delete ID");
      await api.call("DELETE", `/api/dashboards/${int(id, "ID")}`);
      return { deleted: Number(id) };
    }
    default:
      throw new CliError(EXIT.usage, "dashboards list | show | create | update | delete | tabs | tab | nav | pin | unpin | slots | default");
  }
}

interface TaskModelView {
  type: string;
  timeLogs: { type: string; task: string; person: string; date: string; duration: string; description?: string | null; askOn: string[] } | null;
}

/** Seconds from "1h30m", "1h 30m", "90m", "45s", "2.5h", "1:30" or a plain number of seconds (shared parser). */
export function parseDuration(text: string): number {
  const seconds = parseDurationText(text);
  if (seconds === null) throw new CliError(EXIT.usage, `"${text}" is not a duration: use 1h30m, 90m, 45s or seconds`);
  if (seconds < 1) throw new CliError(EXIT.usage, `"${text}" is less than a second`);
  return seconds;
}

/**
 * The workload grid (ADR-0064): people × weeks from task bids, dates and bookings, from today's week by default; the
 * cells carry sums. `--cell PERSON` reads one person's week (the week of --from) with the tasks behind it and their
 * bookings, as the web page's cell popover does (ADR-0064 amendment of 2026-12-22).
 */
async function workload(rest: string[], io: Io): Promise<unknown> {
  const usage = "usage: coreline workload [--from DATE] [--weeks N] [--project ID] [--people 1,2] [--group ID] [--tz ZONE] | workload --cell PERSON [--from DATE] [--project ID] [--tz ZONE]";
  const { values, positionals } = parse(rest, { from: { type: "string" }, weeks: { type: "string" }, project: { type: "string" }, people: { type: "string" }, group: { type: "string" }, tz: { type: "string" }, cell: { type: "string" } });
  if (positionals.length) throw new CliError(EXIT.usage, usage);
  if (values.from !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.from)) throw new CliError(EXIT.usage, "--from is a date: YYYY-MM-DD");
  const from = values.from ?? new Date().toISOString().slice(0, 10);
  if (values.cell !== undefined) {
    if (values.weeks !== undefined || values.people !== undefined || values.group !== undefined) throw new CliError(EXIT.usage, `--cell reads one week of one person: ${usage}`);
    const person = int(values.cell, "--cell");
    const api = await client(io);
    return api.call("POST", "/api/workload/cell", {
      week: from,
      person,
      ...(values.project !== undefined ? { project: int(values.project, "--project") } : {}),
      ...(values.tz !== undefined ? { timeZone: values.tz } : {}),
    });
  }
  const api = await client(io);
  return api.call("POST", "/api/workload", {
    from,
    weeks: values.weeks === undefined ? 8 : int(values.weeks, "--weeks"),
    ...(values.project !== undefined ? { project: int(values.project, "--project") } : {}),
    ...(values.people !== undefined ? { people: values.people.split(",").map((x) => int(x.trim(), "--people")) } : {}),
    ...(values.group !== undefined ? { group: int(values.group, "--group") } : {}),
    ...(values.tz !== undefined ? { timeZone: values.tz } : {}),
  });
}

type AggregateGroups = { count: number; groups: Array<{ by: unknown[]; count: number; values: Record<string, unknown> }>; truncated: boolean };

/**
 * A board (ADR-0073) as the web page draws it, from the aggregate engine: a count per column of --by (a multi-value
 * field counts a record in each of its values' columns), per lane and column with --lanes, and with --load each
 * column's open tasks and summed bid from the workload model (ADR-0064). Fields the reader cannot see are refused.
 */
async function board(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { by: { type: "string" }, project: { type: "string" }, filter: { type: "string" }, lanes: { type: "string" }, load: { type: "boolean" }, tz: { type: "string" }, week: { type: "string" } });
  const usage = "board TYPE --by FIELD [--project ID] [--filter JSON] [--lanes FIELD] [--load [--week DATE] [--tz ZONE]]";
  const [type] = need(positionals, 1, usage);
  const by = values.by;
  if (!by) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  if (values.lanes === by) throw new CliError(EXIT.usage, "--lanes needs another field than --by");
  if (values.week !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.week)) throw new CliError(EXIT.usage, "--week is a date: YYYY-MM-DD");
  const parts: unknown[] = [];
  if (values.project !== undefined) parts.push({ field: "project", op: "is", value: { type: "project", id: int(values.project, "--project") } });
  if (values.filter) parts.push(await json(values.filter, io));
  const filter = parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { and: parts };
  const api = await client(io);
  // The most columns or lanes a board has: its records are at most 5,000.
  const limit = 5000;
  const read = (groupBy: string[], more: Record<string, unknown> = {}, where = filter) =>
    api.call("POST", "/api/aggregate", { type, ...(where !== undefined ? { filter: where } : {}), groupBy: groupBy.map((field) => ({ field })), limit, aggregates: [], ...more }) as Promise<AggregateGroups>;
  let load: Promise<{ groups: AggregateGroups; duration: boolean; hoursPerDay: number }> | null = null;
  // This week's capacity of the people columns (ADR-0073 amendment): asked once the columns are known.
  let week: { person: string; timeZone: string | undefined } | null = null;
  if (values.load) {
    type Settings = {
      "workload.model": { person: string; tasks: { bid: string; closed?: string[] }; hoursPerDay?: number } | null;
      "tasks.model": { type: string; status: string | null; start?: string | null; end?: string | null } | null;
    };
    const settings = ((await api.call("GET", "/api/ui-settings")) as { settings: Settings }).settings;
    const model = settings["workload.model"];
    const tasks = settings["tasks.model"];
    if (!model || !tasks || tasks.type !== type) throw new CliError(EXIT.invalid, `--load needs the workload model (ADR-0064) on ${type}, visible to you`);
    const closed = model.tasks.closed ?? [];
    const open = tasks.status && closed.length ? { field: tasks.status, op: "not_in", value: closed } : undefined;
    const where = open ? (filter !== undefined ? { and: [filter, open] } : open) : filter;
    const schema = (await api.call("GET", "/api/schema")) as { entityTypes: Array<{ key: string; fields: Array<{ key: string; type: string }> }> };
    const duration = schema.entityTypes.find((t) => t.key === type)?.fields.find((f) => f.key === model.tasks.bid)?.type === "duration";
    load = read([by], { aggregates: [{ key: "bid", op: "sum", field: model.tasks.bid }] }, where).then((groups) => ({ groups, duration, hoursPerDay: model.hoursPerDay ?? 8 }));
    if (tasks.start && tasks.end) week = { person: model.person, timeZone: values.tz };
  }
  const [columns, lanes, loaded] = await Promise.all([read([by]), values.lanes ? read([values.lanes, by]) : null, load]);
  const key = (v: unknown) => JSON.stringify(v ?? null);
  // One workload read of the current week for every person with a column, in every project, as the web board asks.
  type WeekCell = { capacity: number; taskDays: number; booked: number; leave: number };
  const weeks = new Map<number, WeekCell>();
  let weekOf: string | null = null;
  if (week) {
    const people = [...new Set(columns.groups.map((g) => g.by[0] as { type?: unknown; id?: unknown } | null).filter((v) => v?.type === week!.person).map((v) => Number(v!.id)))].slice(0, 500);
    if (people.length) {
      const zone = week.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      // The week holding --week, by default today's in the reader's zone; the server takes its Monday.
      const from = values.week ?? new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      const grid = (await api.call("POST", "/api/workload", { from, weeks: 1, people, timeZone: zone })) as { weeks: string[]; people: Array<{ id: number; weeks: WeekCell[] }> };
      weekOf = grid.weeks[0] ?? null;
      for (const p of grid.people) if (p.weeks[0]) weeks.set(p.id, p.weeks[0]);
    }
  }
  const weekFor = (v: unknown) => {
    const ref = v as { type?: unknown; id?: unknown } | null;
    const cell = week && ref?.type === week.person ? weeks.get(Number(ref.id)) : undefined;
    if (!cell) return {};
    const used = Math.round(Math.max(cell.taskDays, cell.booked) * 10) / 10;
    const share = cell.capacity > 0 ? used / cell.capacity : used > 0 ? Infinity : 0;
    const level = share > 1.2 + 1e-9 ? "over" : share >= 1 - 1e-9 ? "full" : "normal";
    return { week: { used, capacity: cell.capacity, tasks: cell.taskDays, booked: cell.booked, leave: cell.leave, level } };
  };
  const loads = new Map<string, { open: number; bid: number | null }>();
  for (const g of loaded?.groups.groups ?? []) {
    const sum = typeof g.values.bid === "number" ? g.values.bid : null;
    const days = sum === null ? null : loaded!.duration ? sum / 3600 / loaded!.hoursPerDay : sum;
    loads.set(key(g.by[0]), { open: g.count, bid: days === null ? null : Math.round(days * 10) / 10 });
  }
  return {
    type,
    by,
    total: columns.count,
    ...(weekOf ? { weekOf } : {}),
    columns: columns.groups.map((g) => ({ value: g.by[0] ?? null, count: g.count, ...(loaded ? { load: loads.get(key(g.by[0])) ?? { open: 0, bid: 0 } } : {}), ...weekFor(g.by[0]) })),
    ...(lanes
      ? {
          lanes: lanes.groups
            .filter((g) => g.by.length === 1)
            .map((lane) => ({
              value: lane.by[0] ?? null,
              count: lane.count,
              columns: lanes.groups.filter((g) => g.by.length === 2 && key(g.by[0]) === key(lane.by[0])).map((g) => ({ value: g.by[1] ?? null, count: g.count })),
            })),
        }
      : {}),
    truncated: columns.truncated || Boolean(lanes?.truncated) || Boolean(loaded?.groups.truncated),
  };
}

/**
 * Dependency types and lag (ADR-0075): a task's links to the tasks it waits for, each with its kind and lag, written as
 * one update of the dependency field and the terms field with the task's version.
 */
async function deps(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage = "deps list ID | deps add ID --on ID [--type fs|ss|ff|sf] [--lag N] | deps set ID --on ID [--type T] [--lag N] | deps remove ID --on ID | deps setup";
  const api = await client(io);
  type Model = { type: string; dependencies: string | null; dependencyTerms?: string | null };
  if (sub === "setup") {
    // Adds a link_terms field to the task type when the model names none, and names it in tasks.model (administrators).
    const all = ((await api.call("GET", "/api/settings")) as { settings: Record<string, unknown> }).settings;
    const model = all["tasks.model"] as (Model & Record<string, unknown>) | null | undefined;
    if (!model?.dependencies) throw new CliError(EXIT.invalid, "set tasks.model with dependencies first (ADR-0058)");
    if (model.dependencyTerms) return { field: model.dependencyTerms, added: false };
    const schema = (await api.call("GET", "/api/schema")) as { entityTypes: Array<{ key: string; fields: Array<{ key: string; type: string }> }> };
    const fields = schema.entityTypes.find((t) => t.key === model.type)?.fields ?? [];
    const existing = fields.find((f) => f.type === "link_terms");
    let key = existing?.key;
    if (!key) {
      key = fields.some((f) => f.key === "dependency_terms") ? "dependency_link_terms" : "dependency_terms";
      await api.call("POST", `/api/schema/entity-types/${enc(model.type)}/fields`, { key, label: "Dependency types", type: "link_terms", required: false, filterable: false });
    }
    await api.call("PATCH", "/api/settings", { "tasks.model": { ...model, dependencyTerms: key } });
    return { field: key, added: !existing };
  }
  const model = ((await api.call("GET", "/api/ui-settings")) as { settings: { "tasks.model": Model | null } }).settings["tasks.model"];
  if (!model?.dependencies) throw new CliError(EXIT.invalid, "dependencies are off: set tasks.model with dependencies (ADR-0058)");
  const { values, positionals } = parse(more, { on: { type: "string" }, type: { type: "string" }, lag: { type: "string" } });
  const [idText] = need(positionals, 1, usage);
  const id = int(idText!, "ID");
  const task = (await api.call("GET", `/api/records/${model.type}/${id}`)) as { version: number; fields: Record<string, unknown> };
  const list = Array.isArray(task.fields[model.dependencies]) ? (task.fields[model.dependencies] as Array<{ type: string; id: number }>) : [];
  const termsKey = model.dependencyTerms ?? null;
  const terms = termsById(termsKey ? task.fields[termsKey] : null);
  if (sub === "list") return { id, waitsFor: list.map((r) => ({ id: r.id, kind: terms.get(r.id)?.kind ?? "fs", lag: terms.get(r.id)?.lag ?? 0 })) };
  if (sub !== "add" && sub !== "set" && sub !== "remove") throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  if (!values.on) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  const on = int(values.on, "--on");
  const has = list.some((r) => r.id === on);
  if (sub === "add" && has) throw new CliError(EXIT.invalid, `task ${id} already waits for ${on}; use deps set`);
  if (sub !== "add" && !has) throw new CliError(EXIT.notFound, `task ${id} does not wait for ${on}`);
  if (values.type !== undefined && !(LINK_KINDS as readonly string[]).includes(values.type)) throw new CliError(EXIT.usage, "--type expects fs, ss, ff or sf");
  const lag = values.lag !== undefined ? Number(values.lag) : undefined;
  if (lag !== undefined && (!Number.isInteger(lag) || Math.abs(lag) > 365)) throw new CliError(EXIT.usage, "--lag expects whole days from -365 to 365");
  if ((values.type !== undefined || lag !== undefined) && sub !== "remove" && !termsKey) throw new CliError(EXIT.invalid, "dependency types are off: run coreline deps setup, or set tasks.model.dependencyTerms (ADR-0075)");
  const nextList = sub === "add" ? [...list, { type: model.type, id: on }] : sub === "remove" ? list.filter((r) => r.id !== on) : list;
  const fields: Record<string, unknown> = sub === "set" ? {} : { [model.dependencies]: nextList };
  if (termsKey) {
    const now = terms.get(on) ?? { kind: "fs" as LinkKind, lag: 0 };
    const term = sub === "remove" ? null : { kind: (values.type as LinkKind | undefined) ?? (sub === "add" ? "fs" : now.kind), lag: lag ?? (sub === "add" ? 0 : now.lag) };
    const next = withTerm(task.fields[termsKey], on, term, nextList.map((r) => r.id));
    if (JSON.stringify(next) !== JSON.stringify(task.fields[termsKey] ?? null)) fields[termsKey] = next;
  }
  if (!Object.keys(fields).length) return { id, unchanged: true };
  return api.call("POST", "/api/batch", { ops: [{ op: "update", type: model.type, id, version: task.version, fields }] });
}

/**
 * Milestones (ADR-0075): tasks whose `tasks.model.milestone` box is checked, one date each (the server keeps start equal
 * to end). `list` gives each with its date and the tasks that miss it, by the shared link rules; `set` checks or
 * unchecks the box (one update, undo by its tx); `setup` adds the checkbox and names it in tasks.model.
 */
async function gantt(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage = "gantt critical-path [--project ID]";
  if (sub !== "critical-path") throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  const { values } = parse(more, { project: { type: "string" } });
  const api = await client(io);
  const q = values.project !== undefined ? `?project=${int(values.project, "--project")}` : "";
  return api.call("GET", `/api/tasks/critical-path${q}`);
}

/**
 * Gantt baselines (ADR-0082): `create` saves the plan's dates (every dated task of the project), `list` gives the
 * project's baselines, `show` one with how many tasks you may see in it (and its entries with --tasks, paged by the
 * server), `delete` removes one.
 */
async function baseline(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage = "baseline create --name NAME [--project ID] | baseline list [--project ID] | baseline show ID [--tasks] [--limit N] | baseline delete ID";
  const api = await client(io);
  switch (sub) {
    case "create": {
      const { values } = parse(more, { name: { type: "string" }, project: { type: "string" } });
      if (!values.name) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
      return api.call("POST", "/api/baselines", { name: values.name, ...(values.project !== undefined ? { project: int(values.project, "--project") } : {}) });
    }
    case "list": {
      const { values } = parse(more, { project: { type: "string" } });
      return api.call("GET", `/api/baselines${values.project !== undefined ? `?project=${int(values.project, "--project")}` : ""}`);
    }
    case "show": {
      const { values, positionals } = parse(more, { tasks: { type: "boolean" }, limit: { type: "string" } });
      const [id] = need(positionals, 1, `baseline show ID [--tasks] [--limit N]`);
      const n = int(id, "ID");
      const shown = (await api.call("GET", `/api/baselines/${n}`)) as Record<string, unknown>;
      if (!values.tasks) return shown;
      // Entries in pages of the server's size, up to --limit (default every entry).
      const limit = values.limit !== undefined ? int(values.limit, "--limit") : Infinity;
      const entries: unknown[] = [];
      let after = 0;
      while (entries.length < limit) {
        const page = (await api.call("POST", `/api/baselines/${n}/tasks`, { after, limit: Math.min(5000, limit - entries.length) })) as { entries: Array<{ id: number }>; next: number | null };
        entries.push(...page.entries);
        if (page.next === null) break;
        after = page.next;
      }
      return { ...shown, entries };
    }
    case "delete": {
      const [id] = need(more, 1, "baseline delete ID");
      return api.call("DELETE", `/api/baselines/${int(id, "ID")}`);
    }
    default:
      throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  }
}

/** A record reference written TYPE:ID. */
function subjectRef(text: string): { type: string; id: number } {
  const m = /^([a-z][a-z0-9_]{0,39}):(\d+)$/.exec(text);
  if (!m) throw new CliError(EXIT.usage, `expected a record as TYPE:ID, like person:12, not "${text}"`);
  return { type: m[1]!, id: int(m[2]!, "ID") };
}

/**
 * Rates (ADR-0088): `list` gives rates (one subject's history with --subject, the rate holding today or --on with
 * --current), `set` adds or changes the subject's rate from a date (today without --from), `delete` removes one row,
 * `status` shows the cost follower, `recompute` costs every log (or one project's) again.
 */
async function rates(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage = "rates list [--subject TYPE:ID] [--current] [--on DATE] | rates set TYPE:ID AMOUNT [--from DATE] [--unit hour|day] [--bill AMOUNT] [--note TEXT] | rates delete ID | rates status | rates recompute [--project ID]";
  const api = await client(io);
  switch (sub) {
    case "list": {
      const { values } = parse(more, { subject: { type: "string" }, current: { type: "boolean" }, on: { type: "string" } });
      const q = new URLSearchParams();
      if (values.subject !== undefined) {
        const ref = subjectRef(values.subject);
        q.set("subjectType", ref.type);
        q.set("subjectId", String(ref.id));
      }
      if (values.current) q.set("current", "true");
      if (values.on !== undefined) q.set("on", values.on);
      return api.call("GET", `/api/money/rates${q.size ? `?${q}` : ""}`);
    }
    case "set": {
      const { values, positionals } = parse(more, { from: { type: "string" }, unit: { type: "string" }, bill: { type: "string" }, note: { type: "string" } });
      const [subject, amount] = need(positionals, 2, "rates set TYPE:ID AMOUNT [--from DATE] [--unit hour|day] [--bill AMOUNT] [--note TEXT]");
      if (values.unit !== undefined && values.unit !== "hour" && values.unit !== "day") throw new CliError(EXIT.usage, "--unit is hour or day");
      return api.call("PUT", "/api/money/rates", {
        subject: subjectRef(subject),
        effectiveFrom: values.from ?? new Date().toISOString().slice(0, 10),
        cost: amount,
        ...(values.unit !== undefined ? { unit: values.unit } : {}),
        ...(values.bill !== undefined ? { bill: values.bill } : {}),
        ...(values.note !== undefined ? { note: values.note } : {}),
      });
    }
    case "delete": {
      const [id] = need(more, 1, "rates delete ID");
      return api.call("DELETE", `/api/money/rates/${int(id, "ID")}`);
    }
    case "status":
      return api.call("GET", "/api/money/status");
    case "recompute": {
      const { values } = parse(more, { project: { type: "string" } });
      return api.call("POST", "/api/money/recompute", values.project !== undefined ? { project: int(values.project, "--project") } : {});
    }
    default:
      throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  }
}

/** A project's budget report (ADR-0088): `GET /api/money/budget`. */
async function budget(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { type: { type: "string" } });
  const [project] = need(positionals, 1, "budget PROJECT [--type TYPE]");
  const q = new URLSearchParams({ project: String(int(project, "PROJECT")) });
  if (values.type !== undefined) q.set("type", values.type);
  return (await client(io)).call("GET", `/api/money/budget?${q}`);
}

async function milestones(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage = "milestones list [--project ID] | milestones set ID [--off] | milestones setup";
  const api = await client(io);
  type Model = { type: string; name: string | null; start: string | null; end: string | null; dependencies: string | null; dependencyTerms?: string | null; milestone?: string | null };
  if (sub === "setup") {
    const all = ((await api.call("GET", "/api/settings")) as { settings: Record<string, unknown> }).settings;
    const model = all["tasks.model"] as (Model & Record<string, unknown>) | null | undefined;
    if (!model?.start || !model.end) throw new CliError(EXIT.invalid, "set tasks.model with start and end first (ADR-0059)");
    if (model.milestone) return { field: model.milestone, added: false };
    const schema = (await api.call("GET", "/api/schema")) as { entityTypes: Array<{ key: string; fields: Array<{ key: string; type: string }> }> };
    const fields = schema.entityTypes.find((t) => t.key === model.type)?.fields ?? [];
    const existing = fields.find((f) => f.key === "milestone" && f.type === "checkbox");
    let key = existing?.key;
    if (!key) {
      key = fields.some((f) => f.key === "milestone") ? "is_milestone" : "milestone";
      await api.call("POST", `/api/schema/entity-types/${enc(model.type)}/fields`, { key, label: "Milestone", type: "checkbox", required: false, filterable: true });
    }
    await api.call("PATCH", "/api/settings", { "tasks.model": { ...model, milestone: key } });
    return { field: key, added: !existing };
  }
  const ui = ((await api.call("GET", "/api/ui-settings")) as { settings: { "tasks.model": Model | null; "calendar.holidays"?: unknown } }).settings;
  const model = ui["tasks.model"];
  if (!model?.milestone || !model.start || !model.end) throw new CliError(EXIT.invalid, "milestones are off: run coreline milestones setup, or set tasks.model.milestone (ADR-0075)");
  const box = model.milestone;
  if (sub === "set") {
    const { values, positionals } = parse(more, { off: { type: "boolean" } });
    const [idText] = need(positionals, 1, usage);
    const id = int(idText!, "ID");
    const task = (await api.call("GET", `/api/records/${model.type}/${id}`)) as { version: number; fields: Record<string, unknown> };
    const on = !values.off;
    if ((task.fields[box] === true) === on) return { id, unchanged: true };
    // The box alone: the server puts the start on the end (ADR-0075).
    return api.call("POST", "/api/batch", { ops: [{ op: "update", type: model.type, id, version: task.version, fields: { [box]: on } }] });
  }
  if (sub !== "list") throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  const { values } = parse(more, { project: { type: "string" } });
  const project = values.project !== undefined ? { field: "project", op: "is", value: { type: "project", id: int(values.project, "--project") } } : null;
  type Row = { id: number; fields: Record<string, unknown> };
  const all = async (filter: unknown): Promise<Row[]> => {
    const out: Row[] = [];
    let cursor: string | null = null;
    do {
      const page = (await api.call("POST", "/api/query", { type: model.type, filter, limit: 1000, ...(cursor ? { cursor } : {}) })) as { records: Row[]; nextCursor: string | null };
      out.push(...page.records);
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  };
  const isBox = { field: box, op: "is", value: true };
  const found = await all(project ? { and: [isBox, project] } : isBox);
  const schema = (await api.call("GET", "/api/schema")) as { entityTypes: Array<{ key: string; fields: Array<{ key: string; type: string }> }> };
  const typeOf = (k: string) => schema.entityTypes.find((t) => t.key === model.type)?.fields.find((f) => f.key === k)?.type;
  const wholeDays = typeOf(model.start) === "date" && typeOf(model.end) === "date";
  const holidays = holidaySet(ui["calendar.holidays"]);
  // Dates as the shared link rules take them: whole days (a date end is the last day) or instants in days.
  const at = (v: unknown): number | null => {
    const d = dayNumber(v);
    if (wholeDays || d !== null) return d;
    const t = typeof v === "string" ? Date.parse(v) : NaN;
    return Number.isFinite(t) ? t / 86_400_000 : null;
  };
  const dateOf = (r: Row) => (at(r.fields[model.end!]) !== null ? r.fields[model.end!] : r.fields[model.start!]) ?? null;
  const spanOf = (r: Row): Span => {
    if (r.fields[box] === true) {
      const d = at(dateOf(r));
      return { start: d, end: d };
    }
    return { start: at(r.fields[model.start!]), end: at(r.fields[model.end!]) };
  };
  const deps = model.dependencies;
  const linksOf = (r: Row) => {
    if (!deps) return [];
    const terms = termsById(model.dependencyTerms ? r.fields[model.dependencyTerms] : null);
    const list = Array.isArray(r.fields[deps]) ? (r.fields[deps] as Array<{ id: number }>) : [];
    return list.map((x) => ({ id: x.id, ...(terms.get(x.id) ?? PLAIN_TERM) }));
  };
  const nameOf = (r: Row) => (model.name && typeof r.fields[model.name] === "string" ? (r.fields[model.name] as string) : `#${r.id}`);
  // The tasks each milestone waits for, and the tasks waiting for one.
  const upIds = [...new Set(found.flatMap((m) => linksOf(m).map((l) => l.id)))];
  const byId = new Map<number, Row>(found.map((r) => [r.id, r]));
  for (let i = 0; i < upIds.length; i += 500) for (const r of await all({ field: "id", op: "in", value: upIds.slice(i, i + 500) })) byId.set(r.id, r);
  const waiting: Row[] = [];
  if (deps) for (let i = 0; i < found.length; i += 500) waiting.push(...(await all({ field: deps, op: "contains_any", value: found.slice(i, i + 500).map((m) => ({ type: model.type, id: m.id })) })));
  return {
    milestones: found.map((m) => {
      const missedBy: Array<{ id: number; name: string; side: "awaited" | "waits" }> = [];
      for (const l of linksOf(m)) {
        const t = byId.get(l.id);
        if (t && t.fields[box] !== true && !linkHolds(l.kind, l.lag, spanOf(t), spanOf(m), wholeDays, holidays)) missedBy.push({ id: t.id, name: nameOf(t), side: "awaited" });
      }
      for (const t of waiting) {
        const l = t.fields[box] === true ? undefined : linksOf(t).find((x) => x.id === m.id);
        if (l && !linkHolds(l.kind, l.lag, spanOf(m), spanOf(t), wholeDays, holidays)) missedBy.push({ id: t.id, name: nameOf(t), side: "waits" });
      }
      return { id: m.id, name: nameOf(m), date: dateOf(m), missedBy };
    }),
  };
}

/** Task templates (ADR-0058): list them, or apply them to records as one batch with undo. */
async function tasks(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage = "tasks templates [TYPE] | tasks apply-template TYPE --ids 1,2,3 [--template ID] | tasks schedule ID [--start D] [--end D] [--pauses JSON|none] [--shift] [--working-days] [--version V] | tasks split ID --at DATE [--days N] [--shift] | tasks join ID (--at DATE | --all) [--shift] | tasks move ID[,ID...] --days N [--working-days] [--shift] | tasks log TASK DURATION [--date D] [--note TEXT] | tasks time TASK...";
  const api = await client(io);
  if (sub === "templates") {
    const [type] = parse(more, {}).positionals;
    const model = ((await api.call("GET", "/api/ui-settings")) as { settings: { "tasks.model": { templates: { type: string; itemType: string } | null } | null } }).settings["tasks.model"];
    if (!model?.templates) throw new CliError(EXIT.invalid, "task templates are off: set tasks.model with templates (ADR-0058)");
    type Row = { id: number; fields: Record<string, unknown> };
    const all = async (body: Record<string, unknown>): Promise<Row[]> => {
      const out: Row[] = [];
      let cursor: string | null = null;
      do {
        const page = (await api.call("POST", "/api/query", { ...body, limit: 1000, ...(cursor ? { cursor } : {}) })) as { records: Row[]; nextCursor: string | null };
        out.push(...page.records);
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    };
    const templates = { records: await all({ type: model.templates.type, ...(type ? { filter: { field: "entity_type", op: "is", value: type } } : {}), sort: [{ field: "name" }] }) };
    const ids = templates.records.map((t) => ({ type: model.templates!.type, id: t.id }));
    const items = ids.length ? await all({ type: model.templates.itemType, filter: { field: "template", op: "in", value: ids }, sort: [{ field: "order" }] }) : [];
    return {
      templates: templates.records.map((t) => ({
        id: t.id,
        ...t.fields,
        items: items.filter((i) => (i.fields.template as { id?: number } | null)?.id === t.id).map((i) => ({ id: i.id, ...i.fields })),
      })),
    };
  }
  if (sub === "log" || sub === "time") {
    const model = ((await api.call("GET", "/api/ui-settings")) as { settings: { "tasks.model": TaskModelView | null } }).settings["tasks.model"];
    const tl = model?.timeLogs;
    if (!model || !tl) throw new CliError(EXIT.invalid, "time logs are off: set tasks.model with timeLogs (ADR-0059)");
    if (sub === "time") {
      const ids = parse(more, {}).positionals.map((x) => int(x, "TASK"));
      if (!ids.length) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
      if (ids.length > 5000) throw new CliError(EXIT.usage, "at most 5000 tasks at once");
      const r = (await api.call("POST", "/api/aggregate", {
        type: tl.type,
        filter: { field: tl.task, op: "in", value: ids.map((id) => ({ type: model.type, id })) },
        aggregates: [{ field: tl.duration, op: "sum" }],
        groupBy: [{ field: tl.task }],
        limit: ids.length,
      })) as { groups: Array<{ by: Array<{ id: number } | null>; values: Record<string, number | null> }>; truncated?: boolean };
      if (r.truncated) throw new CliError(EXIT.invalid, "the totals were cut short; ask for fewer tasks");
      const total = new Map(r.groups.map((g) => [g.by[0]?.id, Object.values(g.values)[0] ?? 0]));
      return { tasks: ids.map((id) => ({ id, [tl.duration]: total.get(id) ?? 0 })) };
    }
    const { values, positionals } = parse(more, { date: { type: "string" }, note: { type: "string" } });
    const [taskText, durationText] = need(positionals, 2, usage);
    const taskId = int(taskText!, "TASK");
    const seconds = parseDuration(durationText!);
    const task = (await api.call("GET", `/api/records/${model.type}/${taskId}`)) as { projectId: number | null };
    if (values.note !== undefined && !tl.description) throw new CliError(EXIT.invalid, "--note needs tasks.model.timeLogs.description");
    const fields: Record<string, unknown> = {
      ...(task.projectId !== null ? { project: { type: "project", id: task.projectId } } : {}),
      [tl.task]: { type: model.type, id: taskId },
      [tl.duration]: seconds,
      // The person is left to the field's default ({ me } in the starter), so a role that may not set it still logs.
      ...(values.date !== undefined ? { [tl.date]: values.date } : {}),
      ...(values.note !== undefined ? { [tl.description!]: values.note } : {}),
    };
    return api.call("POST", "/api/batch", { ops: [{ op: "create", type: tl.type, fields }] });
  }
  if (sub === "schedule") {
    const { values, positionals } = parse(more, { start: { type: "string" }, end: { type: "string" }, pauses: { type: "string" }, shift: { type: "boolean" }, push: { type: "boolean" }, "working-days": { type: "boolean" }, version: { type: "string" } });
    const [idText] = need(positionals, 1, usage);
    const id = int(idText!, "ID");
    if (values.start === undefined && values.end === undefined && values.pauses === undefined) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
    let pauses: unknown;
    if (values.pauses !== undefined) {
      try {
        pauses = values.pauses === "none" ? null : JSON.parse(values.pauses);
      } catch {
        throw new CliError(EXIT.usage, '--pauses expects JSON like [{"from":"2027-01-06","to":"2027-01-07"}], or none');
      }
    }
    let version = values.version !== undefined ? int(values.version, "--version") : undefined;
    if (version === undefined) {
      // The current version: read the task through the task type the model names.
      const model = ((await api.call("GET", "/api/ui-settings")) as { settings: { "tasks.model": { type: string } | null } }).settings["tasks.model"];
      if (!model) throw new CliError(EXIT.invalid, "scheduling is off: set tasks.model with start and end (ADR-0059)");
      version = ((await api.call("GET", `/api/records/${model.type}/${id}`)) as { version: number }).version;
    }
    const date = (v: string) => (v === "none" ? null : v);
    return api.call("POST", "/api/tasks/schedule", {
      id,
      version,
      ...(values.start !== undefined ? { start: date(values.start) } : {}),
      ...(values.end !== undefined ? { end: date(values.end) } : {}),
      ...(values.pauses !== undefined ? { pauses } : {}),
      ...(values.push ? { shift: "push" } : values.shift ? { shift: "dependents" } : {}),
      ...(values["working-days"] ? { days: "working" } : {}),
    });
  }
  if (sub === "move") {
    // Several tasks by the same number of days, as a multi-selection on the Gantt moves them (ADR-0071).
    const { values, positionals } = parse(more, { days: { type: "string" }, shift: { type: "boolean" }, push: { type: "boolean" }, "working-days": { type: "boolean" } });
    const working = values["working-days"] === true;
    const ids = positionals.flatMap((p) => p.split(",")).filter(Boolean).map((x) => int(x, "ID"));
    if (!ids.length || values.days === undefined) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
    if (ids.length > 500) throw new CliError(EXIT.usage, "at most 500 tasks at once");
    const twice = ids.find((id, i) => ids.indexOf(id) !== i);
    if (twice !== undefined) throw new CliError(EXIT.usage, `task ${twice} is named twice`);
    const days = Number(values.days);
    if (!Number.isInteger(days) || days === 0) throw new CliError(EXIT.usage, "--days expects a whole number of days, not 0");
    const ui = ((await api.call("GET", "/api/ui-settings")) as { settings: { "tasks.model": { type: string; start: string | null; end: string | null; pauses?: string | null } | null; "calendar.holidays"?: unknown } }).settings;
    const model = ui["tasks.model"];
    if (!model?.start || !model.end) throw new CliError(EXIT.invalid, "scheduling is off: set tasks.model with start and end (ADR-0059)");
    // Working days skip the studio's holidays, as on the server and the Gantt (ADR-0071 amendment "holidays").
    const holidays = holidaySet(ui["calendar.holidays"]);
    const found = (await api.call("POST", "/api/query", { type: model.type, filter: { field: "id", op: "in", value: ids }, limit: ids.length })) as { records: Array<{ id: number; version: number; fields: Record<string, unknown> }> };
    const byId = new Map(found.records.map((r) => [r.id, r]));
    // A date moves by whole days (working days with --working-days); a date-time by as many 24-hour days.
    const shifted = (v: unknown, id: number) => {
      if (typeof v !== "string") return undefined;
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return working ? addWorkdaysTo(v, days, holidays) : addDays(v, days);
      if (working) throw new CliError(EXIT.invalid, `task ${id}: --working-days needs date fields, not date-times`);
      const t = Date.parse(v);
      if (!Number.isFinite(t)) throw new CliError(EXIT.invalid, `task ${id} has a date that cannot be read: ${v}`);
      return new Date(t + days * 86_400_000).toISOString();
    };
    const moves = ids.map((id) => {
      const r = byId.get(id);
      if (!r) throw new CliError(EXIT.notFound, `task ${id} not found`);
      const s0 = r.fields[model.start!];
      const e0 = r.fields[model.end!];
      // In working days, a task with both dates keeps its working days, segment by segment when it is split: the same
      // dates the server takes its pauses along to (ADR-0071).
      if (working && typeof s0 === "string" && typeof e0 === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s0) && /^\d{4}-\d{2}-\d{2}$/.test(e0) && s0 <= e0) {
        const next = shiftWorkdays({ start: s0, end: e0, pauses: model.pauses ? ((r.fields[model.pauses] as DayRange[] | null | undefined) ?? null) : null }, days, holidays);
        return { id, version: r.version, start: next.start, end: next.end };
      }
      const start = shifted(s0, id);
      const end = shifted(e0, id);
      if (start === undefined && end === undefined) throw new CliError(EXIT.invalid, `task ${id} has no dates to move`);
      return { id, version: r.version, ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) };
    });
    return api.call("POST", "/api/tasks/schedule", { moves, ...(values.push ? { shift: "push" } : values.shift ? { shift: "dependents" } : {}), ...(working ? { days: "working" } : {}) });
  }
  if (sub === "split" || sub === "join") {
    // Split tasks (ADR-0071): the new dates and pauses come from the shared functions the web Gantt uses.
    const { values, positionals } = parse(more, { at: { type: "string" }, days: { type: "string" }, all: { type: "boolean" }, shift: { type: "boolean" } });
    const [idText] = need(positionals, 1, usage);
    const id = int(idText!, "ID");
    if (sub === "split" ? !values.at || values.all : !values.at === !values.all) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
    const model = ((await api.call("GET", "/api/ui-settings")) as { settings: { "tasks.model": { type: string; start: string | null; end: string | null; pauses?: string | null } | null } }).settings["tasks.model"];
    if (!model?.start || !model.end || !model.pauses) throw new CliError(EXIT.invalid, "split tasks are off: set tasks.model with start, end and pauses (ADR-0071)");
    const task = (await api.call("GET", `/api/records/${model.type}/${id}`)) as { version: number; fields: Record<string, unknown> };
    const start = task.fields[model.start];
    const end = task.fields[model.end];
    if (typeof start !== "string" || typeof end !== "string") throw new CliError(EXIT.invalid, "the task needs a start and an end date to be split");
    const now: SplitDates = { start, end, pauses: (task.fields[model.pauses] as DayRange[] | null) ?? null };
    let next: SplitDates | null;
    if (sub === "split") next = splitAt(now, values.at!, values.days !== undefined ? int(values.days, "--days") : 1);
    else if (values.all) next = now.pauses ? joinAll(now) : null;
    else {
      const i = pauseAt(now, values.at!);
      next = i < 0 ? null : joinPause(now, i);
    }
    if (!next) throw new CliError(EXIT.invalid, sub === "split" ? "cannot split there: the day and the day before it must both be work days of the task" : "no pause there to join");
    return api.call("POST", "/api/tasks/schedule", { id, version: task.version, start: next.start, end: next.end, pauses: next.pauses, ...(values.shift ? { shift: "dependents" } : {}) });
  }
  if (sub === "apply-template") {
    const { values, positionals } = parse(more, { ids: { type: "string" }, template: { type: "string" } });
    const [type] = need(positionals, 1, usage);
    if (!values.ids) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
    return api.call("POST", "/api/task-templates/apply", {
      type,
      ids: values.ids.split(",").map((x) => int(x.trim(), "--ids")),
      ...(values.template ? { template: int(values.template, "--template") } : {}),
    });
  }
  throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
}

/** A bucket: a date period name, or a number width. */
function bucketOf(text: string): unknown {
  if (["day", "week", "month", "year"].includes(text)) return text;
  const width = Number(text);
  if (!Number.isFinite(width) || width <= 0) throw new CliError(EXIT.usage, `a bucket is day, week, month, year, or a width above 0, got "${text}"`);
  return { width };
}

async function query(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, {
    filter: { type: "string" },
    sort: { type: "string" },
    limit: { type: "string" },
    all: { type: "boolean" },
    deleted: { type: "boolean" },
    columns: { type: "string" },
    tz: { type: "string" },
  });
  const [type] = need(positionals, 1, "query TYPE");
  const api = await client(io);
  const body: Record<string, unknown> = {
    type,
    ...(values.filter ? { filter: await json(values.filter, io) } : {}),
    ...(values.sort ? { sort: sortOf(values.sort) } : {}),
    ...(values.deleted ? { includeDeleted: true } : {}),
    ...(values.columns ? { columns: await json(values.columns, io) } : {}),
    ...(values.tz ? { timeZone: values.tz } : {}),
    limit: values.limit ? int(values.limit, "--limit") : values.all ? 1000 : 100,
  };
  if (!values.all) return api.call("POST", "/api/query", body);
  const records: unknown[] = [];
  let cursor: string | null = null;
  do {
    const page = (await api.call("POST", "/api/query", { ...body, cursor })) as { records: unknown[]; nextCursor: string | null };
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return { records, nextCursor: null };
}

async function pipeline(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  const { values, positionals } = parse(more, {
    project: { type: "string" },
    effective: { type: "boolean" },
    "expect-version": { type: "string" },
    version: { type: "string" },
    set: { type: "string" },
    none: { type: "boolean" },
    default: { type: "boolean" },
  });
  const project = values.project === undefined ? null : int(values.project, "--project");
  if (sub === "show") {
    if (project === null) return api.call("GET", `/api/pipeline${values.version === undefined ? "" : `?version=${int(values.version, "--version")}`}`);
    return api.call("GET", `/api/pipeline/projects/${project}${values.effective ? "/effective" : ""}`);
  }
  if (sub === "history") return api.call("GET", "/api/pipeline/history");
  if (sub === "pin") {
    if (project === null) throw new CliError(EXIT.usage, "pipeline pin --project ID [--version N|latest]");
    const current = (await api.call("GET", `/api/pipeline/projects/${project}`)) as { version: number | null; override: Record<string, unknown> };
    let base: number | null;
    if (values.version === "latest") base = null;
    else if (values.version !== undefined) base = int(values.version, "--version");
    else base = ((await api.call("GET", "/api/pipeline")) as { version: number | null }).version;
    const override = { ...current.override };
    if (base === null) delete override.base;
    else override.base = base;
    return api.call("PUT", `/api/pipeline/projects/${project}`, { override, expectedVersion: current.version });
  }
  if (sub === "set") {
    const [file] = need(positionals, 1, "pipeline set FILE|- [--project ID]");
    const doc = (await json(file === "-" ? "-" : `@${file}`, io)) as Record<string, unknown>;
    const expected = values["expect-version"] === undefined ? {} : { expectedVersion: values["expect-version"] === "none" ? null : int(values["expect-version"], "--expect-version") };
    if (project === null) return api.call("PUT", "/api/pipeline", { config: doc.config ?? doc, ...expected });
    return api.call("PUT", `/api/pipeline/projects/${project}`, { override: doc.override ?? doc, ...expected });
  }
  if (sub === "plugins") return softwarePlugins(api, project, positionals, values);
  throw new CliError(EXIT.usage, "pipeline show | history | set | pin | plugins");
}

/**
 * Plugins enabled for one program of the studio defaults or of a project's configuration (ADR-0051). A write to a
 * project that has no entry of its own for the program copies the entry it uses first.
 */
async function softwarePlugins(
  api: Awaited<ReturnType<typeof client>>,
  project: number | null,
  positionals: string[],
  values: { set?: string; none?: boolean; default?: boolean },
): Promise<unknown> {
  const usage = "pipeline plugins SOFTWARE [--project ID] [--set A,B | --none | --default]";
  const [software] = need(positionals, 1, usage);
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(software)) throw new CliError(EXIT.usage, `software key "${software}" must be lower case letters, digits, "_"`);
  const writes = [values.set !== undefined, values.none === true, values.default === true].filter(Boolean).length;
  if (writes > 1) throw new CliError(EXIT.usage, `use one of --set, --none, --default; usage: coreline ${usage}`);
  let list: string[] | undefined;
  if (values.set !== undefined) {
    list = [...new Set(values.set.split(",").map((x) => x.trim()).filter(Boolean))];
    if (!list.length) throw new CliError(EXIT.usage, "--set needs plugin keys; use --none to disable every plugin");
  } else if (values.none) list = [];
  const edit = (entry: SoftwareDef): SoftwareDef => {
    const { plugins: _old, ...rest } = entry;
    return list === undefined ? rest : { ...rest, plugins: list };
  };
  const report = (entry: SoftwareDef) => ({
    software,
    project,
    plugins: enabledPlugins(software, entry),
    default: !Array.isArray(entry.plugins),
    available: availablePlugins(software),
  });
  if (project === null) {
    const studio = (await api.call("GET", "/api/pipeline")) as { version: number | null; config: { software?: Record<string, SoftwareDef> } };
    const entry = studio.config.software?.[software];
    if (!entry) throw new CliError(EXIT.notFound, `software "${software}" is not in the studio configuration`);
    if (!writes) return report(entry);
    const config = { ...studio.config, software: { ...studio.config.software, [software]: edit(entry) } };
    const saved = (await api.call("PUT", "/api/pipeline", { config, expectedVersion: studio.version })) as { config: { software: Record<string, SoftwareDef> } };
    return report(saved.config.software[software]!);
  }
  const [own, effective] = (await Promise.all([api.call("GET", `/api/pipeline/projects/${project}`), api.call("GET", `/api/pipeline/projects/${project}/effective`)])) as [
    { version: number | null; override: { software?: Record<string, SoftwareDef | null> } },
    { config: { software?: Record<string, SoftwareDef> } },
  ];
  const entry = effective.config.software?.[software];
  if (!entry) throw new CliError(EXIT.notFound, `project ${project} does not use software "${software}"`);
  if (!writes) return report(entry);
  const override = { ...own.override, software: { ...own.override.software, [software]: edit(own.override.software?.[software] ?? entry) } };
  const saved = (await api.call("PUT", `/api/pipeline/projects/${project}`, { override, expectedVersion: own.version })) as { override: { software: Record<string, SoftwareDef> } };
  return report(saved.override.software[software]!);
}

async function paths(rest: string[], io: Io): Promise<unknown> {
  const api = await client(io);
  if (rest[0] === "parse") {
    const { values, positionals } = parse(rest.slice(1), { project: { type: "string" }, find: { type: "string" } });
    const [path] = need(positionals, 1, "paths parse PATH --project ID [--find TYPE]");
    if (values.project === undefined) throw new CliError(EXIT.usage, "paths parse needs --project ID");
    return api.call("POST", "/api/paths/parse", { path, project: int(values.project, "--project"), ...(values.find ? { find: values.find } : {}) });
  }
  const { values, positionals } = parse(rest, { set: { type: "string", multiple: true }, template: { type: "string", multiple: true }, project: { type: "string" } });
  const [type, id] = need(positionals, 2, "paths TYPE ID [--set key=value...] [--template KEY...]");
  const given: Record<string, unknown> = {};
  for (const pair of values.set ?? []) {
    const i = pair.indexOf("=");
    if (i <= 0) throw new CliError(EXIT.usage, `--set expects key=value, got "${pair}"`);
    given[pair.slice(0, i)] = jsonOrText(pair.slice(i + 1));
  }
  return api.call("POST", "/api/paths/resolve", {
    type,
    id: int(id, "ID"),
    values: given,
    ...(values.template ? { templates: values.template } : {}),
    ...(values.project ? { project: int(values.project, "--project") } : {}),
  });
}

/** `files regenerate`: renditions made again in the worker; prints the job and what was left out (ADR-0072 amendment). */
async function regenerateFiles(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { project: { type: "string" }, before: { type: "string" }, "dry-run": { type: "boolean" } });
  const usage = "files regenerate ID... | --project P | --before DATE [--dry-run]";
  const scoped = values.project !== undefined || values.before !== undefined;
  if (positionals.length ? scoped : !scoped) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  const body = {
    ...(positionals.length ? { files: positionals.map((p) => int(p, "ID")) } : {}),
    ...(values.project !== undefined ? { project: int(values.project, "--project") } : {}),
    ...(values.before !== undefined ? { before: values.before } : {}),
    ...(values["dry-run"] ? { dryRun: true } : {}),
  };
  return (await client(io)).call("POST", "/api/files/regenerate", body);
}

async function storage(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, {
    to: { type: "string" },
    from: { type: "string" },
    limit: { type: "string" },
    "client-id": { type: "string" },
    "client-secret": { type: "string" },
    "auth-url": { type: "string" },
    "token-url": { type: "string" },
    "api-base": { type: "string" },
    "folder-name": { type: "string" },
  });
  const [sub, ...more] = positionals;
  if (sub === "gdrive-auth") {
    if (!values["client-id"] || !values["client-secret"]) throw new CliError(EXIT.usage, "storage gdrive-auth needs --client-id and --client-secret");
    return googleRefreshToken(io, {
      clientId: values["client-id"],
      clientSecret: values["client-secret"],
      authUrl: values["auth-url"] ?? "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: values["token-url"] ?? "https://oauth2.googleapis.com/token",
      apiBase: values["api-base"] ?? "https://www.googleapis.com",
      folderName: values["folder-name"] ?? "Coreline files",
    });
  }
  const api = await client(io);
  switch (sub) {
    case undefined:
    case "status":
      return api.call("GET", "/api/admin/storage");
    case "check": {
      const [name] = need(more, 1, "storage check NAME");
      return api.call("POST", "/api/admin/storage/check", { storage: name });
    }
    case "move": {
      if (!values.to) throw new CliError(EXIT.usage, "storage move needs --to NAME");
      return api.call("POST", "/api/admin/storage/move", {
        to: values.to,
        ...(values.from ? { from: values.from } : {}),
        ...(values.limit ? { limit: int(values.limit, "--limit") } : {}),
      });
    }
    default:
      throw new CliError(EXIT.usage, "storage status | check | move | gdrive-auth");
  }
}

/**
 * Google's flow for desktop apps: a one-off local web page receives the sign-in result, which is exchanged for a
 * refresh token. The browser link goes to stderr, so stdout stays JSON.
 */
async function googleRefreshToken(
  io: Io,
  o: { clientId: string; clientSecret: string; authUrl: string; tokenUrl: string; apiBase: string; folderName: string },
): Promise<unknown> {
  let finish: (v: { code?: string; error?: string }) => void = () => {};
  const result = new Promise<{ code?: string; error?: string }>((r) => (finish = r));
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const code = u.searchParams.get("code");
    const error = u.searchParams.get("error");
    if (!code && !error) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(code ? "Coreline: done, you can close this tab." : `Coreline: ${error}`);
    finish(code ? { code } : { error: error ?? "unknown" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const auth = new URL(o.authUrl);
    auth.search = new URLSearchParams({
      client_id: o.clientId,
      redirect_uri: redirect,
      response_type: "code",
      // drive.file: only files this app created, not the rest of the Drive.
      scope: "https://www.googleapis.com/auth/drive.file",
      access_type: "offline",
      prompt: "consent",
    }).toString();
    io.err(`Open this link in a browser on this computer and allow access:\n${auth}\n`);
    const got = await Promise.race([result, io.interrupted?.then((): { code?: string; error?: string } => ({ error: "interrupted" })) ?? new Promise<never>(() => {})]);
    if (!got.code) throw new CliError(EXIT.server, `Google sign-in failed: ${got.error}`);
    const res = await fetch(o.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: got.code, client_id: o.clientId, client_secret: o.clientSecret, redirect_uri: redirect }),
    });
    const body = (await res.json().catch(() => ({}))) as { refresh_token?: string; access_token?: string; error?: string; error_description?: string };
    if (!res.ok || !body.refresh_token) throw new CliError(EXIT.server, `Google token exchange failed: ${body.error_description ?? body.error ?? `HTTP ${res.status}`}`);
    // With the drive.file scope the app sees only what it created, so it makes its own folder.
    const folder = await fetch(new URL("/drive/v3/files?fields=id", o.apiBase), {
      method: "POST",
      headers: { authorization: `Bearer ${body.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: o.folderName, mimeType: "application/vnd.google-apps.folder" }),
    });
    const created = (await folder.json().catch(() => ({}))) as { id?: string };
    if (!folder.ok || !created.id) throw new CliError(EXIT.server, `could not create the Google Drive folder: HTTP ${folder.status}`);
    return {
      refreshToken: body.refresh_token,
      folderId: created.id,
      next: "Put them in GDRIVE_REFRESH_TOKEN and GDRIVE_FOLDER_ID in .env (never commit .env), with GDRIVE_CLIENT_ID and GDRIVE_CLIENT_SECRET.",
    };
  } finally {
    server.close();
  }
}

async function notifications(rest: string[], io: Io): Promise<unknown> {
  const api = await client(io);
  const { values, positionals } = parse(rest, {
    unread: { type: "boolean" },
    all: { type: "boolean" },
    limit: { type: "string" },
    before: { type: "string" },
    json: { type: "string" },
    reason: { type: "string" },
  });
  const [sub, ...more] = positionals;
  switch (sub) {
    case undefined: {
      const q = new URLSearchParams();
      if (values.unread) q.set("unread", "true");
      // The server checks the value (400 for an unknown one); an empty one is refused here, not read as "all".
      if (values.reason !== undefined) {
        if (!values.reason) throw new CliError(EXIT.usage, "--reason is mention, direct or following");
        q.set("reason", values.reason);
      }
      if (values.limit) q.set("limit", String(int(values.limit, "--limit")));
      if (values.before) q.set("before", String(int(values.before, "--before")));
      return api.call("GET", `/api/notifications${q.size ? `?${q}` : ""}`);
    }
    case "unread":
      if (values.reason !== undefined) throw new CliError(EXIT.usage, "--reason goes with the list: coreline notifications --reason KIND");
      return api.call("GET", "/api/notifications/unread");
    case "read": {
      if (values.all) return api.call("POST", "/api/notifications/read", { all: true });
      const [list] = need(more, 1, "notifications read (ID,ID... | --all)");
      return api.call("POST", "/api/notifications/read", { ids: list.split(",").map((x) => int(x.trim(), "ID")) });
    }
    case "mute": {
      const [list] = need(more, 1, "notifications mute KEY,KEY...|none");
      return api.call("PUT", "/api/me/notification-mutes", { muted: list === "none" ? [] : list.split(",").map((x) => x.trim()).filter(Boolean) });
    }
    case "rules":
      return api.call("GET", "/api/notification-rules");
    case "rule-set": {
      const [key] = need(more, 1, "notifications rule-set KEY --json JSON|@FILE");
      if (!values.json) throw new CliError(EXIT.usage, "notifications rule-set needs --json");
      return api.call("PUT", `/api/notification-rules/${key}`, await json(values.json, io));
    }
    case "rule-recipients": {
      const [key, id] = need(more, 2, "notifications rule-recipients KEY RECORD_ID");
      return api.call("GET", `/api/notification-rules/${key}/recipients?id=${int(id, "RECORD_ID")}`);
    }
    case "rule-delete": {
      const [key] = need(more, 1, "notifications rule-delete KEY");
      await api.call("DELETE", `/api/notification-rules/${key}`);
      return { deleted: key };
    }
    case "import-rules": {
      const [file] = need(more, 1, "notifications import-rules FILE");
      const doc = (await json(file === "-" ? "-" : `@${file}`, io)) as { rules?: Record<string, unknown> };
      if (!doc.rules || typeof doc.rules !== "object") throw new CliError(EXIT.usage, 'the file needs { "rules": { KEY: rule } }');
      const saved: string[] = [];
      for (const [key, rule] of Object.entries(doc.rules)) {
        await api.call("PUT", `/api/notification-rules/${key}`, rule);
        saved.push(key);
      }
      return { saved };
    }
    default:
      throw new CliError(EXIT.usage, "notifications [--unread] | unread | read | mute | rules | rule-set | rule-recipients | rule-delete | import-rules");
  }
}

/** Commands to the person's Coreline Deck through the server (ADR-0050). */
async function deck(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  if (sub === "release") return deckRelease(more, io);
  if (sub === "channels") {
    positional(more, 0, "deck channels");
    return (await client(io)).call("GET", "/api/admin/deck/assignments");
  }
  if (sub === "channel") return deckChannel(more, io);
  const { values, positionals } = parse(more, { program: { type: "string" }, version: { type: "string" }, device: { type: "string" }, entity: { type: "boolean" } });
  const usage = "deck launch TYPE ID [--program KEY] [--version V] [--device ID] [--entity] | deck context TYPE ID [--device ID] | deck release publish|list|rollback|promote | deck channels | deck channel set|clear";
  if (sub !== "launch" && sub !== "context") throw new CliError(EXIT.usage, usage);
  const [type, id] = need(positionals, 2, usage);
  if (sub === "context" && (values.program !== undefined || values.version !== undefined || values.entity)) throw new CliError(EXIT.usage, "deck context takes no --program, --version or --entity");
  const ref = { type: type!, id: int(id, "ID") };
  const args = {
    ...(values.entity ? { entity: ref } : { task: ref }),
    ...(values.program !== undefined ? { program: values.program } : {}),
    ...(values.version !== undefined ? { version: values.version } : {}),
  };
  const api = await client(io);
  return api.call("POST", "/api/me/decks/commands", { kind: sub === "launch" ? "launch" : "set_context", args, ...(values.device ? { device: values.device } : {}) });
}

/** Puts a person or a workstation on an update channel, or back on the studio channel (ADR-0056). */
async function deckChannel(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage = "deck channel set CHANNEL --user LOGIN|ID | --device ID | deck channel clear --user LOGIN|ID | --device ID";
  const { values, positionals } = parse(more, { user: { type: "string" }, device: { type: "string" } });
  if (sub !== "set" && sub !== "clear") throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  let channel: string | null = null;
  if (sub === "set") channel = need(positionals, 1, usage)[0];
  else if (positionals.length) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  if ((values.user === undefined) === (values.device === undefined)) throw new CliError(EXIT.usage, "give either --user or --device");
  const api = await client(io);
  const target = values.user !== undefined ? { user: await actorId(api, values.user) } : { device: values.device! };
  return api.call("PUT", "/api/admin/deck/assignments", { ...target, channel });
}

/** Files a Deck release may carry (ADR-0053); other files in a build folder are left out. */
export const DECK_RELEASE_FILE = /^(latest(-mac|-linux(-arm64)?)?\.yml|.+\.(exe|dmg|zip|AppImage|deb|rpm)(\.blockmap)?)$/i;

async function deckRelease(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage =
    "deck release publish DIR|FILE... [--channel stable] [--version V] [--notes TEXT] [--no-publish] [--mandatory] | deck release list | deck release rollback VERSION [--channel stable] | deck release promote VERSION [--from beta] [--to stable] [--mandatory]";
  switch (sub) {
    case "list":
      positional(more, 0, usage);
      return (await client(io)).call("GET", "/api/admin/deck/releases");
    case "rollback": {
      const { values, positionals } = parse(more, { channel: { type: "string" } });
      const [version] = need(positionals, 1, usage);
      const api = await client(io);
      const channel = values.channel ?? "stable";
      const { releases } = (await api.call("GET", "/api/admin/deck/releases")) as { releases: Array<{ version: string }> };
      if (!releases.some((r) => r.version === version)) throw new CliError(EXIT.notFound, `release ${version} is not on the server (deck release list shows the kept ones)`);
      return api.call("PUT", `/api/admin/deck/channels/${enc(channel)}`, { version });
    }
    case "promote": {
      // The release a beta channel serves goes to the rest of the studio: one journaled publish (ADR-0056).
      const { values, positionals } = parse(more, { from: { type: "string" }, to: { type: "string" }, mandatory: { type: "boolean" } });
      const [version] = need(positionals, 1, usage);
      const from = values.from ?? "beta";
      const to = values.to ?? "stable";
      if (from === to) throw new CliError(EXIT.usage, "--from and --to must differ");
      const api = await client(io);
      const { releases } = (await api.call("GET", "/api/admin/deck/releases")) as { releases: Array<{ version: string; channels: string[] }> };
      const release = releases.find((r) => r.version === version);
      if (!release) throw new CliError(EXIT.notFound, `release ${version} is not on the server (deck release list shows the kept ones)`);
      if (!release.channels.includes(from)) throw new CliError(EXIT.invalid, `release ${version} is not what ${from} serves; publish it there first, or use --from`);
      return api.call("PUT", `/api/admin/deck/channels/${enc(to)}`, { version, ...(values.mandatory ? { mandatory: true } : {}) });
    }
    case "publish": {
      const { values, positionals } = parse(more, {
        channel: { type: "string" },
        version: { type: "string" },
        notes: { type: "string" },
        "no-publish": { type: "boolean" },
        mandatory: { type: "boolean" },
      });
      if (positionals.length === 0) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
      if (values["no-publish"] && values.channel !== undefined) throw new CliError(EXIT.usage, "--no-publish and --channel do not go together");
      if (values["no-publish"] && values.mandatory) throw new CliError(EXIT.usage, "--no-publish and --mandatory do not go together");
      const paths = await releaseFiles(positionals);
      const api = await client(io);
      // Fails fast, before any upload, for someone who is not an administrator or a server without Deck releases.
      await api.call("GET", "/api/admin/deck/releases");
      const files: number[] = [];
      for (const path of paths) {
        files.push((await uploadPath(api, path, path.toLowerCase().endsWith(".yml") ? "text/yaml" : "application/octet-stream")).id);
      }
      return api.call("POST", "/api/admin/deck/releases", {
        files,
        ...(values.version !== undefined ? { version: values.version } : {}),
        ...(values.notes !== undefined ? { notes: values.notes } : {}),
        ...(values["no-publish"] ? {} : { channel: values.channel ?? "stable" }),
        ...(values.mandatory ? { mandatory: true } : {}),
      });
    }
    default:
      throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  }
}

/** The release files named: folders are searched (one level, as electron-builder writes them), files are taken as given. */
async function releaseFiles(args: string[]): Promise<string[]> {
  const { readdir, stat } = await import("node:fs/promises");
  const { basename, join } = await import("node:path");
  const out: string[] = [];
  for (const arg of args) {
    let info;
    try {
      info = await stat(arg);
    } catch {
      throw new CliError(EXIT.usage, `${arg} does not exist`);
    }
    if (info.isDirectory()) {
      // CI artifacts land in one folder per OS (deck-windows, deck-macos, deck-linux): look one level down too.
      for (const entry of await readdir(arg, { withFileTypes: true })) {
        if (entry.isFile() && DECK_RELEASE_FILE.test(entry.name)) out.push(join(arg, entry.name));
        else if (entry.isDirectory())
          for (const inner of await readdir(join(arg, entry.name), { withFileTypes: true })) if (inner.isFile() && DECK_RELEASE_FILE.test(inner.name)) out.push(join(arg, entry.name, inner.name));
      }
    } else if (DECK_RELEASE_FILE.test(basename(arg))) out.push(arg);
    else throw new CliError(EXIT.usage, `${arg} is not a Deck installer, update payload, blockmap, or latest*.yml`);
  }
  if (out.length === 0) throw new CliError(EXIT.usage, "no Deck release files found (installers, latest*.yml, blockmaps)");
  const names = out.map((p) => basename(p));
  const twice = names.filter((n, i) => names.indexOf(n) !== i);
  if (twice.length) throw new CliError(EXIT.usage, `the same file name appears twice: ${[...new Set(twice)].join(", ")}`);
  return out;
}

async function projects(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  const { values, positionals } = parse(more, {
    roles: { type: "string" },
    from: { type: "string" },
    members: { type: "boolean" },
    views: { type: "boolean" },
    overview: { type: "boolean" },
    "task-templates": { type: "boolean" },
    set: { type: "string", multiple: true },
  });
  // What a copy takes besides the pipeline and type and field switches (ADR-0022, ADR-0063).
  const copy = { members: values.members ?? false, views: values.views ?? false, overview: values.overview ?? false, taskTemplates: values["task-templates"] ?? false };
  switch (sub) {
    case "mine":
      return api.call("GET", "/api/me/projects");
    case "members": {
      const [id] = need(positionals, 1, "projects members PROJECT_ID");
      return api.call("GET", `/api/projects/${int(id, "PROJECT_ID")}/members`);
    }
    case "add-member": {
      const [id, user] = need(positionals, 2, "projects add-member PROJECT_ID USER_ID [--roles r1,r2]");
      const body = values.roles !== undefined ? { roles: values.roles.split(",").map((r) => r.trim()).filter(Boolean) } : {};
      return api.call("PUT", `/api/projects/${int(id, "PROJECT_ID")}/members/${int(user, "USER_ID")}`, body);
    }
    case "remove-member": {
      const [id, user] = need(positionals, 2, "projects remove-member PROJECT_ID USER_ID");
      await api.call("DELETE", `/api/projects/${int(id, "PROJECT_ID")}/members/${int(user, "USER_ID")}`);
      return { removed: { project: Number(id), user: Number(user) } };
    }
    case "copy-settings": {
      const [id] = need(positionals, 1, "projects copy-settings PROJECT_ID --from PROJECT_ID [--members] [--views] [--overview] [--task-templates]");
      if (!values.from) throw new CliError(EXIT.usage, "projects copy-settings needs --from");
      return api.call("POST", `/api/projects/${int(id, "PROJECT_ID")}/copy-settings`, { from: int(values.from, "--from"), ...copy });
    }
    case "new": {
      if (!values.from) throw new CliError(EXIT.usage, "projects new needs --from PROJECT_ID (the template)");
      const fields: Record<string, unknown> = {};
      for (const pair of values.set ?? []) {
        const i = pair.indexOf("=");
        if (i <= 0) throw new CliError(EXIT.usage, `--set expects key=value, got "${pair}"`);
        fields[pair.slice(0, i)] = jsonOrText(pair.slice(i + 1));
      }
      return api.call("POST", "/api/projects/from-template", { from: int(values.from, "--from"), fields, ...copy });
    }
    default:
      throw new CliError(EXIT.usage, "projects mine | members | add-member | remove-member | copy-settings | new");
  }
}

async function views(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  const { values, positionals } = parse(more, {
    project: { type: "string" },
    name: { type: "string" },
    shared: { type: "string" },
    definition: { type: "string" },
    version: { type: "string" },
    view: { type: "string" },
    role: { type: "string" },
    user: { type: "string" },
    limit: { type: "string" },
    cursor: { type: "string" },
  });
  switch (sub) {
    case "default":
      return viewDefaults(api, positionals, values);
    case "list": {
      const [type] = need(positionals, 1, "views list TYPE [--project ID]");
      return api.call("GET", `/api/views?type=${type}${values.project ? `&project=${int(values.project, "--project")}` : ""}`);
    }
    case "show": {
      const [id] = need(positionals, 1, "views show ID");
      return api.call("GET", `/api/views/${int(id, "ID")}`);
    }
    case "rows": {
      // A dashboard grid widget's read (ADR-0074): the view's columns and one page of its rows, as you may see them.
      const [id] = need(positionals, 1, "views rows ID [--project ID] [--limit N] [--cursor C]");
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return api.call("POST", "/api/view", {
        view: int(id, "ID"),
        ...(values.project ? { project: int(values.project, "--project") } : {}),
        ...(values.limit ? { limit: int(values.limit, "--limit") } : {}),
        ...(values.cursor ? { cursor: values.cursor } : {}),
        ...(timeZone ? { timeZone } : {}),
      });
    }
    case "create": {
      const [type] = need(positionals, 1, "views create TYPE --name N [--project ID] [--shared true|false] --definition JSON|@FILE");
      if (!values.name) throw new CliError(EXIT.usage, "views create needs --name");
      return api.call("POST", "/api/views", {
        entityType: type,
        name: values.name,
        ...(values.project ? { project: int(values.project, "--project") } : {}),
        ...(values.shared ? { shared: bool(values.shared, "--shared") } : {}),
        definition: values.definition ? await json(values.definition, io) : {},
      });
    }
    case "update": {
      const [id] = need(positionals, 1, "views update ID [--name N] [--shared true|false] [--project ID|none] [--definition JSON] [--version N]");
      const body: Record<string, unknown> = {};
      if (values.name) body.name = values.name;
      if (values.shared) body.shared = bool(values.shared, "--shared");
      if (values.project) body.project = values.project === "none" ? null : int(values.project, "--project");
      if (values.definition) body.definition = await json(values.definition, io);
      if (values.version) body.version = int(values.version, "--version");
      return api.call("PATCH", `/api/views/${int(id, "ID")}`, body);
    }
    case "delete": {
      const [id] = need(positionals, 1, "views delete ID");
      await api.call("DELETE", `/api/views/${int(id, "ID")}`);
      return { deleted: Number(id) };
    }
    default:
      throw new CliError(EXIT.usage, "views list | show | rows | create | update | delete | default");
  }
}

/** Default views per project and role (ADR-0065): `views default list|set|clear|check TYPE ...`. */
async function viewDefaults(
  api: Awaited<ReturnType<typeof client>>,
  positionals: string[],
  values: { project?: string; view?: string; role?: string; user?: string },
): Promise<unknown> {
  const [action, type] = positionals;
  const usage = "views default list|set|clear|check TYPE [--project ID] [--role KEY] [--view ID] [--user ID]";
  if (!action || !type) throw new CliError(EXIT.usage, usage);
  const project = values.project ? int(values.project, "--project") : null;
  const at = `type=${enc(type)}${project === null ? "" : `&project=${project}`}`;
  switch (action) {
    case "list":
      return api.call("GET", `/api/view-defaults?${at}`);
    case "set":
    case "clear": {
      if (action === "set" && !values.view) throw new CliError(EXIT.usage, "views default set needs --view ID");
      const view = action === "set" ? int(values.view!, "--view") : null;
      return api.call("PUT", "/api/view-defaults", { entityType: type, project, role: values.role ?? null, view });
    }
    case "check":
      if (!values.user) throw new CliError(EXIT.usage, "views default check needs --user ID");
      return api.call("GET", `/api/view-defaults/check?${at}&user=${int(values.user, "--user")}`);
    default:
      throw new CliError(EXIT.usage, usage);
  }
}

/** Record page and create form layouts per project and role (ADR-0069). */
async function layouts(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { project: { type: "string" }, kind: { type: "string" }, layout: { type: "string" }, role: { type: "string" }, user: { type: "string" } });
  const [action, type] = positionals;
  const usage = "layouts get|list|set|clear|check TYPE [--kind page|form] [--layout JSON|@FILE] [--project ID] [--role KEY] [--user ID]";
  if (!action || !type) throw new CliError(EXIT.usage, usage);
  const project = values.project ? int(values.project, "--project") : null;
  const at = `type=${enc(type)}${project === null ? "" : `&project=${project}`}`;
  const kind = () => {
    if (values.kind !== "page" && values.kind !== "form") throw new CliError(EXIT.usage, `layouts ${action} needs --kind page or --kind form`);
    return values.kind;
  };
  switch (action) {
    case "get":
      return (await client(io)).call("GET", `/api/record-layout?${at}`);
    case "list":
      return (await client(io)).call("GET", `/api/record-layouts?${at}`);
    case "set":
    case "clear": {
      const k = kind();
      if (action === "set" && !values.layout) throw new CliError(EXIT.usage, "layouts set needs --layout JSON|@FILE");
      const layout = action === "set" ? await json(values.layout!, io) : null;
      return (await client(io)).call("PUT", "/api/record-layouts", { entityType: type, kind: k, project, role: values.role ?? null, layout });
    }
    case "check":
      if (!values.user) throw new CliError(EXIT.usage, "layouts check needs --user ID");
      return (await client(io)).call("GET", `/api/record-layouts/check?${at}&user=${int(values.user, "--user")}`);
    default:
      throw new CliError(EXIT.usage, usage);
  }
}

/** Activity feed rules (ADR-0079): show them, set or reset one type's rule, studio-wide or for a project. */
async function feeds(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { type: { type: "string" }, project: { type: "string" }, rule: { type: "string" } });
  const [action, type] = positionals;
  const usage = "feeds show [--type T] [--project ID] | feeds set TYPE --rule JSON|@FILE [--project ID] | feeds reset TYPE [--project ID]";
  const project = values.project ? int(values.project, "--project") : null;
  switch (action) {
    case "show": {
      const all = (await (await client(io)).call("GET", "/api/activity/feeds")) as {
        feeds: { types: Record<string, unknown>; projects: Record<string, Record<string, unknown>> };
        defaultRule: unknown;
        noteType: string;
        noise: Record<string, string[]>;
      };
      if (!values.type && project === null) return all;
      const studio = all.feeds.types;
      const own = project === null ? {} : (all.feeds.projects[String(project)] ?? {});
      const keys = values.type ? [values.type] : [...new Set([...Object.keys(studio), ...Object.keys(own)])];
      // Each type's rule as it applies, and where it comes from.
      return Object.fromEntries(
        keys.map((k) => [k, own[k] ? { from: "project", rule: own[k] } : studio[k] ? { from: "studio", rule: studio[k] } : { from: "default", rule: all.defaultRule }]),
      );
    }
    case "set":
    case "reset": {
      if (!type) throw new CliError(EXIT.usage, usage);
      if (action === "set" && !values.rule) throw new CliError(EXIT.usage, "feeds set needs --rule JSON|@FILE");
      const rule = action === "set" ? await json(values.rule!, io) : null;
      return (await client(io)).call("PUT", `/api/activity/feeds/${enc(type)}`, { rule, ...(project === null ? {} : { project }) });
    }
    default:
      throw new CliError(EXIT.usage, usage);
  }
}

/** The Trash (ADR-0076): list it, move records to it, restore them. */
async function trash(rest: string[], io: Io, print: (v: unknown) => void): Promise<unknown> {
  const [action, ...more] = rest;
  const usage = "trash list [--type T] [--project ID] [--limit N] [--all] | trash put TYPE --ids 1,2 [--expect N] | trash restore TYPE --ids 1,2 [--expect N] | trash purge TYPE --ids 1,2 --yes";
  const api = await client(io);
  switch (action) {
    case "list": {
      const { values } = parse(more, { type: { type: "string" }, project: { type: "string" }, limit: { type: "string" }, all: { type: "boolean" } });
      const q = new URLSearchParams();
      if (values.type) q.set("type", values.type);
      if (values.project) q.set("project", String(int(values.project, "--project")));
      if (values.limit) q.set("limit", String(int(values.limit, "--limit")));
      if (!values.all) return api.call("GET", `/api/trash?${q}`);
      // --all: every page, one entry per line (JSON lines), so a long Trash streams.
      let cursor: string | null = null;
      do {
        if (cursor) q.set("cursor", cursor);
        const page = (await api.call("GET", `/api/trash?${q}`)) as { entries: unknown[]; nextCursor: string | null };
        for (const e of page.entries) print(e);
        cursor = page.nextCursor;
      } while (cursor);
      return undefined;
    }
    case "put":
    case "restore": {
      const { values, positionals } = parse(more, { ids: { type: "string" }, expect: { type: "string" } });
      const [type] = need(positionals, 1, `trash ${action} TYPE --ids 1,2 [--expect N]`);
      if (!values.ids) throw new CliError(EXIT.usage, `trash ${action} needs --ids 1,2,3`);
      const body: Record<string, unknown> = { type, ids: values.ids.split(",").map((x) => int(x.trim(), "--ids")) };
      if (values.expect !== undefined) body.expectedCount = int(values.expect, "--expect");
      return api.call("POST", action === "put" ? "/api/bulk/delete" : "/api/bulk/restore", body);
    }
    case "purge": {
      const { values, positionals } = parse(more, { ids: { type: "string" }, yes: { type: "boolean" } });
      const [type] = need(positionals, 1, "trash purge TYPE --ids 1,2 --yes");
      if (!values.ids) throw new CliError(EXIT.usage, "trash purge needs --ids 1,2,3");
      // It cannot be undone: the flag says so on purpose.
      if (!values.yes) throw new CliError(EXIT.usage, "trash purge deletes records for good and cannot be undone; add --yes to go ahead");
      const items = values.ids.split(",").map((x) => ({ type, id: int(x.trim(), "--ids") }));
      return api.call("POST", "/api/trash/purge", { items });
    }
    default:
      throw new CliError(EXIT.usage, usage);
  }
}

/** Copies of records (stage p27): one transaction, the copies' ids in the order given. */
/** Automation rules (ADR-0087): administrators only, enforced by the server. */
async function automation(rest: string[], io: Io): Promise<unknown> {
  const usage = "automation list | show KEY | runs [KEY] [--errors] [--limit N] | create --file RULE.json | update KEY --file RULE.json | enable KEY | disable KEY | delete KEY | order KEY... | test (KEY | --file RULE.json) --id N | from-rollup TYPE FIELD [--dry-run] | import FILE [--dry-run] [--disabled]";
  const [sub, ...more] = rest;
  const { values, positionals } = parse(more, { file: { type: "string" }, id: { type: "string" }, errors: { type: "boolean" }, limit: { type: "string" }, "dry-run": { type: "boolean" }, disabled: { type: "boolean" } });
  const api = await client(io);
  const file = async () => {
    if (!values.file) throw new CliError(EXIT.usage, `automation ${sub} needs --file RULE.json (or --file - for stdin)`);
    return (await json(values.file === "-" ? "-" : `@${values.file}`, io)) as Record<string, unknown>;
  };
  const key = () => need(positionals, 1, usage)[0]!;
  const current = async (k: string) => ((await api.call("GET", `/api/automation/rules/${encodeURIComponent(k)}`)) as { rule: { version: number } }).rule;
  switch (sub) {
    case "list":
      return api.call("GET", "/api/automation/rules");
    case "show":
      return api.call("GET", `/api/automation/rules/${encodeURIComponent(key())}`);
    case "runs": {
      const q = new URLSearchParams();
      if (positionals[0]) q.set("rule", positionals[0]);
      if (values.errors) q.set("outcome", "error");
      if (values.limit) q.set("limit", String(int(values.limit, "--limit")));
      return api.call("GET", `/api/automation/runs${q.size ? `?${q}` : ""}`);
    }
    case "create": {
      const body = await file();
      return formulaPointers(body.definition, api.call("POST", "/api/automation/rules", body));
    }
    case "update": {
      const k = key();
      const { key: _k, position: _p, ...body } = await file();
      return formulaPointers(body.definition, api.call("PATCH", `/api/automation/rules/${encodeURIComponent(k)}`, { ...body, version: (await current(k)).version }));
    }
    case "enable":
    case "disable": {
      const k = key();
      return api.call("PATCH", `/api/automation/rules/${encodeURIComponent(k)}`, { version: (await current(k)).version, enabled: sub === "enable" });
    }
    case "delete":
      return api.call("DELETE", `/api/automation/rules/${encodeURIComponent(key())}`);
    case "order":
      if (!positionals.length) throw new CliError(EXIT.usage, "automation order KEY...");
      return api.call("PUT", "/api/automation/order", { keys: positionals });
    case "test": {
      if (!values.id) throw new CliError(EXIT.usage, "automation test needs --id N (the record to test on)");
      const id = int(values.id, "--id");
      if (values.file) {
        const r = await file();
        return formulaPointers(r.definition, api.call("POST", "/api/automation/test", { id, ...(positionals[0] ? { key: positionals[0] } : {}), rule: { type: r.type, definition: r.definition, ...(r.name ? { name: r.name } : {}), ...(r.key ? { key: r.key } : {}) } }));
      }
      return api.call("POST", "/api/automation/test", { id, key: key() });
    }
    case "from-rollup": {
      const [type, field] = need(positionals, 2, "automation from-rollup TYPE FIELD [--dry-run]");
      return api.call("POST", "/api/automation/from-rollup", { type, field, ...(values["dry-run"] ? { dryRun: true } : {}) });
    }
    case "import": {
      const [path] = need(positionals, 1, "automation import FILE [--dry-run] [--disabled]");
      const doc = (await json(path === "-" ? "-" : `@${path}`, io)) as { format?: unknown; rules?: unknown } | unknown[];
      const rules = Array.isArray(doc) ? doc : doc && doc.format === "coreline-automation" && Array.isArray(doc.rules) ? doc.rules : null;
      if (!rules) throw new CliError(EXIT.usage, 'automation import FILE: expected { "format": "coreline-automation", "rules": [...] } or an array of rules');
      return api.call("POST", "/api/automation/import", { rules, ...(values["dry-run"] ? { dryRun: true } : {}), ...(values.disabled ? { enabled: false } : {}) });
    }
    default:
      throw new CliError(EXIT.usage, usage);
  }
}

/**
 * A refused rule's formula errors (ADR-0093, step 5) with the formula's line and a caret under the error's place, as
 * `formula check` prints them. The error's `at` is a JSON pointer into the definition, ending in "/formula".
 */
async function formulaPointers<T>(definition: unknown, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (e) {
    // The server's error object: { code, message, details: { errors } }.
    const error = e instanceof CliError ? (e.details as { details?: { errors?: unknown } } | undefined) : undefined;
    const errors = error?.details?.errors;
    if (!(e instanceof CliError) || !Array.isArray(errors)) throw e;
    const withPointers = errors.map((x: { at?: unknown; formula?: { at: number; length: number } }) => {
      if (!x.formula || typeof x.at !== "string") return x;
      let node: unknown = definition;
      for (const part of x.at.split("/").slice(1)) node = node && typeof node === "object" ? (node as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
      if (typeof node !== "string") return x;
      return { ...x, pointer: `${node}\n${" ".repeat(x.formula.at)}${"^".repeat(Math.max(x.formula.length, 1))}` };
    });
    throw new CliError(e.code, e.message, { ...error, details: { ...error!.details, errors: withPointers } });
  }
}

/** Outgoing webhooks (ADR-0091): administrators only. `create` and `rotate-secret` print the secret, the only time it is shown. */
async function webhooks(rest: string[], io: Io): Promise<unknown> {
  const usage =
    "webhooks list | show KEY | create --file HOOK.json | update KEY --file HOOK.json | enable KEY | disable KEY | delete KEY | rotate-secret KEY | test KEY | deliveries KEY [--state S] [--before POS] | delivery ID | redeliver ID";
  const [sub, ...more] = rest;
  const { values, positionals } = parse(more, { file: { type: "string" }, state: { type: "string" }, before: { type: "string" }, limit: { type: "string" } });
  const api = await client(io);
  const file = async () => {
    if (!values.file) throw new CliError(EXIT.usage, `webhooks ${sub} needs --file HOOK.json (or --file - for stdin)`);
    return (await json(values.file === "-" ? "-" : `@${values.file}`, io)) as Record<string, unknown>;
  };
  const key = () => encodeURIComponent(need(positionals, 1, usage)[0]!);
  switch (sub) {
    case "list":
      return api.call("GET", "/api/webhooks");
    case "show":
      return api.call("GET", `/api/webhooks/${key()}`);
    case "create":
      return api.call("POST", "/api/webhooks", await file());
    case "update": {
      const k = key();
      const { key: _k, enabled: _e, ...body } = await file();
      const current = ((await api.call("GET", `/api/webhooks/${k}`)) as { webhook: { version: number } }).webhook;
      return api.call("PATCH", `/api/webhooks/${k}`, { ...body, version: current.version });
    }
    case "enable":
    case "disable":
    case "rotate-secret":
      return api.call("POST", `/api/webhooks/${key()}/${sub}`);
    case "delete":
      return api.call("DELETE", `/api/webhooks/${key()}`);
    // The delivery log, a test send and redelivery (ADR-0091).
    case "test":
      return api.call("POST", `/api/webhooks/${key()}/test`);
    case "deliveries": {
      const k = key();
      const q = new URLSearchParams();
      if (values.state) q.set("state", values.state);
      if (values.before) q.set("before", values.before);
      if (values.limit) q.set("limit", values.limit);
      return api.call("GET", `/api/webhooks/${k}/deliveries${q.size ? `?${q}` : ""}`);
    }
    case "delivery":
      return api.call("GET", `/api/webhooks/deliveries/${key()}`);
    case "redeliver":
      return api.call("POST", `/api/webhooks/deliveries/${key()}/redeliver`);
    default:
      throw new CliError(EXIT.usage, usage);
  }
}

/**
 * Copies of records (stage p27): one transaction, the copies' ids in the order given. `--with TYPE[.LINK]` also copies
 * the records of TYPE linked under them (ADR-0086); the link may be left out when only one of TYPE's links qualifies.
 * `duplicate related TYPE --ids` lists what may be copied with the records, with counts.
 */
async function duplicate(rest: string[], io: Io): Promise<unknown> {
  const usage = "duplicate TYPE --ids 1,2 [--expect N] [--suffix TEXT] [--with TYPE[.LINK]]... [--no-links] [--reset status,dates,people] | duplicate related TYPE --ids 1,2";
  const { values, positionals } = parse(rest, {
    ids: { type: "string" },
    expect: { type: "string" },
    suffix: { type: "string" },
    with: { type: "string", multiple: true },
    "no-links": { type: "boolean" },
    reset: { type: "string" },
  });
  const related = positionals[0] === "related";
  const [type] = need(related ? positionals.slice(1) : positionals, 1, usage);
  if (!values.ids) throw new CliError(EXIT.usage, "duplicate needs --ids 1,2,3");
  const ids = values.ids.split(",").map((x) => int(x.trim(), "--ids"));
  const api = await client(io);
  if (related) return api.call("POST", "/api/bulk/duplicate/related", { type, ids });
  const body: Record<string, unknown> = { type, ids };
  if (values.expect !== undefined) body.expectedCount = int(values.expect, "--expect");
  if (values.suffix !== undefined) body.suffix = values.suffix;
  if (values.with?.length) {
    const named = values.with.map((w) => {
      const [t, link, more] = w.split(".");
      if (!t || more !== undefined || link === "") throw new CliError(EXIT.usage, `--with takes TYPE or TYPE.LINK, not "${w}"`);
      return { type: t, link };
    });
    let pairs: Array<{ type: string; link: string }> = [];
    if (named.some((n) => n.link === undefined)) pairs = ((await api.call("POST", "/api/bulk/duplicate/related", { type, ids })) as { related: Array<{ type: string; link: string }> }).related;
    body.with = named.map((n) => {
      if (n.link !== undefined) return n;
      const links = pairs.filter((p) => p.type === n.type).map((p) => p.link);
      if (links.length === 1) return { type: n.type, link: links[0] };
      if (!links.length) throw new CliError(EXIT.invalid, `no link of "${n.type}" to ${type} records can be copied with them (see duplicate related)`);
      throw new CliError(EXIT.usage, `"${n.type}" links to ${type} records through ${links.join(", ")}: name one, e.g. --with ${n.type}.${links[0]}`);
    });
  }
  if (values["no-links"]) body.keepLinks = false;
  if (values.reset !== undefined) body.reset = values.reset.split(",").map((x) => x.trim()).filter(Boolean);
  return api.call("POST", "/api/bulk/duplicate", body);
}

async function bulk(rest: string[], io: Io): Promise<unknown> {
  const many = { type: "string", multiple: true } as const;
  const { values, positionals } = parse(rest, { ids: { type: "string" }, filter: { type: "string" }, set: many, add: many, append: many, remove: many, move: many, before: many, expect: { type: "string" }, "dry-run": { type: "boolean" } });
  const [type] = need(positionals, 1, "bulk TYPE (--ids 1,2,3 | --filter JSON) ...");
  const pairs = (list: string[] | undefined, flag: string) =>
    (list ?? []).map((pair) => {
      const i = pair.indexOf("=");
      if (i <= 0) throw new CliError(EXIT.usage, `--${flag} expects field=value, got "${pair}"`);
      return [pair.slice(0, i), jsonOrText(pair.slice(i + 1))] as const;
    });
  const set = Object.fromEntries(pairs(values.set, "set"));
  const compute: Record<string, unknown> = {};
  for (const [k, v] of pairs(values.add, "add")) {
    if (typeof v !== "number") throw new CliError(EXIT.usage, `--add ${k} needs a number`);
    compute[k] = { add: v };
  }
  for (const flag of ["append", "remove", "move"] as const)
    for (const [k, v] of pairs(values[flag], flag)) {
      if (k in compute) throw new CliError(EXIT.usage, `one computed change per field: ${k} is given twice`);
      compute[k] = { [flag]: Array.isArray(v) ? v : [v] };
    }
  for (const [k, v] of pairs(values.before, "before")) {
    const change = compute[k] as Record<string, unknown> | undefined;
    if (!change || !("append" in change || "move" in change)) throw new CliError(EXIT.usage, `--before ${k} goes with --append ${k}=... or --move ${k}=...`);
    change.before = v;
  }
  const body: Record<string, unknown> = { type };
  if (values.ids) body.ids = values.ids.split(",").map((x) => int(x.trim(), "--ids"));
  if (values.filter) body.filter = await json(values.filter, io);
  if (Object.keys(set).length) body.set = set;
  if (Object.keys(compute).length) body.compute = compute;
  if (values.expect !== undefined) body.expectedCount = int(values.expect, "--expect");
  if (values["dry-run"]) body.dryRun = true;
  return (await client(io)).call("POST", "/api/bulk/update", body);
}

/** The most links one list takes (LIMITS.listItems in the shared package). */
const MAX_LIST_ITEMS = 1000;

/**
 * An ordered list field of one record (ADR-0043): print it, or add, move and remove links in place. Changes go through
 * the bulk update's computed list changes, so they land on the current list (no version needed) and can be undone.
 */
async function links(rest: string[], io: Io): Promise<unknown> {
  const many = { type: "string", multiple: true } as const;
  const { values, positionals } = parse(rest, { add: many, "add-filter": { type: "string" }, sort: { type: "string" }, move: many, remove: many, before: { type: "string" } });
  const [type, idText, field] = need(positionals, 3, "links TYPE ID FIELD [--add REF... | --add-filter JSON | --move REF... | --remove REF...] [--before REF]");
  const id = int(idText, "ID");
  const api = await client(io);
  const schema = (await api.call("GET", "/api/schema")) as { entityTypes: Array<{ key: string; projectScoped?: boolean; fields: Array<{ key: string; type: string; settings?: { targets?: string[] } }> }> };
  const def = schema.entityTypes.find((t) => t.key === type)?.fields.find((f) => f.key === field);
  if (!def) throw new CliError(EXIT.usage, `no field "${field}" on "${type}"`);
  if (def.type !== "multi_entity") throw new CliError(EXIT.usage, `"${type}.${field}" is a ${def.type} field, not a list of links (multi_entity)`);
  const targets = def.settings?.targets ?? [];
  const ref = (text: string) => {
    const i = text.indexOf(":");
    const t = i > 0 ? text.slice(0, i) : targets.length === 1 ? targets[0]! : "";
    if (!t) throw new CliError(EXIT.usage, `"${field}" links to ${targets.join(", ")}: write the reference as TYPE:ID`);
    return { type: t, id: int(i > 0 ? text.slice(i + 1) : text, "REF") };
  };
  const refs = (list: string[] | undefined) => (list ?? []).flatMap((x) => x.split(",")).filter(Boolean).map(ref);
  const actions = [values.add, values["add-filter"], values.move, values.remove].filter((x) => x !== undefined).length;
  if (actions > 1) throw new CliError(EXIT.usage, "one of --add, --add-filter, --move, --remove");
  if (values.sort && !values["add-filter"]) throw new CliError(EXIT.usage, "--sort goes with --add-filter");
  if (values.before && (values.remove || !actions)) throw new CliError(EXIT.usage, "--before goes with --add, --add-filter or --move");
  if (!actions) {
    const record = (await api.call("GET", `/api/records/${enc(type)}/${id}`)) as { fields: Record<string, unknown> };
    return { items: (record.fields[field] as unknown[] | null) ?? [] };
  }
  let change: Record<string, unknown>;
  if (values["add-filter"]) {
    if (targets.length !== 1) throw new CliError(EXIT.usage, `--add-filter needs a field that links to one type; "${field}" links to ${targets.join(", ")}`);
    // Only records of the list's own project when the linked type is per project (a playlist takes its project's versions).
    const target = schema.entityTypes.find((t) => t.key === targets[0]);
    const list = (await api.call("GET", `/api/records/${enc(type)}/${id}`)) as { projectId?: number | null };
    const filter = await json(values["add-filter"], io);
    const scoped = target?.projectScoped && list.projectId ? { and: [filter, { field: "project", op: "is", value: { type: "project", id: list.projectId } }] } : filter;
    const page = (await api.call("POST", "/api/query", {
      type: targets[0],
      filter: scoped,
      ...(values.sort ? { sort: sortOf(values.sort) } : {}),
      limit: MAX_LIST_ITEMS,
    })) as { records: Array<{ id: number }>; nextCursor: string | null };
    if (page.nextCursor) throw new CliError(EXIT.usage, `the filter selects more than ${MAX_LIST_ITEMS} records; a list holds at most ${MAX_LIST_ITEMS}`);
    change = { append: page.records.map((r) => ({ type: targets[0], id: r.id })) };
  } else if (values.add) change = { append: refs(values.add) };
  else if (values.move) change = { move: refs(values.move) };
  else change = { remove: refs(values.remove) };
  if (values.before) change.before = ref(values.before);
  const res = (await api.call("POST", "/api/bulk/update", { type, ids: [id], compute: { [field]: change } })) as { tx: number | null };
  const record = (await api.call("GET", `/api/records/${enc(type)}/${id}`)) as { fields: Record<string, unknown> };
  return { tx: res.tx, items: (record.fields[field] as unknown[] | null) ?? [] };
}

function setValues(pairs: string[] | undefined): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const pair of pairs ?? []) {
    const i = pair.indexOf("=");
    if (i <= 0) throw new CliError(EXIT.usage, `--set expects key=value, got "${pair}"`);
    const v = jsonOrText(pair.slice(i + 1));
    out[pair.slice(0, i)] = typeof v === "number" || typeof v === "string" || v === null ? v : String(v);
  }
  return out;
}

/** Folders, work files, and publishes on this machine (ADR-0016). */
async function filesOnDisk(command: string, rest: string[], io: Io): Promise<unknown> {
  const api = await client(io);
  const call: ApiCall = (method, path, body) => api.call(method, path, body);
  const { values, positionals } = parse(rest, {
    set: { type: "string", multiple: true },
    template: { type: "string" },
    record: { type: "string" },
    project: { type: "string" },
    description: { type: "string" },
  });
  const project = values.project ? { project: int(values.project, "--project") } : {};
  try {
    if (command === "folders") {
      const [type, id] = need(positionals, 2, "folders TYPE ID");
      return { folders: await makeFolders(call, { type, id: int(id, "ID"), ...project }) };
    }
    if (command === "workfile") {
      const [type, id] = need(positionals, 2, "workfile TYPE ID --template KEY");
      if (!values.template) throw new CliError(EXIT.usage, "workfile needs --template KEY");
      return await nextWorkFile(call, { type, id: int(id, "ID"), ...project, template: values.template, values: setValues(values.set) });
    }
    const [file] = need(positionals, 1, "publish FILE --record TYPE:ID --template KEY");
    const m = /^([a-z][a-z0-9_]*):(\d+)$/.exec(values.record ?? "");
    if (!m || !values.template) throw new CliError(EXIT.usage, "publish needs --record TYPE:ID and --template KEY");
    return await publishFile(call, {
      type: m[1]!,
      id: Number(m[2]),
      ...project,
      template: values.template,
      source: file,
      values: setValues(values.set),
      ...(values.description ? { description: values.description } : {}),
    });
  } catch (e) {
    if (e instanceof TargetExistsError) throw new CliError(EXIT.conflict, e.message);
    if (e instanceof PathError) throw new CliError(EXIT.invalid, e.message);
    throw e;
  }
}

async function calendar(rest: string[], io: Io): Promise<unknown> {
  const usage = "calendar holidays list | calendar holidays add DATE NAME... [--yearly] | calendar holidays remove DATE";
  const [area, sub, ...more] = rest;
  if (area !== "holidays") throw new CliError(EXIT.usage, usage);
  if (sub === "list") return (await client(io)).call("GET", "/api/calendar/holidays");
  if (sub === "add") {
    const { values, positionals } = parse(more, { yearly: { type: "boolean" } });
    const [date, ...name] = positionals;
    if (!date || !name.length) throw new CliError(EXIT.usage, "calendar holidays add DATE NAME... [--yearly]");
    return (await client(io)).call("POST", "/api/calendar/holidays", { date, name: name.join(" "), ...(values.yearly ? { yearly: true } : {}) });
  }
  if (sub === "remove") {
    const [date] = need(more, 1, "calendar holidays remove DATE");
    return (await client(io)).call("DELETE", `/api/calendar/holidays/${enc(date)}`);
  }
  throw new CliError(EXIT.usage, usage);
}

async function settings(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...items] = rest;
  const api = await client(io);
  if (sub === "show") return api.call("GET", "/api/settings");
  // The settings screens are drawn from (ADR-0045), readable by every signed-in user.
  if (sub === "ui") return api.call("GET", "/api/ui-settings");
  const changes: Record<string, unknown> = {};
  if (sub === "set") {
    for (const pair of items) {
      const i = pair.indexOf("=");
      if (i <= 0) throw new CliError(EXIT.usage, `settings set expects KEY=VALUE, got "${pair}"`);
      changes[pair.slice(0, i)] = jsonOrText(pair.slice(i + 1));
    }
  } else if (sub === "reset") {
    for (const key of items) changes[key] = null;
  } else {
    throw new CliError(EXIT.usage, "settings show | settings ui | settings set KEY=VALUE... | settings reset KEY...");
  }
  if (!items.length) throw new CliError(EXIT.usage, `settings ${sub} needs at least one key`);
  return api.call("PATCH", "/api/settings", changes);
}

async function writeOne(op: "create" | "update" | "delete" | "restore", rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { set: { type: "string", multiple: true }, version: { type: "string" }, tz: { type: "string" } });
  const fields: Record<string, unknown> = {};
  for (const pair of values.set ?? []) {
    const i = pair.indexOf("=");
    if (i <= 0) throw new CliError(EXIT.usage, `--set expects key=value, got "${pair}"`);
    fields[pair.slice(0, i)] = jsonOrText(pair.slice(i + 1));
  }
  const api = await client(io);
  if (op === "create") {
    const [type] = need(positionals, 1, "create TYPE --set k=v...");
    // --tz: where a "today" default counts the date (ADR-0030); the server uses UTC without it.
    return api.call("POST", "/api/batch", { ops: [{ op, type, fields }], ...(values.tz ? { timeZone: values.tz } : {}) });
  }
  const [type, id] = need(positionals, 2, `${op} TYPE ID --version N`);
  if (!values.version) throw new CliError(EXIT.usage, "--version is required (the record version you expect, from get or query)");
  const base = { op, type, id: int(id, "ID"), version: int(values.version, "--version") };
  return api.call("POST", "/api/batch", { ops: [op === "update" ? { ...base, fields } : base] });
}

async function watch(rest: string[], io: Io, print: (v: unknown) => void): Promise<undefined> {
  const { values, positionals } = parse(rest, { filter: { type: "string" }, sort: { type: "string" }, aggregates: { type: "string" } });
  const [type] = need(positionals, 1, "watch TYPE");
  // { "paths"?: [...] }: also print "aggregates_stale" when counts over the type go stale (ADR-0048).
  const aggregates = values.aggregates ? await json(values.aggregates, io) : undefined;
  const { server, token } = await credentials(io);
  const ws = new WebSocket(server.replace(/^http/, "ws") + "/api/ws", { headers: { authorization: `Bearer ${token}` } });
  const filter = values.filter ? await json(values.filter, io) : undefined;
  const subscribe = () =>
    ws.send(JSON.stringify({ t: "sub", sub: "watch", type, ...(filter !== undefined ? { filter } : {}), ...(values.sort ? { sort: sortOf(values.sort) } : {}), ...(aggregates !== undefined ? { aggregates } : {}) }));
  await new Promise<void>((resolve, reject) => {
    ws.on("unexpected-response", (_req, res) => reject(new CliError(res.statusCode === 401 ? EXIT.auth : EXIT.server, `server refused: HTTP ${res.statusCode}`)));
    ws.on("error", (e) => reject(new CliError(EXIT.server, e.message)));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as { t: string; message?: string };
      if (msg.t === "hello") {
        subscribe();
        return;
      }
      if (msg.t === "error") {
        ws.close();
        reject(new CliError(EXIT.invalid, msg.message ?? "subscription failed"));
        return;
      }
      // The server asks for a fresh subscription after schema or permission changes; the new view follows.
      if (msg.t === "reload") subscribe();
      // Deck presence (ADR-0050) and pipeline notices (ADR-0052) are not part of the change stream.
      if (msg.t !== "seq" && msg.t !== "decks" && msg.t !== "pipeline") print(msg);
    });
    ws.on("close", () => resolve());
    io.interrupted?.then(() => ws.close());
  });
  return undefined;
}

export const UPLOAD_CHUNK = 8 * 1024 * 1024;

/** A file field's review (ADR-0037): its rows, or a .srev package out and in. */
async function review(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, { out: { type: "string" } });
  const [sub, type, id, field, file] = positionals;
  const usage =
    "usage: coreline review get|mirror TYPE ID FIELD | review export TYPE ID FIELD [--out FILE] | review import TYPE ID FIELD FILE|- | review note TYPE ID | review mirror-config";
  const key = /^[a-z][a-z0-9_]{0,39}$/;
  // The note mirror (ADR-0042): its state, and the review a mirrored note comes from.
  if (sub === "mirror-config") {
    if (positionals.length !== 1 || values.out !== undefined) throw new CliError(EXIT.usage, usage);
    return (await client(io)).call("GET", "/api/review/note-mirror");
  }
  if (sub === "note") {
    if (positionals.length !== 3 || !key.test(type!) || !/^[1-9]\d*$/.test(id!) || values.out !== undefined) throw new CliError(EXIT.usage, usage);
    return (await client(io)).call("GET", `/api/review-notes/${type}/${id}`);
  }
  const count = { get: 4, export: 4, import: 5, mirror: 4 }[sub ?? ""];
  if (!count || positionals.length !== count || !key.test(type!) || !key.test(field!) || !/^[1-9]\d*$/.test(id!)) throw new CliError(EXIT.usage, usage);
  if (values.out !== undefined && sub !== "export") throw new CliError(EXIT.usage, "--out is for review export");
  const path = `/api/review/${type}/${id}/${field}`;
  if (sub === "import") {
    let text: string;
    try {
      text = file === "-" ? await io.readStdin() : await readFile(file!, "utf8");
    } catch (e) {
      throw new CliError(EXIT.notFound, `cannot read ${file}: ${(e as Error).message}`);
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // FORMAT.md: a BOM is accepted
    let pkg: unknown;
    try {
      pkg = JSON.parse(text);
    } catch {
      throw new CliError(EXIT.invalid, "not a Sight review file (not JSON)");
    }
    return (await client(io)).call("POST", `${path}/import`, pkg);
  }
  const api = await client(io);
  if (sub === "get") return api.call("GET", path);
  if (sub === "mirror") return api.call("POST", `${path}/mirror`);
  const pkg = (await api.call("GET", `${path}/export`)) as { annotations: unknown[]; deleted: unknown[]; shots: Record<string, unknown> };
  if (!values.out) return pkg;
  await writeFile(values.out, JSON.stringify(pkg));
  return { written: values.out, rows: pkg.annotations.length, deleted: pkg.deleted.length, shots: Object.keys(pkg.shots).length };
}

/** Chunked upload (ADR-0013): asks the server where to resume, so a rerun after a failure continues. */
async function upload(rest: string[], io: Io): Promise<unknown> {
  const { values, positionals } = parse(rest, {
    attach: { type: "string" },
    version: { type: "string" },
    wait: { type: "boolean" },
    mime: { type: "string" },
    "color-space": { type: "string" },
    project: { type: "string" },
  });
  const [path] = need(positionals, 1, "upload FILE");
  const api = await client(io);
  const color = {
    ...(values["color-space"] ? { colorSpace: values["color-space"] } : {}),
    ...(values.project ? { project: int(values.project, "--project") } : {}),
  };
  let file = await uploadPath(api, path, values.mime ?? guessMime(path), color);
  while (values.wait && file.status === "processing") {
    await new Promise((r) => setTimeout(r, 1000));
    file = (await api.call("GET", `/api/files/${file.id}`)) as typeof file;
  }
  if (values.attach) {
    const m = /^([a-z][a-z0-9_]*):(\d+):([a-z][a-z0-9_]*)$/.exec(values.attach);
    if (!m || !values.version) throw new CliError(EXIT.usage, "--attach TYPE:ID:FIELD needs --version N");
    await api.call("POST", "/api/batch", { ops: [{ op: "update", type: m[1], id: Number(m[2]), version: int(values.version, "--version"), fields: { [m[3]!]: { id: file.id } } }] });
  }
  return file;
}

/** Uploads one file in resumable chunks and checks its SHA-256; returns the file. */
async function uploadPath(api: Api, path: string, mime: string, color: { colorSpace?: string; project?: number } = {}): Promise<{ id: number; status: string }> {
  const { open, stat } = await import("node:fs/promises");
  const { basename } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const size = (await stat(path)).size;
  const created = (await api.call("POST", "/api/uploads", { name: basename(path), size, mime })) as { id: string };
  const handle = await open(path, "r");
  const hash = createHash("sha256");
  try {
    let offset = 0;
    while (offset < size) {
      const length = Math.min(UPLOAD_CHUNK, size - offset);
      const buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, offset);
      try {
        await api.send("PUT", `/api/uploads/${created.id}`, buf, { "content-range": `bytes ${offset}-${offset + length - 1}/${size}` });
        hash.update(buf);
        offset += length;
      } catch (e) {
        // Ask the server what it has and continue from there (it may have kept the chunk).
        const status = (await api.call("GET", `/api/uploads/${created.id}`)) as { received: number };
        if (status.received === offset) throw e;
        if (status.received === offset + length) hash.update(buf);
        else throw new CliError(EXIT.server, `upload out of step: server has ${status.received} bytes, client sent ${offset}`);
        offset = status.received;
      }
    }
  } finally {
    await handle.close();
  }
  return (await api.call("POST", `/api/uploads/${created.id}/complete`, { sha256: hash.digest("hex"), ...color })) as { id: number; status: string };
}

function guessMime(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const known: Record<string, string> = {
    mov: "video/quicktime", mp4: "video/mp4", mkv: "video/x-matroska", avi: "video/x-msvideo", webm: "video/webm",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", exr: "image/x-exr", tif: "image/tiff", tiff: "image/tiff", dpx: "image/x-dpx", webp: "image/webp",
    pdf: "application/pdf", blend: "application/x-blender", txt: "text/plain",
  };
  return known[ext] ?? "application/octet-stream";
}

async function journal(rest: string[], io: Io): Promise<unknown> {
  const s = { type: "string" } as const;
  const { values, positionals } = parse(rest, { actor: s, type: s, id: s, project: s, op: s, from: s, to: s, limit: s, before: s });
  need(positionals, 0, "journal [--actor LOGIN|ID] [--type T [--id N]] [--project ID] [--op OP] [--from ISO] [--to ISO] [--limit N] [--before CURSOR]");
  if (values.id && !values.type) throw new CliError(EXIT.usage, "--id needs --type");
  const api = await client(io);
  const params = new URLSearchParams();
  if (values.actor) params.set("actor", String(await actorId(api, values.actor)));
  for (const k of ["id", "project", "limit"] as const) if (values[k]) params.set(k, String(int(values[k]!, `--${k}`)));
  for (const k of ["type", "op", "from", "to", "before"] as const) if (values[k]) params.set(k, values[k]!);
  return api.call("GET", `/api/journal${params.size ? `?${params}` : ""}`);
}

/** A user by login, or by id when no login matches: logins may be digits only, so the login wins. */
async function actorId(api: Api, loginOrId: string): Promise<number> {
  const { users } = (await api.call("GET", "/api/admin/users")) as { users: { id: number; login: string }[] };
  const byLogin = users.find((u) => u.login === loginOrId.trim().toLowerCase());
  if (byLogin) return byLogin.id;
  if (/^\d+$/.test(loginOrId.trim())) return int(loginOrId.trim(), "--actor");
  throw new CliError(EXIT.notFound, `no user with login "${loginOrId}"`);
}

async function users(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  if (sub === "list") return api.call("GET", "/api/admin/users");
  const options = {
    login: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    admin: { type: "string" },
    active: { type: "string" },
    person: { type: "string" },
    "password-stdin": { type: "boolean" },
    "must-change": { type: "boolean" },
  } as const;
  if (sub === "add") {
    const { values, positionals } = parse(more, { ...options, admin: { type: "boolean" } });
    const [login] = need(positionals, 1, "users add LOGIN --name N");
    if (!values.name) throw new CliError(EXIT.usage, "--name is required");
    return api.call("POST", "/api/admin/users", {
      login,
      name: values.name,
      ...(values.email ? { email: values.email } : {}),
      ...(values.admin ? { isAdmin: true } : {}),
      ...(values.person ? { person: refOf(values.person) } : {}),
      ...(values["password-stdin"] ? { password: await stdinLine(io) } : {}),
      ...(values["must-change"] ? { mustChangePassword: true } : {}),
    });
  }
  if (sub === "update") {
    const { values, positionals } = parse(more, options);
    const [id] = need(positionals, 1, "users update ID");
    return api.call("PATCH", `/api/admin/users/${int(id, "ID")}`, {
      ...(values.login ? { login: values.login } : {}),
      ...(values.name ? { name: values.name } : {}),
      ...(values.email !== undefined ? { email: values.email === "none" || values.email === "" ? null : values.email } : {}),
      ...(values.active ? { active: bool(values.active, "--active") } : {}),
      ...(values.admin ? { isAdmin: bool(values.admin, "--admin") } : {}),
      ...(values.person ? { person: values.person === "none" ? null : refOf(values.person) } : {}),
      ...(values["password-stdin"] ? { password: await stdinLine(io) } : {}),
    });
  }
  if (sub === "access") {
    const { values, positionals } = parse(more, { project: { type: "string" } });
    const [who] = need(positionals, 1, "users access LOGIN|ID [--project ID]");
    const id = await userIdOf(api, who);
    return api.call("GET", `/api/admin/users/${id}/access${values.project ? `?project=${int(values.project, "--project")}` : ""}`);
  }
  // Account management (ADR-0054).
  if (sub === "account") {
    const [who] = positional(more, 1, "users account LOGIN|ID");
    return api.call("GET", `/api/admin/users/${await userIdOf(api, who)}/account`);
  }
  if (sub === "sessions") {
    const [who] = positional(more, 1, "users sessions LOGIN|ID");
    const { account } = (await api.call("GET", `/api/admin/users/${await userIdOf(api, who)}/account`)) as { account: { sessions: unknown[] } };
    return { sessions: account.sessions };
  }
  if (sub === "revoke-sessions") {
    const { values, positionals } = parse(more, { session: { type: "string" } });
    const [who] = need(positionals, 1, "users revoke-sessions LOGIN|ID [--session ID]");
    const id = await userIdOf(api, who);
    return values.session
      ? api.call("DELETE", `/api/admin/users/${id}/sessions/${int(values.session, "--session")}`)
      : api.call("DELETE", `/api/admin/users/${id}/sessions`);
  }
  if (sub === "revoke-key") {
    const [who, key] = positional(more, 2, "users revoke-key LOGIN|ID KEY_ID");
    return api.call("DELETE", `/api/admin/users/${await userIdOf(api, who)}/api-keys/${int(key, "KEY_ID")}`);
  }
  const sessions = { "keep-sessions": { type: "boolean" }, "revoke-sessions": { type: "boolean" } } as const;
  /** Sessions end by default for another user and stay for oneself; the flags decide explicitly. */
  const revoke = (values: { "keep-sessions"?: boolean; "revoke-sessions"?: boolean }) =>
    values["keep-sessions"] ? { revokeSessions: false } : values["revoke-sessions"] ? { revokeSessions: true } : {};
  if (sub === "set-password") {
    const { values, positionals } = parse(more, { ...sessions, "must-change": { type: "boolean" } });
    const [who] = need(positionals, 1, "users set-password LOGIN|ID < password");
    const password = await stdinLine(io);
    if (!password) throw new CliError(EXIT.usage, "give the new password on stdin");
    return api.call("PUT", `/api/admin/users/${await userIdOf(api, who)}/password`, { password, ...(values["must-change"] ? { mustChange: true } : {}), ...revoke(values) });
  }
  if (sub === "reset-password") {
    const { values, positionals } = parse(more, sessions);
    const [who] = need(positionals, 1, "users reset-password LOGIN|ID");
    return api.call("POST", `/api/admin/users/${await userIdOf(api, who)}/password/reset`, revoke(values));
  }
  // Second factor and provider identities (ADR-0114).
  if (sub === "2fa-reset") {
    const [who] = positional(more, 1, "users 2fa-reset LOGIN|ID");
    return api.call("DELETE", `/api/admin/users/${await userIdOf(api, who)}/2fa`);
  }
  if (sub === "link") {
    const { values, positionals } = parse(more, { provider: { type: "string" }, subject: { type: "string" } });
    const [who] = need(positionals, 1, "users link LOGIN|ID --provider KEY --subject SUB");
    if (!values.provider || !values.subject) throw new CliError(EXIT.usage, "--provider and --subject are required");
    return api.call("POST", `/api/admin/users/${await userIdOf(api, who)}/identities`, { provider: values.provider, subject: values.subject });
  }
  if (sub === "unlink") {
    const [who, identity] = positional(more, 2, "users unlink LOGIN|ID IDENTITY_ID");
    return api.call("DELETE", `/api/admin/users/${await userIdOf(api, who)}/identities/${int(identity, "IDENTITY_ID")}`);
  }
  if (sub === "require-password-change") {
    const { values, positionals } = parse(more, { off: { type: "boolean" } });
    const [who] = need(positionals, 1, "users require-password-change LOGIN|ID [--off]");
    return api.call("POST", `/api/admin/users/${await userIdOf(api, who)}/password/require-change`, { required: !values.off });
  }
  throw new CliError(
    EXIT.usage,
    "users list | add LOGIN --name N | update ID | access LOGIN|ID | account LOGIN|ID | sessions LOGIN|ID | revoke-sessions LOGIN|ID | revoke-key LOGIN|ID KEY_ID | set-password LOGIN|ID | reset-password LOGIN|ID | require-password-change LOGIN|ID | 2fa-reset LOGIN|ID | link LOGIN|ID --provider KEY --subject SUB | unlink LOGIN|ID IDENTITY_ID",
  );
}

/** A user by login or id: a login made of digits is a login first; digits that match no login are an id. */
async function userIdOf(api: Api, who: string): Promise<number> {
  const { users } = (await api.call("GET", "/api/admin/users")) as { users: Array<{ id: number; login: string }> };
  const found = users.find((u) => u.login.toLowerCase() === who.toLowerCase());
  if (found) return found.id;
  if (/^\d+$/.test(who) && users.some((u) => u.id === Number(who))) return Number(who);
  throw new CliError(EXIT.notFound, `no user with login or id "${who}"`);
}

/** The first line on stdin, without its line break. */
async function stdinLine(io: Io): Promise<string> {
  return (await io.readStdin()).split(/\r?\n/)[0] ?? "";
}

/** The signed-in user's own account (ADR-0054). */
async function me(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  if (sub === undefined || sub === "account") return api.call("GET", "/api/auth/account");
  if (sub === "sessions") {
    const { account } = (await api.call("GET", "/api/auth/account")) as { account: { sessions: unknown[] } };
    return { sessions: account.sessions };
  }
  if (sub === "revoke-sessions") {
    const { values } = parse(more, { session: { type: "string" } });
    return values.session ? api.call("DELETE", `/api/auth/sessions/${int(values.session, "--session")}`) : api.call("DELETE", "/api/auth/sessions");
  }
  if (sub === "password") {
    const { values } = parse(more, { "keep-sessions": { type: "boolean" } });
    // Two lines: the current password, then the new one. One line only for an account that has no password yet,
    // or for an administrator, who sets a new password without the current one (ADR-0054).
    const lines = (await io.readStdin()).split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    if (lines.length !== 1 && lines.length !== 2) throw new CliError(EXIT.usage, "give the current and the new password on stdin, one per line");
    const [currentPassword, newPassword] = lines.length === 2 ? [lines[0]!, lines[1]!] : [undefined, lines[0]!];
    if (!newPassword) throw new CliError(EXIT.usage, "the new password is empty");
    return api.call("POST", "/api/auth/password", { ...(currentPassword !== undefined ? { currentPassword } : {}), newPassword, ...(values["keep-sessions"] ? { signOutOthers: false } : {}) });
  }
  if (sub === "language") {
    // ADR-0115: no argument prints the stored choice; "auto" goes back to the browser's language.
    const [language] = more;
    if (language === undefined) {
      const { account } = (await api.call("GET", "/api/auth/account")) as { account: { user: { language: string | null } } };
      return { language: account.user.language };
    }
    if (language !== "auto" && !(UI_LANGUAGES as readonly string[]).includes(language)) throw new CliError(EXIT.usage, `language must be one of ${UI_LANGUAGES.join(", ")} or auto`);
    return api.call("PUT", "/api/auth/language", { language: language === "auto" ? null : language });
  }
  if (sub === "2fa") return myTwoFactor(more, io, api);
  throw new CliError(EXIT.usage, `me [account] | me sessions | me revoke-sessions [--session ID] | me password [--keep-sessions] (stdin: current, then new) | me 2fa status|setup|enable|disable|recovery-codes | me language [${UI_LANGUAGES.join("|")}|auto]`);
}

/** The signed-in user's second factor (ADR-0114). Passwords come on stdin, codes as arguments. */
async function myTwoFactor(rest: string[], io: Io, api: Api): Promise<unknown> {
  const [sub, ...more] = rest;
  if (sub === undefined || sub === "status") {
    const { account } = (await api.call("GET", "/api/auth/account")) as { account: { twoFactor: unknown } };
    return { twoFactor: account.twoFactor };
  }
  if (sub === "setup") {
    // A session restricted to enrolment (just signed in with the password) sends none; otherwise the password on stdin.
    const me = (await api.call("GET", "/api/auth/me")) as { twoFactorSetupRequired?: boolean };
    const password = me.twoFactorSetupRequired ? null : await stdinLine(io);
    if (password === "") throw new CliError(EXIT.usage, "give the current password on stdin");
    const r = (await api.call("POST", "/api/auth/2fa/setup", password === null ? {} : { password })) as { secret: string; uri: string; expiresAt: string };
    return { ...r, note: 'add the secret (or the otpauth URI) to an authenticator app, then run "coreline me 2fa enable CODE" with the code it shows' };
  }
  if (sub === "enable") {
    const [code] = positional(more, 1, "me 2fa enable CODE");
    const r = (await api.call("POST", "/api/auth/2fa/enable", { code })) as { recoveryCodes: string[] };
    return { ...r, note: "store these recovery codes somewhere safe: each works once, and they are not shown again" };
  }
  if (sub === "disable") {
    const { values } = parse(more, { code: { type: "string" }, "recovery-code": { type: "string" } });
    if (!values.code === !values["recovery-code"]) throw new CliError(EXIT.usage, "me 2fa disable --code CODE | --recovery-code CODE (stdin: the password)");
    const password = await stdinLine(io);
    if (!password) throw new CliError(EXIT.usage, "give the current password on stdin");
    return api.call("POST", "/api/auth/2fa/disable", { password, ...(values.code ? { code: values.code } : { recoveryCode: values["recovery-code"] }) });
  }
  if (sub === "recovery-codes") {
    const [code] = positional(more, 1, "me 2fa recovery-codes CODE");
    return api.call("POST", "/api/auth/2fa/recovery-codes", { code });
  }
  throw new CliError(EXIT.usage, "me 2fa [status] | setup (stdin: password) | enable CODE | disable --code CODE|--recovery-code CODE (stdin: password) | recovery-codes CODE");
}

/** Identity providers and the sign-in policy (ADR-0114); administrators only. */
async function authAdmin(rest: string[], io: Io): Promise<unknown> {
  const [area, sub, ...more] = rest;
  const api = await client(io);
  if (area === "providers") {
    if (sub === undefined || sub === "list") return api.call("GET", "/api/admin/auth/providers");
    const options = {
      name: { type: "string" },
      issuer: { type: "string" },
      "client-id": { type: "string" },
      "client-secret-stdin": { type: "boolean" },
      "no-client-secret": { type: "boolean" },
      scopes: { type: "string" },
      "claim-email": { type: "string" },
      "claim-name": { type: "string" },
      "claim-login": { type: "string" },
      enabled: { type: "string" },
      jit: { type: "string" },
      groups: { type: "string" },
      "admin-new-users": { type: "string" },
      domains: { type: "string" },
      "trust-email": { type: "string" },
    } as const;
    const listOf = (v: string) => (v === "none" || v === "" ? [] : v.split(",").map((x) => x.trim()).filter(Boolean));
    const body = async (values: Partial<Record<keyof typeof options, string | boolean | undefined>>) => {
      const claims = Object.fromEntries((["email", "name", "login"] as const).flatMap((k) => (values[`claim-${k}`] ? [[k, values[`claim-${k}`] as string]] : [])));
      return {
        ...(values.name ? { name: values.name } : {}),
        ...(values.issuer ? { issuer: values.issuer } : {}),
        ...(values["client-id"] ? { clientId: values["client-id"] } : {}),
        // The secret only from stdin, never as an argument (it would stay in the shell history and process list).
        ...(values["client-secret-stdin"] ? { clientSecret: await stdinLine(io) } : values["no-client-secret"] ? { clientSecret: null } : {}),
        ...(values.scopes ? { scopes: values.scopes } : {}),
        ...(Object.keys(claims).length ? { claims } : {}),
        ...(values.enabled !== undefined ? { enabled: bool(values.enabled as string, "--enabled") } : {}),
        ...(values.jit !== undefined ? { jit: bool(values.jit as string, "--jit") } : {}),
        ...(values.groups !== undefined ? { newUserGroups: listOf(values.groups as string) } : {}),
        ...(values["admin-new-users"] !== undefined ? { newUserAdmin: bool(values["admin-new-users"] as string, "--admin-new-users") } : {}),
        ...(values.domains !== undefined ? { allowedDomains: listOf(values.domains as string) } : {}),
        ...(values["trust-email"] !== undefined ? { trustEmail: bool(values["trust-email"] as string, "--trust-email") } : {}),
      };
    };
    if (sub === "show") {
      const [key] = positional(more, 1, "auth providers show KEY");
      const { providers, redirectUri } = (await api.call("GET", "/api/admin/auth/providers")) as { providers: Array<{ key: string }>; redirectUri: string };
      const p = providers.find((x) => x.key === key);
      if (!p) throw new CliError(EXIT.notFound, `no provider "${key}"`);
      return { provider: p, redirectUri };
    }
    if (sub === "add") {
      const { values, positionals } = parse(more, options);
      const [key] = need(positionals, 1, "auth providers add KEY --name N --issuer URL --client-id ID [--client-secret-stdin]");
      if (!values.name || !values.issuer || !values["client-id"]) throw new CliError(EXIT.usage, "--name, --issuer and --client-id are required");
      return api.call("POST", "/api/admin/auth/providers", { key, ...(await body(values)) });
    }
    if (sub === "update") {
      const { values, positionals } = parse(more, options);
      const [key] = need(positionals, 1, "auth providers update KEY [options]");
      const b = await body(values);
      if (!Object.keys(b).length) throw new CliError(EXIT.usage, "nothing to change");
      return api.call("PATCH", `/api/admin/auth/providers/${enc(key)}`, b);
    }
    if (sub === "remove") {
      const [key] = positional(more, 1, "auth providers remove KEY");
      return api.call("DELETE", `/api/admin/auth/providers/${enc(key)}`);
    }
    if (sub === "check") {
      const [key] = positional(more, 1, "auth providers check KEY");
      return api.call("POST", `/api/admin/auth/providers/${enc(key)}/check`);
    }
    throw new CliError(EXIT.usage, "auth providers list | show KEY | add KEY ... | update KEY ... | remove KEY | check KEY");
  }
  if (area === "policy") {
    if (sub === undefined || sub === "show") return api.call("GET", "/api/admin/auth/policy");
    if (sub === "set") {
      const { values } = parse(more, { "sso-required": { type: "string" }, "break-glass": { type: "string" }, "two-factor": { type: "string" }, "session-days": { type: "string" } });
      const b = {
        ...(values["sso-required"] !== undefined ? { ssoRequired: bool(values["sso-required"], "--sso-required") } : {}),
        ...(values["break-glass"] !== undefined ? { breakGlass: values["break-glass"] === "none" ? [] : values["break-glass"].split(",").map((x) => x.trim()).filter(Boolean) } : {}),
        ...(values["two-factor"] !== undefined ? { twoFactor: values["two-factor"] } : {}),
        ...(values["session-days"] !== undefined ? { sessionDays: int(values["session-days"], "--session-days") } : {}),
      };
      if (!Object.keys(b).length) throw new CliError(EXIT.usage, "auth policy set [--sso-required true|false] [--break-glass LOGIN,...|none] [--two-factor optional|admins|everyone] [--session-days N]");
      return api.call("PUT", "/api/admin/auth/policy", b);
    }
    throw new CliError(EXIT.usage, "auth policy [show] | auth policy set ...");
  }
  throw new CliError(EXIT.usage, "auth providers ... | auth policy ...");
}

async function groups(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  if (sub === "list") return api.call("GET", "/api/admin/groups");
  if (sub === "add") {
    const { values, positionals } = parse(more, { name: { type: "string" } });
    const [key] = need(positionals, 1, "groups add KEY --name N");
    if (!values.name) throw new CliError(EXIT.usage, "--name is required");
    return api.call("POST", "/api/admin/groups", { key, name: values.name });
  }
  if (sub === "member") {
    const { values, positionals } = parse(more, { remove: { type: "boolean" } });
    const [key, userId] = need(positionals, 2, "groups member KEY USER_ID [--remove]");
    return api.call("POST", `/api/admin/groups/${enc(key)}/members`, { userId: int(userId, "USER_ID"), remove: values.remove ?? false });
  }
  throw new CliError(EXIT.usage, "groups list | add KEY --name N | member KEY USER_ID [--remove]");
}

/** Client accounts (ADR-0098). An invite answer gains `link`, the full address to send to the client. */
async function clients(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const { server } = await credentials(io);
  const api = await client(io);
  const withLink = (r: unknown) => {
    const invite = (r as { invite?: { path?: string } }).invite;
    return invite?.path ? { ...(r as object), invite: { ...invite, link: new URL(invite.path, server).toString() } } : r;
  };
  if (sub === "list") return api.call("GET", "/api/admin/clients");
  if (sub === "sharing") return api.call("GET", "/api/admin/client-sharing");
  if (sub === "create") {
    const { values, positionals } = parse(more, { name: { type: "string" }, email: { type: "string" } });
    const [login] = need(positionals, 1, "clients create LOGIN --name N [--email E]");
    if (!values.name) throw new CliError(EXIT.usage, "--name is required");
    return withLink(await api.call("POST", "/api/admin/clients", { login, name: values.name, ...(values.email ? { email: values.email } : {}) }));
  }
  if (sub === "invite") {
    const [who] = positional(more, 1, "clients invite LOGIN|ID");
    return withLink(await api.call("POST", `/api/admin/clients/${await userIdOf(api, who)}/invite`));
  }
  if (sub === "revoke") {
    const [who] = positional(more, 1, "clients revoke LOGIN|ID");
    return api.call("POST", `/api/admin/clients/${await userIdOf(api, who)}/revoke`);
  }
  if (sub === "site") {
    // A thin wrapper over an ordinary record update (ADR-0098, amendment of 2026-12-25): the flag field is data.
    const { values, positionals } = parse(more, { off: { type: "boolean" }, project: { type: "string" } });
    if (values.project && !positionals.length) return api.call("GET", `/api/admin/client-site?project=${int(values.project, "--project")}`);
    const [type, rawId] = need(positionals, 2, "clients site TYPE ID [--off] | clients site --project ID");
    const id = int(rawId, "ID");
    const sharing = (await api.call("GET", "/api/admin/client-sharing")) as { containers: Array<{ type: string; flag: string }> };
    const spec = sharing.containers.find((c) => c.type === type);
    if (!spec) throw new CliError(EXIT.usage, `"${type}" is not a container type of client.sharing (${sharing.containers.map((c) => c.type).join(", ") || "none"})`);
    const found = (await api.call("POST", "/api/query", { type, filter: { field: "id", op: "is", value: id }, limit: 1 })) as { records: Array<{ version: number }> };
    const rec = found.records[0];
    if (!rec) throw new CliError(EXIT.notFound, `${type} ${id} does not exist`);
    return api.call("POST", "/api/batch", { ops: [{ op: "update", type, id, version: rec.version, fields: { [spec.flag]: !values.off } }] });
  }
  throw new CliError(EXIT.usage, "clients list | create LOGIN --name N [--email E] | invite LOGIN|ID | revoke LOGIN|ID | sharing | site TYPE ID [--off] | site --project ID");
}

/** The client site's branding (ADR-0101): studio name, accent colour and logo. Administrators only. */
async function branding(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const usage = "branding show | set [--name N] [--color #RRGGBB] | logo FILE | clear [--name] [--color] [--logo]";
  const api = await client(io);
  if (sub === "show") return api.call("GET", "/api/admin/branding");
  if (sub === "set") {
    const { values } = parse(more, { name: { type: "string" }, color: { type: "string" } });
    if (values.name === undefined && values.color === undefined) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
    const body: Record<string, string | null> = {};
    if (values.name !== undefined) body.name = values.name.trim() || null;
    if (values.color !== undefined) body.color = values.color.trim() || null;
    return api.call("PUT", "/api/admin/branding", body);
  }
  if (sub === "logo") {
    const [file] = positional(more, 1, "branding logo FILE");
    let bytes: Buffer;
    try {
      bytes = await readFile(file!);
    } catch (e) {
      throw new CliError(EXIT.usage, `cannot read ${file}: ${(e as Error).message}`);
    }
    // The server reads the type from the bytes; the header is only a hint.
    return api.send("PUT", "/api/admin/branding/logo", bytes, { "content-type": /\.svg$/i.test(file!) ? "image/svg+xml" : guessMime(file!) });
  }
  if (sub === "clear") {
    const { values } = parse(more, { name: { type: "boolean" }, color: { type: "boolean" }, logo: { type: "boolean" } });
    const parts = (["name", "color", "logo"] as const).filter((k) => values[k]);
    return api.call("DELETE", `/api/admin/branding${parts.length ? `?${parts.map((k) => `${k}=true`).join("&")}` : ""}`);
  }
  throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
}

/** Client groups and their members (ADR-0098). What they see is the client site flag of their project's containers. */
async function clientGroups(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  const base = "/api/admin/client-groups";
  if (sub === "list") {
    const { values } = parse(more, { project: { type: "string" } });
    return api.call("GET", `${base}${values.project ? `?project=${int(values.project, "--project")}` : ""}`);
  }
  if (sub === "show") {
    const [id] = positional(more, 1, "client-groups show ID");
    return api.call("GET", `${base}/${int(id, "ID")}`);
  }
  if (sub === "create" || sub === "rename") {
    const { values, positionals } = parse(more, { name: { type: "string" } });
    const [n] = need(positionals, 1, sub === "create" ? "client-groups create PROJECT_ID --name N" : "client-groups rename ID --name N");
    if (!values.name) throw new CliError(EXIT.usage, "--name is required");
    return sub === "create"
      ? api.call("POST", base, { project: int(n, "PROJECT_ID"), name: values.name })
      : api.call("PATCH", `${base}/${int(n, "ID")}`, { name: values.name });
  }
  if (sub === "delete") {
    const [id] = positional(more, 1, "client-groups delete ID");
    return api.call("DELETE", `${base}/${int(id, "ID")}`);
  }
  if (sub === "add" || sub === "remove") {
    const [id, who] = positional(more, 2, `client-groups ${sub} ID LOGIN|ID`);
    return api.call(sub === "add" ? "PUT" : "DELETE", `${base}/${int(id, "ID")}/members/${await userIdOf(api, who)}`);
  }
  if (sub === "share" || sub === "unshare") {
    throw new CliError(EXIT.usage, `client-groups ${sub} is gone: a container is on the client site of every client group of its project while its flag is on; use "clients site TYPE ID${sub === "unshare" ? " --off" : ""}"`);
  }
  throw new CliError(EXIT.usage, "client-groups list [--project ID] | show ID | create PROJECT_ID --name N | rename ID --name N | delete ID | add ID LOGIN|ID | remove ID LOGIN|ID");
}

/** What clients decided and wrote (ADR-0099), and studio replies to them, with the caller's own rights. */
async function clientFeedback(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  if (sub === "list" || sub === "show") {
    const [type, id] = positional(more, 2, `client-feedback ${sub} TYPE ID`);
    return api.call("GET", `/api/client-feedback/${sub === "list" ? "containers/" : ""}${enc(type)}/${int(id, "ID")}`);
  }
  if (sub === "reply") {
    const { values, positionals } = parse(more, { text: { type: "string" }, "reply-to": { type: "string" }, group: { type: "string" }, attach: { type: "string" } });
    const [type, id] = need(positionals, 2, "client-feedback reply TYPE ID --text T [--reply-to NOTE_ID] [--group GROUP_ID] [--attach FILE]");
    if (!values.text) throw new CliError(EXIT.usage, "--text is required");
    // A picture (or any file) goes with the reply as the note's attachment, readable by the clients of that thread.
    const file = values.attach ? await uploadPath(api, values.attach, guessMime(values.attach)) : null;
    return api.call("POST", `/api/client-feedback/${enc(type)}/${int(id, "ID")}/replies`, {
      text: values.text,
      ...(values["reply-to"] ? { replyTo: int(values["reply-to"], "--reply-to") } : {}),
      ...(values.group ? { group: int(values.group, "--group") } : {}),
      ...(file ? { attachment: file.id } : {}),
    });
  }
  throw new CliError(EXIT.usage, "client-feedback list TYPE ID | show TYPE ID | reply TYPE ID --text T [--reply-to NOTE_ID] [--group GROUP_ID] [--attach FILE]");
}

async function roles(rest: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = rest;
  const api = await client(io);
  if (sub === "list") return api.call("GET", "/api/admin/roles");
  if (sub === "set") {
    const { values, positionals } = parse(more, { name: { type: "string" }, rules: { type: "string" }, abilities: { type: "string" } });
    const [key] = need(positionals, 1, "roles set KEY --name N --rules JSON [--abilities a,b|none]");
    if (!values.name || !values.rules) throw new CliError(EXIT.usage, "--name and --rules are required");
    // Abilities left out keep the role's (ADR-0065); "none" clears them.
    const abilities = values.abilities === undefined ? {} : { abilities: values.abilities === "none" ? [] : values.abilities.split(",").map((a) => a.trim()).filter(Boolean) };
    return api.call("PUT", `/api/admin/roles/${enc(key)}`, { name: values.name, rules: await json(values.rules, io), ...abilities });
  }
  if (sub === "assign") {
    const { values, positionals } = parse(more, { user: { type: "string" }, group: { type: "string" }, project: { type: "string" }, remove: { type: "boolean" } });
    const [key] = need(positionals, 1, "roles assign KEY (--user ID | --group KEY)");
    if (!values.user === !values.group) throw new CliError(EXIT.usage, "give exactly one of --user or --group");
    return api.call("POST", `/api/admin/roles/${enc(key)}/assignments`, {
      ...(values.user ? { userId: int(values.user, "--user") } : { group: values.group }),
      ...(values.project ? { projectId: int(values.project, "--project") } : {}),
      remove: values.remove ?? false,
    });
  }
  if (sub === "import") {
    // Creates or replaces each role in the file; the built-in Administrator cannot be in it (ADR-0044).
    const [file] = need(more, 1, "roles import FILE");
    const doc = (await json(file === "-" ? "-" : `@${file}`, io)) as { format?: string; roles?: Record<string, { name?: string; rules?: unknown; abilities?: unknown }> };
    if (doc.format !== "coreline-roles" || !doc.roles || typeof doc.roles !== "object") throw new CliError(EXIT.usage, 'the file needs { "format": "coreline-roles", "roles": { KEY: { name, rules, abilities? } } }');
    const saved: string[] = [];
    for (const [key, role] of Object.entries(doc.roles)) {
      await api.call("PUT", `/api/admin/roles/${enc(key)}`, { name: role.name, rules: role.rules, ...(role.abilities === undefined ? {} : { abilities: role.abilities }) });
      saved.push(key);
    }
    return { saved };
  }
  throw new CliError(EXIT.usage, "roles list | set KEY | assign KEY | import FILE");
}

// --- HTTP ----------------------------------------------------------------------------------------

class Api {
  private readonly server: string;
  private readonly token: string | null;

  constructor(server: string, token: string | null) {
    this.server = server;
    this.token = token;
  }

  call(method: string, path: string, body?: unknown): Promise<unknown> {
    return this.request(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? {} : { "content-type": "application/json" });
  }

  /** A response to read as a stream (a CSV export); errors are thrown as for call(). */
  async stream(method: string, path: string, body: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(this.server + path, {
        method,
        headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new CliError(EXIT.server, `cannot reach ${this.server}: ${(e as Error).message}`);
    }
    if (res.ok && res.body) return res;
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON
    }
    throw Api.failure(res.status, data);
  }

  private static failure(status: number, data: unknown): CliError {
    const error = (data as { error?: { message?: string } } | null)?.error;
    const code = status === 401 || status === 403 ? EXIT.auth : status === 404 ? EXIT.notFound : status === 409 ? EXIT.conflict : status === 400 || status === 413 || status === 429 ? EXIT.invalid : EXIT.server;
    return new CliError(code, error?.message ?? `HTTP ${status}`, error);
  }

  /** Sends raw bytes (upload chunks). */
  send(method: string, path: string, bytes: Buffer, headers: Record<string, string>): Promise<unknown> {
    return this.request(method, path, bytes, { "content-type": "application/octet-stream", ...headers });
  }

  private async request(method: string, path: string, body: string | Buffer | undefined, headers: Record<string, string>): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(this.server + path, {
        method,
        headers: { ...headers, ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        ...(body !== undefined ? { body } : {}),
      });
    } catch (e) {
      throw new CliError(EXIT.server, `cannot reach ${this.server}: ${(e as Error).message}`);
    }
    const text = await res.text();
    const data = text ? (JSON.parse(text) as unknown) : null;
    if (res.ok) return data;
    throw Api.failure(res.status, data);
  }
}

async function credentials(io: Io): Promise<{ server: string; token: string }> {
  const config = await loadConfig(io);
  const server = (envVar(io.env, "SERVER") ?? config.server)?.replace(/\/$/, "");
  const token = envVar(io.env, "TOKEN") ?? config.token;
  if (!server || !token) throw new CliError(EXIT.auth, 'not signed in: run "coreline login" or set CORELINE_SERVER and CORELINE_TOKEN');
  return { server, token };
}

async function client(io: Io): Promise<Api> {
  const { server, token } = await credentials(io);
  return new Api(server, token);
}

async function loadConfig(io: Io): Promise<Config> {
  try {
    return JSON.parse(await readFile(io.configPath, "utf8")) as Config;
  } catch {
    return {};
  }
}

async function saveConfig(io: Io, config: Config): Promise<void> {
  await mkdir(dirname(io.configPath), { recursive: true });
  await writeFile(io.configPath, JSON.stringify(config, null, 2));
  await chmod(io.configPath, 0o600);
}

// --- Argument helpers ----------------------------------------------------------------------------

type OptionSpec = Record<string, { type: "string" | "boolean"; multiple?: boolean }>;

function parse<T extends OptionSpec>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new CliError(EXIT.usage, (e as Error).message);
  }
}

/** Checks the number of positional arguments; the tuple type lets callers destructure up to three. */
/** `query-field records TYPE ID FIELD` (ADR-0104): the drill-down's filter, with its count and first records. */
async function queryFieldRecords(args: string[], io: Io): Promise<unknown> {
  const usage = "query-field records TYPE ID FIELD [--limit N] [--tz ZONE]";
  const { values, positionals } = parse(args, { limit: { type: "string" }, tz: { type: "string" } });
  const [action, ...rest] = positionals;
  if (action !== "records") throw new CliError(EXIT.usage, usage);
  const [type, id, field] = need(rest, 3, usage);
  const limit = values.limit ? int(values.limit, "--limit") : 100;
  const tz = values.tz ? { timeZone: values.tz } : {};
  const api = await client(io);
  const drill = (await api.call("GET", `/api/records/${enc(type)}/${int(id, "ID")}/query-fields/${enc(field)}${values.tz ? `?timeZone=${enc(values.tz)}` : ""}`)) as { type: string; filter: unknown };
  const { count } = (await api.call("POST", "/api/count", { type: drill.type, filter: drill.filter, ...tz })) as { count: number };
  const { records } = (await api.call("POST", "/api/query", { type: drill.type, filter: drill.filter, sort: [{ field: "id" }], limit, ...tz })) as { records: unknown[] };
  return { ...drill, count, records };
}

function need(positionals: string[], count: number, usage: string): [string, string, string] {
  if (positionals.length !== count) throw new CliError(EXIT.usage, `usage: coreline ${usage}`);
  return positionals as [string, string, string];
}

function positional(args: string[], count: number, usage: string): [string, string, string] {
  return need(parse(args, {}).positionals, count, usage);
}

const enc = encodeURIComponent;

function int(value: string, what: string): number {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new CliError(EXIT.usage, `${what} must be a whole number, got "${value}"`);
  return n;
}

function bool(value: string, what: string): boolean {
  if (value !== "true" && value !== "false") throw new CliError(EXIT.usage, `${what} must be true or false`);
  return value === "true";
}

/** "shot:12" -> { type: "shot", id: 12 } */
function refOf(value: string): { type: string; id: number } {
  const m = /^([a-z][a-z0-9_]*):(\d+)$/.exec(value);
  if (!m) throw new CliError(EXIT.usage, `expected type:id, got "${value}"`);
  return { type: m[1]!, id: Number(m[2]) };
}

/** "due,-priority" -> [{ field: "due" }, { field: "priority", dir: "desc" }] */
function sortOf(value: string): Array<{ field: string; dir?: "desc" }> {
  return value.split(",").map((f) => (f.startsWith("-") ? { field: f.slice(1), dir: "desc" as const } : { field: f }));
}

function jsonOrText(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Inline JSON, @file, or - for stdin. */
async function json(value: string, io: Io): Promise<unknown> {
  const text = value === "-" ? await io.readStdin() : value.startsWith("@") ? await readFile(value.slice(1), "utf8") : value;
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new CliError(EXIT.usage, `invalid JSON: ${(e as Error).message}`);
  }
}

/** An ISO 8601 time from a date ("2026-12-15", its start in UTC) or a date-time with an offset. */
function isoTime(text: string, flag: string): string {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text;
  if (Number.isNaN(Date.parse(t)) || !/(Z|[+-]\d{2}:?\d{2})$/.test(t)) throw new CliError(EXIT.usage, `${flag}: give a date (2026-12-15) or a date-time with an offset (2026-12-15T09:00:00+01:00)`);
  return new Date(t).toISOString();
}

/** `formula check` (ADR-0093): the server's check of a formula, with a pointer under each error's place. */
async function formula(args: string[], io: Io): Promise<unknown> {
  const [sub, ...more] = args;
  if (sub !== "check") throw new CliError(EXIT.usage, "formula check TYPE 'EXPR' [--field KEY] [--id ID...] [--tz ZONE]");
  const { values, positionals } = parse(more, { field: { type: "string" }, id: { type: "string", multiple: true }, tz: { type: "string" } });
  const [type, source] = need(positionals, 2, "formula check TYPE 'EXPR' [--field KEY] [--id ID...] [--tz ZONE]");
  const r = (await (await client(io)).call("POST", "/api/schema/formula/check", {
    type,
    formula: source,
    ...(values.field ? { field: values.field } : {}),
    ...(values.id?.length ? { sample: values.id.map((x) => int(x, "--id")) } : {}),
    ...(values.tz ? { timeZone: values.tz } : {}),
  })) as { errors?: Array<{ at: number; length: number }> };
  // The formula's line, then a caret under the error's place (a zero length points at one character).
  const pointer = (e: { at: number; length: number }) => `${source}\n${" ".repeat(e.at)}${"^".repeat(Math.max(e.length, 1))}`;
  return { ...r, errors: (r.errors ?? []).map((e) => ({ ...e, pointer: pointer(e) })) };
}
