// Metadata service (ADR-0007): entity types, fields, status lists, and the loaded schema.
// Every metadata change bumps meta_version and writes a "schema" journal event in the same transaction.

import { EMPTY_AUTOMATION, buildAutomation, type AutomationIndex, type RuleRow } from "../automation/rules.ts";
import type pg from "pg";
import { BUILTIN_NAMES, cleanNames, isSystemField, mergeNames, namesPatchProblem, namesProblem, type Names, type SystemField, type UiLanguage } from "@coreline/shared";
import { FIELD_TYPES, LIST_TYPES, formulaTypeOf, type FormulaError, NUMBER_TYPES, PUBLISH_FIELDS, TEXT_TYPES, checkFieldDefault, isEntityRef, minorUnits, type EntityTypeDef, type FieldDef, type FieldType, type Schema } from "@coreline/shared";
import type { FieldStorage, StorageResolver } from "../filter/compile.ts";
import { appendEvents, inTransaction, notifyEvents, type NewEvent } from "../journal.ts";
import { checkThumbnailSources, thumbnailSources, type ThumbnailSource } from "./thumbnail.ts";
import { isRollupShape } from "../tasks/rollup-rule.ts";
import { checkQuerySpec, queryReferences, QuerySpecError, type QuerySpec } from "../data/query-fields.ts";
import { checkFormulaDefinition, formulasBrokenBy, formulasReading, loadFormulas, type FormulaDefinition } from "./formulas.ts";

export const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** Field keys taken by built-in fields and system columns. */
/**
 * Words the web client uses as pages under a project (`/projects/:id/trash`, ADR-0077), where a type's key would sit:
 * a type with one of these keys could not open its grid there.
 */
export const RESERVED_TYPE_KEYS = new Set(["notes", "workload", "trash", "dashboards", "budget"]);
export const RESERVED_FIELD_KEYS = new Set(["id", "project", "created_at", "updated_at", "created_by", "updated_by", "version", "data", "deleted_at"]);
const NOT_FILTERABLE: ReadonlySet<FieldType> = new Set(["longtext", "file", "image", "date_ranges", "link_terms"]);

export class MetaError extends Error {}

/** A refused formula (ADR-0093): the errors with their positions, for the admin panel; the message joins their texts. */
export class FormulaCheckError extends MetaError {
  readonly errors: FormulaError[];
  constructor(field: string, errors: FormulaError[]) {
    super(`formula of "${field}": ${errors.map((e) => e.message).join(" ")}`);
    this.errors = errors;
  }
}

export interface EntityTypeInput {
  key: string;
  label: string;
  labelPlural?: string;
  projectScoped?: boolean;
  description?: string;
  core?: boolean;
  projectDefault?: boolean;
  searchable?: boolean;
  /** Adds an image field "thumbnail" (default true, ADR-0028). */
  thumbnailField?: boolean;
  /** Translations of the label and the plural label (ADR-0119). */
  names?: Names;
  pluralNames?: Names;
}

export interface FieldInput {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  filterable?: boolean;
  /**
   * entity / multi_entity: { targets }; enum / multi_enum: { values: [{ key, label, color?, hidden? }] };
   * status: { statusList }; number / currency: { decimals? }; currency: { currency }; timecode: { fps };
   * any type but file and image: { default } (ADR-0030)
   */
  settings?: Record<string, unknown>;
  description?: string;
  /** Project-scoped types: used in projects that did not switch the field (default true, ADR-0031). */
  projectDefault?: boolean;
  /** Translations of the label (ADR-0119). */
  names?: Names;
}

export interface StatusListInput {
  key: string;
  label: string;
  names?: Names;
  statuses: Array<{ key: string; label: string; color?: string; hidden?: boolean; names?: Names }>;
}

export interface FieldMeta {
  def: FieldDef;
  label: string;
  required: boolean;
  filterable: boolean;
  storage: FieldStorage;
  /** Built-in fields map to system columns and cannot be changed. */
  builtin: boolean;
  description: string;
  /** No two live records hold the same value (per project for project-scoped types). */
  unique: boolean;
  settings: Record<string, unknown>;
  /** Used in projects that did not switch the field themselves (project-scoped types, ADR-0031). */
  projectDefault: boolean;
  /** Why the field is used in every project whatever the switches say, or null when it can be switched. */
  alwaysOn: AlwaysOn | null;
  /** Translations of the label (ADR-0119); absent or empty: none. */
  names?: Names;
  /** The stored label, on a localized copy whose `label` is a translation (ADR-0119). */
  primaryLabel?: string;
}

/** Reasons a field of a project-scoped type cannot be switched off in a project (ADR-0031). */
export type AlwaysOn = "builtin" | "required" | "display" | "thumbnail" | "publish";

const ALWAYS_ON_TEXT: Record<AlwaysOn, string> = {
  builtin: "a built-in field",
  required: "required",
  display: "the display field",
  thumbnail: "a thumbnail source",
  publish: "needed to record publishes",
};

export interface EntityTypeMeta {
  key: string;
  label: string;
  labelPlural: string;
  projectScoped: boolean;
  table: string;
  fields: ReadonlyMap<string, FieldMeta>;
  description: string;
  /** Base types cannot be retired or disabled in a project (ADR-0019). */
  core: boolean;
  /** Enabled in projects that did not switch the type themselves. */
  projectDefault: boolean;
  /** Included in global search. */
  searchable: boolean;
  /** The field that names a record (search results, pickers); null when the type has no text field. */
  displayField: string | null;
  /** Thumbnail sources as set; null: the type's "thumbnail" or first image field (ADR-0028). */
  thumbnail: ThumbnailSource[] | null;
  /** Translations of the label and the plural label (ADR-0119). */
  names?: Names;
  pluralNames?: Names;
  /** The stored label, on a localized copy whose `label` is a translation (ADR-0119). */
  primaryLabel?: string;
}

export interface StatusMeta {
  key: string;
  label: string;
  color: string;
  hidden: boolean;
  names?: Names;
  /** The stored label, on a localized copy whose `label` is a translation (ADR-0119). */
  primaryLabel?: string;
}

/** A status list as loaded: its label (and translations, ADR-0119) and statuses in order. */
export interface StatusListMeta {
  label: string;
  names?: Names;
  primaryLabel?: string;
  statuses: StatusMeta[];
}

export interface LoadedSchema {
  version: number;
  types: ReadonlyMap<string, EntityTypeMeta>;
  /** Filter-language view of the schema. */
  schema: Schema;
  storage: StorageResolver;
  statusLists: ReadonlyMap<string, StatusListMeta>;
  /**
   * The language the labels are in (ADR-0119): absent or null on the schema as stored (primary names); a UI language on
   * the copy `localizeSchema` makes for readers of that language.
   */
  language?: UiLanguage | null;
  /** Whether a project-scoped type takes new records in a project (core types always do). */
  enabledIn(projectId: number, type: string): boolean;
  /** The switch set for a type in a project, or null when the project follows the type's default. */
  switchIn(projectId: number, type: string): boolean | null;
  /** Whether a field takes values in a project (ADR-0031): false only when switched off there (directly or by default). */
  fieldEnabledIn(projectId: number, type: string, field: string): boolean;
  /** The switch set for a field in a project, or null when the project follows the field's default. */
  fieldSwitchIn(projectId: number, type: string, field: string): boolean | null;
  /** Automation rules compiled for this schema version (ADR-0087). */
  automation: AutomationIndex;
}

export interface EntityTypePatch {
  label?: string;
  labelPlural?: string;
  description?: string;
  core?: boolean;
  projectDefault?: boolean;
  searchable?: boolean;
  displayField?: string | null;
  thumbnail?: ThumbnailSource[] | null;
  /** Translations to set (a string) or remove (null or ""); other languages stay (ADR-0119). */
  names?: Record<string, string | null>;
  pluralNames?: Record<string, string | null>;
}

export interface FieldPatch {
  label?: string;
  description?: string;
  required?: boolean;
  unique?: boolean;
  /** Project-scoped types only (ADR-0031). */
  projectDefault?: boolean;
  /** Only settings that may change: choices (full list), added link targets, decimals, currency, fps, default (null removes it). */
  settings?: Record<string, unknown>;
  /** Formula fields only (ADR-0093): another of the field types the formula's result allows. */
  type?: FieldType;
  /** Translations to set (a string) or remove (null or ""); other languages stay (ADR-0119). */
  names?: Record<string, string | null>;
}

export interface ChoiceInput {
  key: string;
  label: string;
  color?: string;
  hidden?: boolean;
  /** Translations of the label (ADR-0119): the whole map, since a choice list is always sent whole. */
  names?: Names;
}

/** Field types that can be unique: single plain values. */
const UNIQUE_TYPES: ReadonlySet<FieldType> = new Set(["text", "url", "email", ...NUMBER_TYPES, "date"]);

export const PROJECT_TYPE = "project";
export const tableFor = (key: string) => `e_${key}`;
const columnFor = (key: string) => `f_${key}`;

/** The queries `MetaService.load` runs, in its destructuring order. */
const LOAD_QUERIES = [
  "SELECT version FROM meta_version",
  "SELECT * FROM entity_types WHERE deleted_at IS NULL ORDER BY key",
  "SELECT * FROM fields WHERE deleted_at IS NULL ORDER BY entity_type, position, key",
  "SELECT list_key, key, label, color, hidden, names FROM statuses ORDER BY list_key, position",
  "SELECT key, label, names FROM status_lists ORDER BY key",
  "SELECT project_id, entity_type, enabled FROM project_entity_types",
  "SELECT project_id, entity_type, field, enabled FROM project_fields",
  // Publish types any project may publish to (ADR-0016): the latest studio configuration's, each project's latest
  // override's own, and those of the studio versions overrides are pinned to.
  `WITH latest AS (
       SELECT DISTINCT ON (coalesce(project_id, 0)) doc FROM pipeline_configs ORDER BY coalesce(project_id, 0), id DESC
     )
     SELECT doc->'publish'->>'entityType' AS type FROM latest WHERE doc->'publish'->>'entityType' IS NOT NULL
     UNION
     SELECT s.doc->'publish'->>'entityType' FROM latest o
       JOIN pipeline_configs s ON s.project_id IS NULL AND jsonb_typeof(o.doc->'base') = 'number' AND s.id = (o.doc->>'base')::bigint
       WHERE s.doc->'publish'->>'entityType' IS NOT NULL`,
  // Rule edits move meta_version (ADR-0087), so the rules are always those of this version.
  "SELECT * FROM automation_rules WHERE deleted_at IS NULL ORDER BY position, id",
  // Administrators' names of system columns (ADR-0122).
  "SELECT entity_type, key, label, names FROM builtin_field_names",
];

export class MetaService {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  /** Creates the built-in project type if it does not exist. Idempotent; called at server start. */
  async ensureBuiltins(): Promise<void> {
    const exists = await this.pool.query("SELECT 1 FROM entity_types WHERE key = $1", [PROJECT_TYPE]);
    if (exists.rowCount) return;
    // Built-in names in every UI language (ADR-0122).
    const { projectType, projectTypePlural, projectName } = BUILTIN_NAMES;
    await this.createEntityType(null, { key: PROJECT_TYPE, label: projectType.label, names: projectType.names, labelPlural: projectTypePlural.label, pluralNames: projectTypePlural.names, projectScoped: false });
    await this.createField(null, PROJECT_TYPE, { key: "name", label: projectName.label, names: projectName.names, type: "text", required: true, filterable: true });
  }

  async createStatusList(actorId: number | null, input: StatusListInput): Promise<void> {
    checkKey(input.key, "status list");
    if (input.statuses.length === 0) throw new MetaError("a status list needs at least one status");
    const names = checkedNames(input.names, `status list "${input.key}"`);
    const keys = new Set<string>();
    for (const s of input.statuses) {
      checkKey(s.key, "status");
      if (keys.has(s.key)) throw new MetaError(`duplicate status "${s.key}"`);
      keys.add(s.key);
      checkedNames(s.names, `status "${s.key}"`);
    }
    const statuses = input.statuses.map((s) => withNames(s));
    await inTransaction(this.pool, async (c) => {
      await c.query("INSERT INTO status_lists (key, label, names) VALUES ($1, $2, $3)", [input.key, input.label, names]);
      for (const [i, s] of statuses.entries()) {
        await c.query("INSERT INTO statuses (list_key, key, label, color, position, hidden, names) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
          input.key,
          s.key,
          s.label,
          s.color ?? "#888888",
          i,
          s.hidden ?? false,
          s.names ?? {},
        ]);
      }
      await schemaEvent(c, actorId, { status_list: [null, withNames({ ...input, names, statuses })] }, await statusListUsers(c, input.key));
    });
  }

  async createEntityType(actorId: number | null, input: EntityTypeInput): Promise<void> {
    checkKey(input.key, "entity type");
    if (RESERVED_TYPE_KEYS.has(input.key)) throw new MetaError(`"${input.key}" is the name of a page under a project; choose another key`);
    const projectScoped = input.projectScoped ?? true;
    if (projectScoped && input.key === PROJECT_TYPE) throw new MetaError("the project type cannot be project-scoped");
    const table = tableFor(input.key);
    const names = checkedNames(input.names, `entity type "${input.key}"`);
    const pluralNames = checkedNames(input.pluralNames, `entity type "${input.key}" (plural)`);
    await inTransaction(this.pool, async (c) => {
      const dup = await c.query("SELECT 1 FROM entity_types WHERE key = $1", [input.key]);
      if (dup.rowCount) throw new MetaError(`entity type "${input.key}" already exists`);
      if (projectScoped) {
        const p = await c.query("SELECT 1 FROM entity_types WHERE key = $1 AND deleted_at IS NULL", [PROJECT_TYPE]);
        if (!p.rowCount) throw new MetaError("create the project type first (ensureBuiltins)");
      }
      await c.query(
        `INSERT INTO entity_types (key, label, label_plural, project_scoped, table_name, description, core, project_default, searchable, names, plural_names)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [input.key, input.label, input.labelPlural ?? input.label, projectScoped, table, input.description ?? "", input.core ?? false, input.projectDefault ?? true, input.searchable ?? true, names, pluralNames],
      );
      const thumbnail = input.thumbnailField ?? true;
      const thumbName = BUILTIN_NAMES.thumbnail;
      if (thumbnail) {
        await c.query(
          `INSERT INTO fields (entity_type, key, label, type, settings, required, filterable, storage, column_name, position, description, names)
           VALUES ($1, 'thumbnail', $2, 'image', '{}', false, false, 'json', NULL, 0, '', $3)`,
          [input.key, thumbName.label, thumbName.names],
        );
      }
      await c.query(`CREATE TABLE "${table}" (
        id          bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        project_id  bigint ${projectScoped ? "NOT NULL" : ""},
        version     integer     NOT NULL DEFAULT 1,
        created_at  timestamptz NOT NULL DEFAULT now(),
        updated_at  timestamptz NOT NULL DEFAULT now(),
        created_by  bigint,
        updated_by  bigint,
        deleted_at  timestamptz,
        deleted_by  bigint,
        deleted_via text,
        data        jsonb       NOT NULL DEFAULT '{}'
      )`);
      await c.query(
        `CREATE INDEX "${table}_updated" ON "${table}" (${projectScoped ? "project_id, " : ""}updated_at DESC, id DESC) WHERE deleted_at IS NULL`,
      );
      // The Trash list and restoring what went with a record (ADR-0076).
      await c.query(`CREATE INDEX "trash_${table}" ON "${table}" (deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL`);
      await c.query(`CREATE INDEX "trash_via_${table}" ON "${table}" (deleted_via) WHERE deleted_via IS NOT NULL`);
      const { thumbnailField: _, names: _n, pluralNames: _p, ...created } = input;
      await schemaEvent(c, actorId, {
        entity_type: [null, { ...created, projectScoped, ...(Object.keys(names).length ? { names } : {}), ...(Object.keys(pluralNames).length ? { pluralNames } : {}) }],
        ...(thumbnail ? { field: [null, { entityType: input.key, key: "thumbnail", label: thumbName.label, names: thumbName.names, type: "image", settings: {} }] } : {}),
      }, [input.key]);
    });
  }

  /** Adds a field. Filterable fields get a real column now and their index right after the commit. */
  async createField(actorId: number | null, entityType: string, input: FieldInput): Promise<void> {
    checkKey(input.key, "field");
    if (RESERVED_FIELD_KEYS.has(input.key)) throw new MetaError(`"${input.key}" is a built-in field`);
    if (input.settings?.query !== undefined) return this.createQueryField(actorId, entityType, input);
    if (input.settings?.formula !== undefined) return this.createFormulaField(actorId, entityType, input);
    if (input.type === undefined) throw new MetaError("a field needs a type (only a query field derives it)");
    if (!(FIELD_TYPES as readonly string[]).includes(input.type)) throw new MetaError(`unknown field type "${input.type}"`);
    const filterable = input.filterable ?? false;
    if (filterable && NOT_FILTERABLE.has(input.type)) throw new MetaError(`${input.type} fields cannot be filterable`);
    // A required field with projectDefault false is accepted (exports of such fields carry both): it is used in every
    // project while it is required, and the default applies again if it stops being required (ADR-0031).
    const settings = { ...(input.settings ?? {}) };
    const names = checkedNames(input.names, `field "${input.key}"`);
    const indexes: string[] = [];

    await inTransaction(this.pool, async (c) => {
      const t = await c.query("SELECT table_name, project_scoped FROM entity_types WHERE key = $1 AND deleted_at IS NULL", [entityType]);
      if (!t.rowCount) throw new MetaError(`unknown entity type "${entityType}"`);
      const table: string = t.rows[0].table_name;
      const projectScoped: boolean = t.rows[0].project_scoped;
      if (input.projectDefault !== undefined && !projectScoped) throw new MetaError(`"${entityType}" is not project-scoped; its fields are used in every project`);
      const dup = await c.query("SELECT 1 FROM fields WHERE entity_type = $1 AND key = $2", [entityType, input.key]);
      if (dup.rowCount) throw new MetaError(`field "${input.key}" already exists on "${entityType}"`);
      await checkSettings(c, input.type, settings);
      checkFlags(settings, input.required ?? false, false);
      if ("default" in settings) {
        const value = await checkDefault(c, input.type, settings, settings.default);
        if (value === null) delete settings.default;
        else settings.default = value;
      }

      let column: string | null = null;
      if (filterable) {
        column = columnFor(input.key);
        const targets = (settings.targets as string[] | undefined) ?? [];
        for (const [name, sqlType] of columnsFor(input.type, column, targets.length)) {
          await c.query(`ALTER TABLE "${table}" ADD COLUMN "${name}" ${sqlType}`);
        }
        indexes.push(...indexDdl(table, input.type, column, targets.length, projectScoped));
      }
      const position = Number((await c.query("SELECT count(*) FROM fields WHERE entity_type = $1", [entityType])).rows[0].count);
      await c.query(
        `INSERT INTO fields (entity_type, key, label, type, settings, required, filterable, storage, column_name, position, description, project_default, names)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [entityType, input.key, input.label, input.type, settings, input.required ?? false, filterable, column ? "column" : "json", column, position, input.description ?? "", input.projectDefault ?? true, names],
      );
      await schemaEvent(c, actorId, { field: [null, withNames({ entityType, ...input, settings, names })] }, [entityType]);
    });

    // Concurrent builds cannot run inside a transaction and do not block writes on large tables.
    for (const ddl of indexes) await this.pool.query(ddl);
  }

  /**
   * Adds a query field (ADR-0070): no column and no data, a definition in settings.query. Its type is derived from
   * the definition; a given type must match it.
   */
  private async createQueryField(actorId: number | null, entityType: string, input: FieldInput): Promise<void> {
    const { query, ...rest } = input.settings ?? {};
    if (Object.keys(rest).length) throw new MetaError(`a query field takes only settings.query, not ${Object.keys(rest).map((k) => `"${k}"`).join(", ")}`);
    if (input.filterable || input.required) throw new MetaError("a query field is computed: it cannot be filterable (a stored column) or required");
    const derived = checkQuery(await this.load(), entityType, query);
    if (input.type !== undefined && input.type !== derived.type) throw new MetaError(`a query field's type is derived from its definition: ${derived.type}, not ${input.type}`);
    const names = checkedNames(input.names, `field "${input.key}"`);
    await inTransaction(this.pool, async (c) => {
      const t = await c.query("SELECT project_scoped FROM entity_types WHERE key = $1 AND deleted_at IS NULL", [entityType]);
      if (!t.rowCount) throw new MetaError(`unknown entity type "${entityType}"`);
      if (input.projectDefault !== undefined && !t.rows[0].project_scoped) throw new MetaError(`"${entityType}" is not project-scoped; its fields are used in every project`);
      const dup = await c.query("SELECT 1 FROM fields WHERE entity_type = $1 AND key = $2", [entityType, input.key]);
      if (dup.rowCount) throw new MetaError(`field "${input.key}" already exists on "${entityType}"`);
      const position = Number((await c.query("SELECT count(*) FROM fields WHERE entity_type = $1", [entityType])).rows[0].count);
      const settings = { query: derived.spec };
      await c.query(
        `INSERT INTO fields (entity_type, key, label, type, settings, required, filterable, storage, column_name, position, description, project_default, names)
         VALUES ($1, $2, $3, $4, $5, false, false, 'query', NULL, $6, $7, $8, $9)`,
        [entityType, input.key, input.label, derived.type, settings, position, input.description ?? "", input.projectDefault ?? true, names],
      );
      // The child type's version moves too: views of it never change, but clients that cache the schema per type do.
      await schemaEvent(c, actorId, { field: [null, withNames({ entityType, ...input, type: derived.type, settings, names })] }, [entityType, derived.spec.type]);
    });
  }

  /**
   * Adds a formula field (ADR-0093): no column and no data, the source in settings.formula. The field's type is one
   * the formula's result allows, the first by default; number types keep their display settings.
   */
  private async createFormulaField(actorId: number | null, entityType: string, input: FieldInput): Promise<void> {
    const { formula, ...rest } = input.settings ?? {};
    if (input.filterable || input.required) throw new MetaError("a formula field is computed: it cannot be filterable (a stored column) or required");
    const loaded = await this.load();
    if (!loaded.types.has(entityType)) throw new MetaError(`unknown entity type "${entityType}"`);
    const def = formulaDefinition(loaded, entityType, null, input.key, formula);
    const type = input.type ?? def.allowedTypes[0]!;
    const settings = formulaSettings(type, def, rest, formula as string);
    const names = checkedNames(input.names, `field "${input.key}"`);
    await inTransaction(this.pool, async (c) => {
      const t = await c.query("SELECT project_scoped FROM entity_types WHERE key = $1 AND deleted_at IS NULL", [entityType]);
      if (!t.rowCount) throw new MetaError(`unknown entity type "${entityType}"`);
      if (input.projectDefault !== undefined && !t.rows[0].project_scoped) throw new MetaError(`"${entityType}" is not project-scoped; its fields are used in every project`);
      const dup = await c.query("SELECT 1 FROM fields WHERE entity_type = $1 AND key = $2", [entityType, input.key]);
      if (dup.rowCount) throw new MetaError(`field "${input.key}" already exists on "${entityType}"`);
      await checkSettings(c, type, settings);
      const position = Number((await c.query("SELECT count(*) FROM fields WHERE entity_type = $1", [entityType])).rows[0].count);
      await c.query(
        `INSERT INTO fields (entity_type, key, label, type, settings, required, filterable, storage, column_name, position, description, project_default, names)
         VALUES ($1, $2, $3, $4, $5, false, false, 'formula', NULL, $6, $7, $8, $9)`,
        [entityType, input.key, input.label, type, settings, position, input.description ?? "", input.projectDefault ?? true, names],
      );
      await schemaEvent(c, actorId, { field: [null, withNames({ entityType, ...input, type, settings, names })] }, formulaTypes(entityType, def));
    });
  }

  /** A formula field's label, description, project default, source, type and display settings (ADR-0093). */
  private async updateFormulaField(actorId: number | null, entityType: string, key: string, patch: FieldPatch, loaded: LoadedSchema): Promise<void> {
    if (patch.required || patch.unique) throw new MetaError("a formula field is computed: it cannot be required or unique");
    const current = loaded.types.get(entityType)!.fields.get(key)!;
    if (current.storage.kind !== "formula") throw new Error("not a formula field");
    const { formula, ...rest } = patch.settings ?? {};
    const source = formula === undefined ? current.storage.source : formula;
    const def = formulaDefinition(loaded, entityType, key, key, source);
    const keepType = def.allowedTypes.includes(current.def.type) ? current.def.type : def.allowedTypes[0]!;
    const type = patch.type ?? keepType;
    // Other formulas were checked against this field's value type: it may change only while none reads the field.
    const readers = formulasReading(loaded, entityType, key, { type: entityType, key });
    if (formulaTypeOf({ key, type }) !== formulaTypeOf(current.def) && readers.length)
      throw new MetaError(`"${entityType}.${key}" would change its value type: formula ${readers.join(", ")} reads it; change that formula first`);
    const broken = formulasBrokenBy(loaded, entityType, key, def.formula);
    if (broken.length) throw new MetaError(`formula ${broken.join(", ")} reads "${entityType}.${key}" and would stop checking (a cycle, or too deep or too large)`);
    // Display settings carry over while the type keeps them; a new type starts from what the patch gives.
    const kept = type === current.def.type ? Object.fromEntries(Object.entries(current.settings).filter(([k]) => k !== "formula")) : {};
    const merged = { ...kept, ...rest };
    for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
    const settings = formulaSettings(type, def, merged, source as string);
    await inTransaction(this.pool, async (c) => {
      const t = await this.liveType(c, entityType);
      const f = (await c.query("SELECT * FROM fields WHERE entity_type = $1 AND key = $2 AND deleted_at IS NULL FOR UPDATE", [entityType, key])).rows[0];
      if (!f) throw new MetaError(`unknown field "${key}" on "${entityType}"`);
      if (patch.projectDefault !== undefined && !t.project_scoped) throw new MetaError(`"${entityType}" is not project-scoped; its fields are used in every project`);
      await checkSettings(c, type, settings);
      const sets: Array<[string, unknown]> = [];
      if (patch.label !== undefined) sets.push(["label", patch.label]);
      if (patch.names !== undefined) sets.push(["names", patchedNames(f.names, patch.names, `field "${key}"`)]);
      if (patch.description !== undefined) sets.push(["description", patch.description]);
      if (patch.projectDefault !== undefined) sets.push(["project_default", patch.projectDefault]);
      if (patch.settings !== undefined || patch.type !== undefined) sets.push(["settings", settings], ["type", type]);
      if (!sets.length) throw new MetaError("nothing to change");
      await c.query(`UPDATE fields SET ${sets.map(([k], i) => `${k} = $${i + 3}`).join(", ")}, updated_at = now() WHERE entity_type = $1 AND key = $2`, [entityType, key, ...sets.map(([, v]) => v)]);
      const before = current.storage.kind === "formula" && current.storage.checked ? { reads: current.storage.reads, hops: current.storage.hops } : { reads: [], hops: [] };
      // And the types of formulas that read this one: their values change with it (ADR-0060).
      const types = [...formulaTypes(entityType, def), ...before.reads.map((r) => r.type), ...before.hops, ...readers.map((r) => r.split(".")[0]!)];
      await schemaEvent(
        c,
        actorId,
        { field: [{ entityType, key, label: f.label, type: f.type, settings: f.settings, names: f.names }, { entityType, key, ...patch, type, settings }] },
        [...new Set(types)],
      );
    });
  }

  /**
   * Refuses to retire a type or field, or change a field, that a live query field (ADR-0070) or formula field
   * (ADR-0093) reads. `field` null: the type itself.
   */
  private async checkQueryUse(type: string, field: string | null, what: string): Promise<void> {
    const schema = await this.load();
    const formulas = formulasReading(schema, type, field, field === null ? undefined : { type, key: field });
    if (formulas.length) throw new MetaError(`${what}: formula ${formulas.join(", ")} reads it; change or retire that field first`);
    for (const t of schema.types.values())
      for (const f of t.fields.values()) {
        if (f.storage.kind !== "query" || (t.key === type && f.def.key === field)) continue;
        if (queryReferences(schema, f.storage.spec).some((r) => r.type === type && (field === null ? true : r.field === field)))
          throw new MetaError(`${what}: query field ${t.key}.${f.def.key} reads it; change or retire that field first`);
      }
  }

  // --- Editing (ADR-0019) -----------------------------------------------------------------------

  async updateEntityType(actorId: number | null, key: string, patch: EntityTypePatch): Promise<void> {
    if (patch.thumbnail !== undefined && patch.thumbnail !== null) {
      const errors = checkThumbnailSources(await this.load(), key, patch.thumbnail);
      if (errors.length) throw new MetaError(errors.join("; "));
    }
    await inTransaction(this.pool, async (c) => {
      const t = await this.liveType(c, key);
      if (patch.displayField !== undefined && patch.displayField !== null) {
        const f = await c.query("SELECT type, settings FROM fields WHERE entity_type = $1 AND key = $2 AND deleted_at IS NULL AND storage NOT IN ('query', 'formula')", [key, patch.displayField]);
        if (!f.rowCount || !TEXT_TYPES.has(f.rows[0].type)) throw new MetaError(`display field "${patch.displayField}" must be a text field of "${key}"`);
        if (f.rows[0].settings?.finance === true || f.rows[0].settings?.readOnly === true) throw new MetaError("a finance or read-only field cannot be the display field");
      }
      if (patch.core === false && key === PROJECT_TYPE) throw new MetaError("the project type is always a base type");
      const sets: Record<string, unknown> = {
        label: patch.label,
        label_plural: patch.labelPlural,
        description: patch.description,
        core: patch.core,
        project_default: patch.projectDefault,
        searchable: patch.searchable,
      };
      const cols = Object.entries(sets).filter(([, v]) => v !== undefined);
      if (patch.names !== undefined) cols.push(["names", patchedNames(t.names, patch.names, `entity type "${key}"`)]);
      if (patch.pluralNames !== undefined) cols.push(["plural_names", patchedNames(t.plural_names, patch.pluralNames, `entity type "${key}" (plural)`)]);
      if ("displayField" in patch) cols.push(["display_field", patch.displayField]);
      if ("thumbnail" in patch) cols.push(["thumbnail", patch.thumbnail === null ? null : JSON.stringify(patch.thumbnail)]);
      if (!cols.length) throw new MetaError("nothing to change");
      await c.query(`UPDATE entity_types SET ${cols.map(([k], i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE key = $1`, [key, ...cols.map(([, v]) => v)]);
      await schemaEvent(c, actorId, { entity_type: [{ key, label: t.label, ...(patch.names !== undefined ? { names: t.names } : {}), ...(patch.pluralNames !== undefined ? { pluralNames: t.plural_names } : {}) }, { key, ...patch }] }, [key]);
    });
  }

  /** Hides a type and its records; its data stays and restoreEntityType brings it back. */
  async retireEntityType(actorId: number | null, key: string): Promise<void> {
    await inTransaction(this.pool, async (c) => {
      const t = await this.liveType(c, key);
      if (key === PROJECT_TYPE || t.core) throw new MetaError(`"${key}" is a base type and cannot be retired`);
      await this.checkQueryUse(key, null, `"${key}" cannot be retired`);
      await c.query("UPDATE entity_types SET deleted_at = now(), updated_at = now() WHERE key = $1", [key]);
      await schemaEvent(c, actorId, { entity_type: [{ key }, null], retired: true }, [key]);
    });
  }

  async restoreEntityType(actorId: number | null, key: string): Promise<void> {
    await inTransaction(this.pool, async (c) => {
      const r = await c.query("UPDATE entity_types SET deleted_at = NULL, updated_at = now() WHERE key = $1 AND deleted_at IS NOT NULL", [key]);
      if (!r.rowCount) throw new MetaError(`"${key}" is not a retired entity type`);
      await schemaEvent(c, actorId, { entity_type: [null, { key }], restored: true }, [key]);
    });
  }

  async updateField(actorId: number | null, entityType: string, key: string, patch: FieldPatch): Promise<void> {
    if (isSystemField(key)) return this.updateSystemField(actorId, entityType, key, patch);
    if (RESERVED_FIELD_KEYS.has(key)) throw new MetaError(`"${key}" is a built-in field`);
    // The display field and thumbnail sources are resolved by the loaded schema (ADR-0031).
    const loaded = await this.load();
    const current = loaded.types.get(entityType)?.fields.get(key);
    if (current?.storage.kind === "query") return this.updateQueryField(actorId, entityType, key, patch, loaded);
    if (current?.storage.kind === "formula") return this.updateFormulaField(actorId, entityType, key, patch, loaded);
    if (patch.settings?.query !== undefined) throw new MetaError(`"${key}" is a stored field; only a query field takes settings.query`);
    if (patch.settings?.formula !== undefined) throw new MetaError(`"${key}" is a stored field; only a formula field takes settings.formula`);
    if (patch.type !== undefined) throw new MetaError("only a formula field can change its type");
    const locked = patch.projectDefault === false ? (current?.alwaysOn ?? null) : null;
    let uniqueDdl: string | null = null;
    await inTransaction(this.pool, async (c) => {
      const t = await this.liveType(c, entityType);
      const r = await c.query("SELECT * FROM fields WHERE entity_type = $1 AND key = $2 AND deleted_at IS NULL FOR UPDATE", [entityType, key]);
      const f = r.rows[0];
      if (!f) throw new MetaError(`unknown field "${key}" on "${entityType}"`);
      if (patch.projectDefault !== undefined && !t.project_scoped) throw new MetaError(`"${entityType}" is not project-scoped; its fields are used in every project`);
      if (patch.projectDefault === false) {
        // Required-ness as it will be after this patch; the other reasons come from the loaded schema.
        const reason: AlwaysOn | null = (patch.required ?? f.required) ? "required" : locked === "required" ? null : locked;
        if (reason) throw new MetaError(`${entityType}.${key} is always used: it is ${ALWAYS_ON_TEXT[reason]}`);
      }
      const settings = patch.settings ? await mergeSettings(c, f, patch.settings) : f.settings;
      checkFlags(settings, patch.required ?? f.required, t.display_field === key);
      // A unique field cannot have a default: the second record would clash (ADR-0030).
      if ((patch.unique ?? f.is_unique) && settings.default !== undefined) throw new MetaError("a unique field cannot have a default value");
      if (patch.unique !== undefined && patch.unique !== f.is_unique) {
        if (patch.unique) {
          if (!UNIQUE_TYPES.has(f.type)) throw new MetaError(`${f.type} fields cannot be unique`);
          const expr = f.storage === "column" ? `"${f.column_name}"` : `(data->>'${key}')`;
          const scope = t.project_scoped ? "project_id, " : "";
          const dups = await c.query(
            `SELECT ${expr} AS v, count(*)::int AS n FROM "${t.table_name}" WHERE deleted_at IS NULL AND ${expr} IS NOT NULL GROUP BY ${scope}${expr} HAVING count(*) > 1 ORDER BY n DESC LIMIT 10`,
          );
          if (dups.rowCount) throw new MetaError(`"${key}" has duplicate values, for example ${dups.rows.map((d) => `"${d.v}" (${d.n})`).join(", ")}; fix them first`);
          uniqueDdl = `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "uq_${indexName(t.table_name, key)}" ON "${t.table_name}" (${scope}${expr}) WHERE deleted_at IS NULL`;
        } else {
          uniqueDdl = `DROP INDEX CONCURRENTLY IF EXISTS "uq_${indexName(t.table_name, key)}"`;
        }
      }
      const sets: Array<[string, unknown]> = [];
      if (patch.label !== undefined) sets.push(["label", patch.label]);
      if (patch.names !== undefined) sets.push(["names", patchedNames(f.names, patch.names, `field "${key}"`)]);
      if (patch.description !== undefined) sets.push(["description", patch.description]);
      if (patch.required !== undefined) sets.push(["required", patch.required]);
      if (patch.unique !== undefined) sets.push(["is_unique", patch.unique]);
      if (patch.projectDefault !== undefined) sets.push(["project_default", patch.projectDefault]);
      if (patch.settings) sets.push(["settings", settings]);
      if (!sets.length) throw new MetaError("nothing to change");
      await c.query(`UPDATE fields SET ${sets.map(([k], i) => `${k} = $${i + 3}`).join(", ")}, updated_at = now() WHERE entity_type = $1 AND key = $2`, [
        entityType,
        key,
        ...sets.map(([, v]) => v),
      ]);
      await schemaEvent(c, actorId, { field: [{ entityType, key, label: f.label, required: f.required, unique: f.is_unique, settings: f.settings, names: f.names }, { entityType, key, ...patch, settings }] }, [entityType]);
    });
    // Index builds and drops run outside the transaction so they do not block writes on large tables.
    if (uniqueDdl) await this.pool.query(uniqueDdl);
  }

  /**
   * A system column's label and translations on one type (ADR-0122): nothing else of it changes. The first edit stores
   * the whole current name in builtin_field_names; from then on that row is the name.
   */
  private async updateSystemField(actorId: number | null, entityType: string, key: SystemField, patch: FieldPatch): Promise<void> {
    const other = Object.keys(patch).filter((k) => k !== "label" && k !== "names" && (patch as Record<string, unknown>)[k] !== undefined);
    if (other.length) throw new MetaError(`"${key}" is a built-in field; only its label and names can change`);
    if (patch.label === undefined && patch.names === undefined) throw new MetaError("nothing to change");
    if (patch.label !== undefined && (typeof patch.label !== "string" || !patch.label.trim())) throw new MetaError("label must be a non-empty string");
    await inTransaction(this.pool, async (c) => {
      const t = await this.liveType(c, entityType);
      if (key === "project" && !t.project_scoped) throw new MetaError(`unknown field "${key}" on "${entityType}"`);
      // FOR UPDATE locks nothing before the first edit: two first edits at once are serialized here instead.
      await c.query("SELECT pg_advisory_xact_lock(hashtext('builtin_field_names'), hashtext($1))", [`${entityType}.${key}`]);
      const held = await c.query("SELECT label, names FROM builtin_field_names WHERE entity_type = $1 AND key = $2 FOR UPDATE", [entityType, key]);
      const before = held.rowCount ? { label: held.rows[0].label as string, names: cleanNames(held.rows[0].names) } : await systemFieldName(c, key);
      const after = {
        label: patch.label !== undefined ? patch.label.trim() : before.label,
        names: patch.names !== undefined ? patchedNames(before.names, patch.names, `field "${key}"`) : before.names,
      };
      // Unchanged: nothing is stored, so a built-in name keeps following the catalog (and `project` the project type).
      if (after.label === before.label && JSON.stringify(after.names) === JSON.stringify(before.names)) return;
      await c.query(
        `INSERT INTO builtin_field_names (entity_type, key, label, names) VALUES ($1, $2, $3, $4)
         ON CONFLICT (entity_type, key) DO UPDATE SET label = EXCLUDED.label, names = EXCLUDED.names, updated_at = now()`,
        [entityType, key, after.label, after.names],
      );
      await schemaEvent(c, actorId, { field: [{ entityType, key, ...before }, { entityType, key, ...after }] }, [entityType]);
    });
  }

  /** A query field's label, description, project default and definition; the type follows the definition. */
  private async updateQueryField(actorId: number | null, entityType: string, key: string, patch: FieldPatch, loaded: LoadedSchema): Promise<void> {
    if (patch.required || patch.unique) throw new MetaError("a query field is computed: it cannot be required or unique");
    const { query, ...rest } = patch.settings ?? {};
    if (Object.keys(rest).length) throw new MetaError(`a query field takes only settings.query, not ${Object.keys(rest).map((k) => `"${k}"`).join(", ")}`);
    const derived = query === undefined ? null : checkQuery(loaded, entityType, query);
    // Another query field cannot read this one (no nesting), so a new type cannot break anything else.
    await inTransaction(this.pool, async (c) => {
      const t = await this.liveType(c, entityType);
      const f = (await c.query("SELECT * FROM fields WHERE entity_type = $1 AND key = $2 AND deleted_at IS NULL FOR UPDATE", [entityType, key])).rows[0];
      if (!f) throw new MetaError(`unknown field "${key}" on "${entityType}"`);
      if (patch.projectDefault !== undefined && !t.project_scoped) throw new MetaError(`"${entityType}" is not project-scoped; its fields are used in every project`);
      const sets: Array<[string, unknown]> = [];
      if (patch.label !== undefined) sets.push(["label", patch.label]);
      if (patch.names !== undefined) sets.push(["names", patchedNames(f.names, patch.names, `field "${key}"`)]);
      if (patch.description !== undefined) sets.push(["description", patch.description]);
      if (patch.projectDefault !== undefined) sets.push(["project_default", patch.projectDefault]);
      if (derived) sets.push(["settings", { query: derived.spec }], ["type", derived.type]);
      if (!sets.length) throw new MetaError("nothing to change");
      await c.query(`UPDATE fields SET ${sets.map(([k], i) => `${k} = $${i + 3}`).join(", ")}, updated_at = now() WHERE entity_type = $1 AND key = $2`, [entityType, key, ...sets.map(([, v]) => v)]);
      // Formulas that read the field change with it too (ADR-0093).
      const readers = formulasReading(loaded, entityType, key).map((r) => r.split(".")[0]!);
      const types = [entityType, (f.settings as { query: QuerySpec }).query.type, ...(derived ? [derived.spec.type] : []), ...readers];
      await schemaEvent(
        c,
        actorId,
        { field: [{ entityType, key, label: f.label, type: f.type, settings: f.settings, names: f.names }, { entityType, key, ...patch, ...(derived ? { type: derived.type, settings: { query: derived.spec } } : {}) }] },
        [...new Set(types)],
      );
    });
  }

  async retireField(actorId: number | null, entityType: string, key: string): Promise<void> {
    if (RESERVED_FIELD_KEYS.has(key)) throw new MetaError(`"${key}" is a built-in field`);
    await this.checkQueryUse(entityType, key, `"${entityType}.${key}" cannot be retired`);
    await inTransaction(this.pool, async (c) => {
      await this.liveType(c, entityType);
      const r = await c.query("UPDATE fields SET deleted_at = now(), updated_at = now() WHERE entity_type = $1 AND key = $2 AND deleted_at IS NULL", [entityType, key]);
      if (!r.rowCount) throw new MetaError(`unknown field "${key}" on "${entityType}"`);
      const t = await c.query("SELECT display_field FROM entity_types WHERE key = $1", [entityType]);
      if (t.rows[0].display_field === key) await c.query("UPDATE entity_types SET display_field = NULL WHERE key = $1", [entityType]);
      await schemaEvent(c, actorId, { field: [{ entityType, key }, null], retired: true }, [entityType]);
    });
  }

  async restoreField(actorId: number | null, entityType: string, key: string): Promise<void> {
    // A query field comes back only if its definition still checks (ADR-0070): what it reads may have been retired or
    // unindexed while it was retired.
    const retired = (await this.pool.query("SELECT storage, type, settings FROM fields WHERE entity_type = $1 AND key = $2 AND deleted_at IS NOT NULL", [entityType, key])).rows[0];
    const query = retired?.storage === "query" ? checkQuery(await this.load(), entityType, (retired.settings as { query: unknown }).query).spec : null;
    // So does a formula field (ADR-0093), and what it reads moves too.
    const formula = retired?.storage === "formula" ? formulaDefinition(await this.load(), entityType, key, key, (retired.settings as { formula: unknown }).formula) : null;
    // Its result may have changed type meanwhile (a nested formula edited): the field's type must still be allowed.
    if (formula && !formula.allowedTypes.includes(retired.type))
      throw new MetaError(`"${key}" cannot be restored: its formula now gives values for ${formula.allowedTypes.join(", ")} fields, not ${retired.type}; change what it reads first`);
    await inTransaction(this.pool, async (c) => {
      await this.liveType(c, entityType);
      const r = await c.query("UPDATE fields SET deleted_at = NULL, updated_at = now() WHERE entity_type = $1 AND key = $2 AND deleted_at IS NOT NULL RETURNING type, settings", [entityType, key]);
      if (!r.rowCount) throw new MetaError(`"${key}" is not a retired field of "${entityType}"`);
      // Its default must still be one people can pick (ADR-0030): a target type may have been retired meanwhile.
      const { type, settings } = r.rows[0] as { type: FieldType; settings: Record<string, unknown> };
      if (settings.default !== undefined) {
        try {
          await checkDefault(c, type, settings, settings.default, { records: false });
        } catch (e) {
          if (!(e instanceof MetaError)) throw e;
          throw new MetaError(`"${key}" cannot be restored: its ${e.message}; make that value available again first (unhide it or restore its type)`);
        }
      }
      await schemaEvent(c, actorId, { field: [null, { entityType, key }], restored: true }, query ? [entityType, query.type] : formula ? formulaTypes(entityType, formula) : [entityType]);
    });
  }

  /** Sets the order of fields: the given keys first, in that order; the rest keep their relative order after them. */
  async orderFields(actorId: number | null, entityType: string, keys: string[]): Promise<void> {
    await inTransaction(this.pool, async (c) => {
      await this.liveType(c, entityType);
      const r = await c.query("SELECT key FROM fields WHERE entity_type = $1 AND deleted_at IS NULL ORDER BY position, key", [entityType]);
      const all = r.rows.map((x) => x.key as string);
      for (const k of keys) if (!all.includes(k)) throw new MetaError(`unknown field "${k}" on "${entityType}"`);
      if (new Set(keys).size !== keys.length) throw new MetaError("a field is listed twice");
      const order = [...keys, ...all.filter((k) => !keys.includes(k))];
      for (const [i, k] of order.entries()) await c.query("UPDATE fields SET position = $3 WHERE entity_type = $1 AND key = $2", [entityType, k, i]);
      await schemaEvent(c, actorId, { field_order: [all, order], entityType }, [entityType]);
    });
  }

  /** Replaces a status list's statuses with a full ordered list; existing keys must stay (hide them instead). */
  async updateStatusList(actorId: number | null, key: string, patch: { label?: string; names?: Record<string, string | null>; statuses?: ChoiceInput[] }): Promise<void> {
    await inTransaction(this.pool, async (c) => {
      const l = await c.query("SELECT label, names FROM status_lists WHERE key = $1 FOR UPDATE", [key]);
      if (!l.rowCount) throw new MetaError(`unknown status list "${key}"`);
      const before = (await c.query("SELECT key, label, color, hidden, names FROM statuses WHERE list_key = $1 ORDER BY position", [key])).rows.map((s) => withNames(s));
      if (patch.label !== undefined) await c.query("UPDATE status_lists SET label = $2 WHERE key = $1", [key, patch.label]);
      if (patch.names !== undefined) await c.query("UPDATE status_lists SET names = $2 WHERE key = $1", [key, patchedNames(l.rows[0].names, patch.names, `status list "${key}"`)]);
      if (patch.statuses) {
        checkChoices(patch.statuses, before.map((s) => s.key as string), "status");
        const statuses = keepNames(patch.statuses, before).map((st) => withNames(st));
        patch = { ...patch, statuses };
        // A status that is a field's default stays visible (ADR-0030), retired fields included: they can come back.
        const defaults = await c.query(
          "SELECT entity_type, key, settings->>'default' AS d, deleted_at IS NOT NULL AS retired FROM fields WHERE type = 'status' AND settings->>'statusList' = $1 AND settings ? 'default'",
          [key],
        );
        for (const d of defaults.rows) {
          if (statuses.some((st) => st.key === d.d && st.hidden))
            throw new MetaError(`status "${d.d}" is the default of ${d.entity_type}.${d.key}${d.retired ? " (retired)" : ""}; change that default before hiding it`);
        }
        for (const [i, st] of statuses.entries()) {
          await c.query(
            `INSERT INTO statuses (list_key, key, label, color, position, hidden, names) VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (list_key, key) DO UPDATE SET label = EXCLUDED.label, color = EXCLUDED.color, position = EXCLUDED.position, hidden = EXCLUDED.hidden, names = EXCLUDED.names`,
            [key, st.key, st.label, st.color ?? "#888888", i, st.hidden ?? false, st.names ?? {}],
          );
        }
      }
      await schemaEvent(c, actorId, { status_list: [withNames({ key, label: l.rows[0].label, names: l.rows[0].names, statuses: before }), { key, ...patch }] }, await statusListUsers(c, key));
    });
  }

  /** Switches project-scoped types on or off in a project; null goes back to the type's default. */
  async setProjectEntityTypes(actorId: number | null, projectId: number, changes: Record<string, boolean | null>): Promise<void> {
    await inTransaction(this.pool, async (c) => {
      const p = await c.query(`SELECT 1 FROM "${tableFor(PROJECT_TYPE)}" WHERE id = $1 AND deleted_at IS NULL`, [projectId]);
      if (!p.rowCount) throw new MetaError(`project ${projectId} does not exist`);
      for (const [type, enabled] of Object.entries(changes)) {
        const t = await this.liveType(c, type);
        if (!t.project_scoped) throw new MetaError(`"${type}" is not project-scoped; it is available in every project`);
        if (enabled === false && t.core) throw new MetaError(`"${type}" is a base type and cannot be disabled`);
        if (enabled === null) await c.query("DELETE FROM project_entity_types WHERE project_id = $1 AND entity_type = $2", [projectId, type]);
        else
          await c.query(
            "INSERT INTO project_entity_types (project_id, entity_type, enabled) VALUES ($1, $2, $3) ON CONFLICT (project_id, entity_type) DO UPDATE SET enabled = EXCLUDED.enabled",
            [projectId, type, enabled],
          );
      }
      await schemaEvent(c, actorId, { project_entity_types: [null, { project: projectId, ...changes }] }, Object.keys(changes));
    });
  }

  /**
   * Switches fields of project-scoped types on or off in a project (ADR-0031), keyed "type.field"; null goes back
   * to the field's default. Fields that are always used cannot be switched off; built-in fields not at all.
   */
  async setProjectFields(actorId: number | null, projectId: number, changes: Record<string, boolean | null>): Promise<void> {
    const schema = await this.load();
    const parsed: Array<{ type: string; field: string; enabled: boolean | null }> = [];
    for (const [name, enabled] of Object.entries(changes)) {
      const [type = "", field = "", ...extra] = name.split(".");
      if (!type || !field || extra.length) throw new MetaError(`"${name}" must name a field as type.field`);
      const t = schema.types.get(type);
      if (!t) throw new MetaError(`unknown entity type "${type}"`);
      if (!t.projectScoped) throw new MetaError(`"${type}" is not project-scoped; its fields are used in every project`);
      const f = t.fields.get(field);
      if (!f) throw new MetaError(`unknown field "${field}" on "${type}"`);
      if (f.builtin) throw new MetaError(`${name} is a built-in field and is always used`);
      if (enabled === false && f.alwaysOn) throw new MetaError(`${name} is always used: it is ${ALWAYS_ON_TEXT[f.alwaysOn]}`);
      parsed.push({ type, field, enabled });
    }
    await inTransaction(this.pool, async (c) => {
      const p = await c.query(`SELECT 1 FROM "${tableFor(PROJECT_TYPE)}" WHERE id = $1 AND deleted_at IS NULL`, [projectId]);
      if (!p.rowCount) throw new MetaError(`project ${projectId} does not exist`);
      for (const { type, field, enabled } of parsed) {
        if (enabled === null) await c.query("DELETE FROM project_fields WHERE project_id = $1 AND entity_type = $2 AND field = $3", [projectId, type, field]);
        else
          await c.query(
            `INSERT INTO project_fields (project_id, entity_type, field, enabled) VALUES ($1, $2, $3, $4)
             ON CONFLICT (project_id, entity_type, field) DO UPDATE SET enabled = EXCLUDED.enabled`,
            [projectId, type, field, enabled],
          );
      }
      await schemaEvent(c, actorId, { project_fields: [null, { project: projectId, ...changes }] }, [...new Set(parsed.map((x) => x.type))]);
    });
  }

  /** Retired types and fields, for the admin panel's restore list. */
  async retired(): Promise<{ entityTypes: Array<{ key: string; label: string; retiredAt: string }>; fields: Array<{ entityType: string; key: string; label: string; retiredAt: string }> }> {
    const [t, f] = await Promise.all([
      this.pool.query("SELECT key, label, deleted_at FROM entity_types WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC"),
      this.pool.query("SELECT entity_type, key, label, deleted_at FROM fields WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC"),
    ]);
    return {
      entityTypes: t.rows.map((r) => ({ key: r.key, label: r.label, retiredAt: String(r.deleted_at) })),
      fields: f.rows.map((r) => ({ entityType: r.entity_type, key: r.key, label: r.label, retiredAt: String(r.deleted_at) })),
    };
  }

  private async liveType(
    c: pg.ClientBase,
    key: string,
  ): Promise<{ label: string; core: boolean; project_scoped: boolean; table_name: string; display_field: string | null; names: Names; plural_names: Names }> {
    const r = await c.query("SELECT label, core, project_scoped, table_name, display_field, names, plural_names FROM entity_types WHERE key = $1 AND deleted_at IS NULL", [key]);
    if (!r.rowCount) throw new MetaError(`unknown entity type "${key}"`);
    return r.rows[0];
  }

  async load(): Promise<LoadedSchema> {
    // One snapshot for every table and meta_version (one connection, REPEATABLE READ): read on separate connections, a
    // change committing in between paired its new version with the old rows, and caches keyed by the version (SchemaCache)
    // kept that schema until the next change.
    const c = await this.pool.connect();
    let rows: pg.QueryResult[];
    try {
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      rows = [];
      for (const sql of LOAD_QUERIES) rows.push(await c.query(sql));
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    const [version, typeRows, fieldRows, statusRows, listRows, projectRows, projectFieldRows, publishRows, ruleRows, builtinNameRows] = rows as [pg.QueryResult, pg.QueryResult, pg.QueryResult, pg.QueryResult, pg.QueryResult, pg.QueryResult, pg.QueryResult, pg.QueryResult, pg.QueryResult, pg.QueryResult];
    const statusLists = new Map<string, StatusListMeta>();
    for (const l of listRows.rows) statusLists.set(l.key, withNames({ label: l.label as string, names: l.names as Names, statuses: [] as StatusMeta[] }));
    for (const r of statusRows.rows) statusLists.get(r.list_key)?.statuses.push(withNames({ key: r.key, label: r.label, color: r.color, hidden: r.hidden, names: r.names as Names }));

    const types = new Map<string, EntityTypeMeta>();
    // System columns' names (ADR-0122): an administrator's, else the built-in ones; the project column reads the
    // project type's names.
    const named = new Map<string, { label: string; names: Names }>(builtinNameRows.rows.map((r) => [`${r.entity_type}.${r.key}`, { label: r.label as string, names: cleanNames(r.names) }]));
    const projectRow = typeRows.rows.find((t) => t.key === PROJECT_TYPE);
    const systemName = (type: string, key: SystemField) =>
      named.get(`${type}.${key}`) ??
      (key === "project" ? { label: (projectRow?.label as string | undefined) ?? BUILTIN_NAMES.projectType.label, names: cleanNames(projectRow ? projectRow.names : BUILTIN_NAMES.projectType.names) } : builtinName(key));
    for (const t of typeRows.rows) {
      const fields = new Map<string, FieldMeta>();
      const builtin = (def: FieldDef & { key: SystemField }, column: string) => {
        const { label, names } = systemName(t.key, def.key);
        fields.set(def.key, { def, label, required: false, filterable: true, storage: { kind: "column", column }, builtin: true, description: "", unique: false, settings: {}, projectDefault: true, alwaysOn: "builtin", ...(Object.keys(names).length ? { names } : {}) });
      };
      builtin({ key: "id", type: "number" }, "id");
      builtin({ key: "created_at", type: "datetime" }, "created_at");
      builtin({ key: "updated_at", type: "datetime" }, "updated_at");
      if (t.project_scoped) builtin({ key: "project", type: "entity", targets: [PROJECT_TYPE] }, "project_id");
      types.set(t.key, {
        key: t.key,
        label: t.label,
        labelPlural: t.label_plural,
        projectScoped: t.project_scoped,
        table: t.table_name,
        fields,
        description: t.description,
        core: t.core,
        projectDefault: t.project_default,
        searchable: t.searchable,
        displayField: t.display_field,
        thumbnail: t.thumbnail ?? null,
        ...(Object.keys(t.names ?? {}).length ? { names: t.names as Names } : {}),
        ...(Object.keys(t.plural_names ?? {}).length ? { pluralNames: t.plural_names as Names } : {}),
      });
    }
    for (const f of fieldRows.rows) {
      const type = types.get(f.entity_type);
      if (!type) continue;
      const settings = f.settings as Record<string, unknown>;
      const def: FieldDef = { key: f.key, type: f.type };
      if (Array.isArray(settings.targets)) def.targets = (settings.targets as string[]).filter((t) => types.has(t));
      if (f.type === "enum" || f.type === "multi_enum") def.values = ((settings.values as Array<{ key: string }> | undefined) ?? []).map((v) => v.key);
      if (typeof settings.decimals === "number") def.decimals = settings.decimals;
      // Money rounds to its currency's minor unit unless the field says otherwise (ADR-0088).
      else if (f.type === "currency" && typeof settings.currency === "string") def.decimals = minorUnits(settings.currency);
      if (f.type === "status") def.values = (statusLists.get(settings.statusList as string)?.statuses ?? []).map((s) => s.key);
      // The column layout is fixed when the field is created: a type column exists when it had several targets.
      const multiTarget = ((settings.targets as string[] | undefined)?.length ?? 0) > 1;
      const storage: FieldStorage =
        f.storage === "query"
          ? { kind: "query", spec: (settings as { query: QuerySpec }).query }
          : f.storage === "formula"
          ? { kind: "formula", source: String(settings.formula ?? ""), checked: null, local: false, volatile: false, reads: [], hops: [] }
          : f.storage === "column"
          ? f.type === "entity"
            ? { kind: "column", column: `${f.column_name}_id`, ...(multiTarget ? { typeColumn: `${f.column_name}_type` } : {}) }
            : { kind: "column", column: f.column_name }
          : { kind: "json", key: f.key };
      (type.fields as Map<string, FieldMeta>).set(f.key, {
        def,
        label: f.label,
        required: f.required,
        filterable: f.filterable,
        storage,
        builtin: false,
        description: f.description,
        unique: f.is_unique,
        settings,
        projectDefault: f.project_default,
        alwaysOn: f.required ? "required" : null,
        ...(Object.keys(f.names ?? {}).length ? { names: f.names as Names } : {}),
      });
      if (f.storage === "query" || f.storage === "formula") def.computed = true;
    }
    // Default display field: name, code, or the first text field.
    for (const t of types.values()) {
      if (t.displayField && t.fields.has(t.displayField)) continue;
      const text = [...t.fields.values()].filter((f) => !f.builtin && !f.def.computed && TEXT_TYPES.has(f.def.type) && f.def.type !== "longtext" && f.settings.finance !== true);
      (t as { displayField: string | null }).displayField = (text.find((f) => f.def.key === "name") ?? text.find((f) => f.def.key === "code") ?? text[0])?.def.key ?? null;
    }
    // Fields every project uses whatever the switches say (ADR-0031): what names a record and where its picture is.
    const lock = (type: string, key: string | undefined, reason: AlwaysOn) => {
      const f = types.get(type)?.fields.get(key ?? "");
      if (f && (!f.alwaysOn || f.alwaysOn === "required")) f.alwaysOn = reason;
    };
    // Publishing writes these on every publish record; a project without them could not publish at all.
    for (const r of publishRows.rows) for (const [key, spec] of Object.entries(PUBLISH_FIELDS)) if (spec.required) lock(r.type, key, "publish");
    for (const t of types.values()) {
      if (t.displayField) lock(t.key, t.displayField, "display");
      for (const s of thumbnailSources(t)) {
        if ("field" in s) lock(t.key, s.field, "thumbnail");
        else if ("link" in s) lock(t.key, s.link, "thumbnail");
        else if ("path" in s) lock(t.key, s.path.split(".")[0]?.split(":")[0], "thumbnail");
        else if ("latest" in s) {
          lock(s.latest.type, s.latest.via, "thumbnail");
          lock(s.latest.type, s.latest.field, "thumbnail");
        }
      }
    }

    const schema: Record<string, EntityTypeDef> = {};
    for (const t of types.values()) schema[t.key] = { key: t.key, fields: [...t.fields.values()].map((f) => f.def) };
    // Query fields (ADR-0070) take their type's details from the field they summarize as it is now: its choices,
    // status list, decimals. A definition that no longer checks (a type retired meanwhile) reads as null.
    for (const t of types.values())
      for (const f of t.fields.values()) {
        if (f.storage.kind !== "query") continue;
        try {
          const d = checkQuerySpec({ types, schema }, t.key, f.storage.spec);
          const summarized = d.spec.field ? types.get(d.spec.type)!.fields.get(d.spec.field)!.def : null;
          if (summarized?.values) f.def.values = summarized.values;
          else delete f.def.values;
          if (d.settings.decimals !== undefined) f.def.decimals = d.settings.decimals as number;
          else delete f.def.decimals;
          // The latest record (ADR-0097) links to the child type.
          if (Array.isArray(d.settings.targets)) f.def.targets = d.settings.targets as string[];
          else delete f.def.targets;
          f.settings = { ...d.settings, query: f.storage.spec };
        } catch (e) {
          if (!(e instanceof QuerySpecError)) throw e;
        }
      }
    // Formula fields (ADR-0093): parsed and checked against this schema, classified for realtime.
    loadFormulas(types, schema);
    const storage: StorageResolver = {
      table: (key) => {
        const t = types.get(key);
        if (!t) throw new MetaError(`unknown entity type "${key}"`);
        return `"${t.table}"`;
      },
      field: (key, def) => {
        const f = types.get(key)?.fields.get(def.key);
        if (!f) throw new MetaError(`unknown field "${def.key}" on "${key}"`);
        return f.storage;
      },
    };
    const switched = new Map<string, boolean>();
    for (const r of projectRows.rows) switched.set(`${r.project_id}:${r.entity_type}`, r.enabled);
    const enabledIn = (projectId: number, type: string): boolean => {
      const t = types.get(type);
      if (!t || !t.projectScoped || t.core) return !!t;
      return switched.get(`${projectId}:${type}`) ?? t.projectDefault;
    };
    const switchIn = (projectId: number, type: string): boolean | null => switched.get(`${projectId}:${type}`) ?? null;
    const fieldSwitched = new Map<string, boolean>();
    for (const r of projectFieldRows.rows) fieldSwitched.set(`${r.project_id}:${r.entity_type}.${r.field}`, r.enabled);
    const fieldSwitchIn = (projectId: number, type: string, field: string): boolean | null => fieldSwitched.get(`${projectId}:${type}.${field}`) ?? null;
    const fieldEnabledIn = (projectId: number, type: string, field: string): boolean => {
      const t = types.get(type);
      const f = t?.fields.get(field);
      // Unknown types and fields are refused elsewhere; here only a switch makes a field unused.
      if (!t || !f) return true;
      if (!t.projectScoped || f.alwaysOn) return true;
      return fieldSwitchIn(projectId, type, field) ?? f.projectDefault;
    };
    const loaded: LoadedSchema = { version: Number(version.rows[0].version), types, schema, storage, statusLists, enabledIn, switchIn, fieldEnabledIn, fieldSwitchIn, automation: EMPTY_AUTOMATION };
    loaded.automation = buildAutomation(loaded, ruleRows.rows as RuleRow[]);
    return loaded;
  }
}

/** Checks a full ordered list of choices against the keys that must stay. */
function checkChoices(list: ChoiceInput[], existing: string[], what: string): void {
  if (!Array.isArray(list) || list.length === 0) throw new MetaError(`at least one ${what} is needed`);
  const keys = new Set<string>();
  for (const c of list) {
    checkKey(c.key, what);
    if (keys.has(c.key)) throw new MetaError(`duplicate ${what} "${c.key}"`);
    keys.add(c.key);
    if (typeof c.label !== "string" || !c.label.trim()) throw new MetaError(`${what} "${c.key}" needs a label`);
    if (c.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(c.color)) throw new MetaError(`${what} "${c.key}" color must look like #1a2b3c`);
    checkedNames(c.names, `${what} "${c.key}"`);
  }
  const missing = existing.filter((k) => !keys.has(k));
  if (missing.length) throw new MetaError(`${what}s ${missing.map((k) => `"${k}"`).join(", ")} may be in use; hide them instead of removing`);
}

/** New settings for a field: only what may change after creation (ADR-0019). */
async function mergeSettings(c: pg.ClientBase, f: { type: FieldType; settings: Record<string, unknown>; storage: string }, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = { ...f.settings };
  for (const [k, v] of Object.entries(patch)) {
    if (k === "default") continue;
    if (k === "values" && (f.type === "enum" || f.type === "multi_enum")) {
      checkChoices(v as ChoiceInput[], ((f.settings.values as ChoiceInput[] | undefined) ?? []).map((x) => x.key), "choice");
      out.values = keepNames(v as ChoiceInput[], (f.settings.values as ChoiceInput[] | undefined) ?? []).map((x) => withNames(x));
    } else if (k === "targets" && (f.type === "entity" || f.type === "multi_entity")) {
      const before = (f.settings.targets as string[] | undefined) ?? [];
      if (!Array.isArray(v) || before.some((t) => !(v as string[]).includes(t))) throw new MetaError("link targets can be added, not removed");
      const found = await c.query("SELECT key FROM entity_types WHERE key = ANY($1) AND deleted_at IS NULL", [v]);
      if (found.rowCount !== new Set(v as string[]).size) throw new MetaError(`unknown link target in ${JSON.stringify(v)}`);
      if (f.type === "entity" && f.storage === "column" && before.length === 1 && (v as string[]).length > 1)
        throw new MetaError("this link is stored in a column for one target; make it non-filterable before adding targets");
      out.targets = v;
    } else if (k === "decimals" && (f.type === "number" || f.type === "currency")) {
      if (v !== null && (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 10)) throw new MetaError("decimals must be 0..10");
      if (v === null) delete out.decimals;
      else out.decimals = v;
    } else if (k === "currency" && f.type === "currency") {
      if (!(typeof v === "string" && /^[A-Z]{3}$/.test(v))) throw new MetaError('currency must be a code like "USD"');
      out.currency = v;
    } else if (k === "rollup" && (f.type === "status" || f.type === "enum")) {
      // The shape here; the schema (the linked type, its fields and values) is checked by the caller (ADR-0058).
      if (v === null) delete out.rollup;
      else if (!isRollupShape(v)) throw new MetaError("rollup must be { type, via, field, rules: [{ all | any: [values], then }], else?, auto? }");
      else out.rollup = v;
    } else if (k === "finance" || k === "readOnly") {
      // ADR-0088: finance fields are seen by finance holders only; read-only fields are written by the server only.
      if (v !== null && typeof v !== "boolean") throw new MetaError(`${k} must be true or false`);
      if (v === true) out[k] = true;
      else delete out[k];
    } else if (k === "fps" && f.type === "timecode") {
      if (!(typeof v === "number" && v > 0 && v <= 240)) throw new MetaError("fps must be above 0 and at most 240");
      out.fps = v;
    } else throw new MetaError(`setting "${k}" of a ${f.type} field cannot be changed`);
  }
  if ("default" in patch) {
    const value = await checkDefault(c, f.type, out, patch.default);
    if (value === null) delete out.default;
    else out.default = value;
  } else if (out.default !== undefined && "values" in patch) {
    // Choices changed: the default must still be one people can pick.
    try {
      await checkDefault(c, f.type, out, out.default);
    } catch {
      throw new MetaError(`the default ${JSON.stringify(out.default)} would be hidden; change the default first`);
    }
  }
  return out;
}

/**
 * Checks a field's default against its settings (ADR-0030) and returns the form to store, null for none: choices
 * must be visible, links must point at live targets and existing records.
 */
async function checkDefault(c: pg.ClientBase, type: FieldType, settings: Record<string, unknown>, value: unknown, options: { records?: boolean } = {}): Promise<unknown> {
  const def: FieldDef = { key: "default", type };
  if (type === "entity" || type === "multi_entity") {
    const targets = (settings.targets as string[] | undefined) ?? [];
    def.targets = (await c.query("SELECT key FROM entity_types WHERE key = ANY($1) AND deleted_at IS NULL", [targets])).rows.map((r) => r.key as string);
  }
  if (type === "enum" || type === "multi_enum") def.values = ((settings.values as ChoiceInput[] | undefined) ?? []).filter((v) => !v.hidden).map((v) => v.key);
  if (type === "status") {
    def.values = (await c.query("SELECT key FROM statuses WHERE list_key = $1 AND NOT hidden ORDER BY position", [settings.statusList])).rows.map((r) => r.key as string);
  }
  if (typeof settings.decimals === "number") def.decimals = settings.decimals;
  const r = checkFieldDefault(def, value);
  if (!r.ok) throw new MetaError(`default: ${r.message}`);
  // A deleted record only makes the default give nothing (see write.ts), so a restore does not wait for it.
  const refs = options.records === false ? [] : (Array.isArray(r.value) ? r.value : [r.value]).filter(isEntityRef);
  for (const ref of refs) {
    const found = await c.query(`SELECT 1 FROM "${tableFor(ref.type)}" WHERE id = $1 AND deleted_at IS NULL`, [ref.id]);
    if (!found.rowCount) throw new MetaError(`default: ${ref.type} ${ref.id} does not exist`);
  }
  return r.value;
}

function checkKey(key: string, what: string): void {
  if (!KEY_RE.test(key)) throw new MetaError(`${what} key "${key}" must be lowercase letters, digits and _, starting with a letter, at most 40 characters`);
}

/** The finance and read-only flags (ADR-0088): booleans; a finance field is neither required nor the display field. */
function checkFlags(settings: Record<string, unknown>, required: boolean, display: boolean): void {
  for (const k of ["finance", "readOnly"]) {
    if (settings[k] === undefined) continue;
    if (typeof settings[k] !== "boolean") throw new MetaError(`${k} must be true or false`);
    if (settings[k] === false) delete settings[k];
  }
  // Nobody could give a value to a read-only field that a create needs, or name a record by it.
  if (settings.readOnly === true && required && settings.default === undefined) throw new MetaError("a read-only field cannot be required without a default");
  if (settings.readOnly === true && display) throw new MetaError("a read-only field cannot be the display field");
  if (settings.finance !== true) return;
  // Others could not create a record without it, nor name one: a finance field must be invisible to them without loss.
  if (required) throw new MetaError("a finance field cannot be required: people without the finance ability could not create records");
  if (display) throw new MetaError("a finance field cannot be the display field");
}

async function checkSettings(c: pg.ClientBase, type: FieldType, settings: Record<string, unknown>): Promise<void> {
  if (type === "entity" || type === "multi_entity") {
    const targets = settings.targets;
    if (!Array.isArray(targets) || targets.length === 0) throw new MetaError("link fields need settings.targets");
    const found = await c.query("SELECT key FROM entity_types WHERE key = ANY($1) AND deleted_at IS NULL", [targets]);
    if (found.rowCount !== new Set(targets).size) throw new MetaError(`unknown link target in ${JSON.stringify(targets)}`);
  }
  if (type === "enum" || type === "multi_enum") {
    const values = settings.values;
    if (!Array.isArray(values) || values.length === 0) throw new MetaError(`${type} fields need settings.values`);
    const keys = new Set<string>();
    for (const v of values) {
      checkKey((v as { key: string }).key, "choice");
      if (keys.has((v as { key: string }).key)) throw new MetaError(`duplicate choice "${(v as { key: string }).key}"`);
      keys.add((v as { key: string }).key);
      if (typeof (v as { label?: unknown }).label !== "string") throw new MetaError("every choice needs a label");
      checkedNames((v as ChoiceInput).names, `choice "${(v as { key: string }).key}"`);
    }
    settings.values = (values as ChoiceInput[]).map((v) => withNames(v));
  }
  if ((type === "number" || type === "currency") && settings.decimals !== undefined) {
    if (!Number.isInteger(settings.decimals) || (settings.decimals as number) < 0 || (settings.decimals as number) > 10) throw new MetaError("decimals must be 0..10");
  }
  if (type === "currency" && !(typeof settings.currency === "string" && /^[A-Z]{3}$/.test(settings.currency))) throw new MetaError('currency fields need settings.currency, a code like "USD"');
  if (type === "timecode" && !(typeof settings.fps === "number" && settings.fps > 0 && settings.fps <= 240)) throw new MetaError("timecode fields need settings.fps (frames per second)");
  if (type === "status") {
    const list = await c.query("SELECT 1 FROM status_lists WHERE key = $1", [settings.statusList]);
    if (!list.rowCount) throw new MetaError("status fields need settings.statusList naming an existing status list");
  }
}

/** Real columns for a promoted field (ADR-0001). Links store id and, with several targets, the type. */
export function columnsFor(type: FieldType, column: string, targetCount: number): Array<[string, string]> {
  if (NUMBER_TYPES.has(type)) return [[column, "numeric"]];
  if (LIST_TYPES.has(type)) return [[column, "jsonb"]];
  switch (type) {
    case "checkbox":
      return [[column, "boolean"]];
    case "date":
      return [[column, "date"]];
    case "datetime":
      return [[column, "timestamptz"]];
    case "entity":
      return targetCount > 1 ? [[`${column}_id`, "bigint"], [`${column}_type`, "text"]] : [[`${column}_id`, "bigint"]];
    case "multi_entity":
    case "tags":
      return [[column, "jsonb"]];
    default:
      return [[column, "text"]];
  }
}

export function indexDdl(table: string, type: FieldType, column: string, targetCount: number, projectScoped: boolean): string[] {
  const prefix = projectScoped ? "project_id, " : "";
  const where = "WHERE deleted_at IS NULL";
  const name = indexName(table, column);
  // List indexes are written without a pending list (ADR-0080): the schedule walk reads them right after a save.
  if (LIST_TYPES.has(type)) return [`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "${table}" USING gin ("${column}" jsonb_path_ops) WITH (fastupdate = off) ${where}`];
  if (type === "entity") {
    const cols = targetCount > 1 ? `"${column}_id", "${column}_type"` : `"${column}_id"`;
    return [`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "${table}" (${cols}) ${where}`];
  }
  const btree = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "${table}" (${prefix}"${column}") ${where}`;
  if (type === "text" || type === "url" || type === "email") return [btree, `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}_trgm" ON "${table}" USING gin ("${column}" gin_trgm_ops) ${where}`];
  return [btree];
}

/** Index names stay under PostgreSQL's 63-byte limit and unique even when keys are long. */
function indexName(table: string, column: string): string {
  const full = `${table}_${column}`;
  if (full.length <= 50) return full;
  let h = 0;
  for (const ch of full) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  return `${full.slice(0, 40)}_${h.toString(36)}`;
}

/**
 * Journals a metadata change: moves meta_version, moves the version of every entity type the change touches (ADR-0060:
 * clients drop only what views of those types stored), and writes the "schema" event, all in the caller's transaction.
 * @param types the entity types whose fields, statuses or switches changed, or "all" when that cannot be told
 */
export async function schemaEvent(c: pg.ClientBase, actorId: number | null, changes: Record<string, unknown>, types: readonly string[] | "all"): Promise<void> {
  const { last } = await appendEvents(c, actorId, [await schemaChange(c, changes, types)]);
  await notifyEvents(c, last);
}

/**
 * The metadata side of `schemaEvent` (version moved, type versions set) and its event, for a caller that appends its
 * events last itself (ADR-0063: a project copy).
 */
export async function schemaChange(c: pg.ClientBase, changes: Record<string, unknown>, types: readonly string[] | "all" = "all"): Promise<NewEvent> {
  const version = await bumpMetaVersion(c);
  if (types === "all") await c.query("INSERT INTO schema_type_versions (entity_type, version) SELECT key, $1 FROM entity_types ON CONFLICT (entity_type) DO UPDATE SET version = EXCLUDED.version", [version]);
  else if (types.length)
    await c.query(
      "INSERT INTO schema_type_versions (entity_type, version) SELECT unnest($1::text[]), $2 ON CONFLICT (entity_type) DO UPDATE SET version = EXCLUDED.version",
      [[...new Set(types)], version],
    );
  // The touched types go with the event, so the realtime hub tells clients exactly which types this version moved.
  return { entityType: "_schema", entityId: version, op: "schema", projectId: null, changes: { ...changes, types: types === "all" ? "all" : [...new Set(types)] } };
}

/**
 * Moves meta_version without a schema event, so servers reload their cached schema. Pipeline configuration saves use
 * it: the loaded schema marks the publish type's fields as always used (ADR-0031), and they journal a `_pipeline`
 * event of their own.
 */
export async function bumpMetaVersion(c: pg.ClientBase): Promise<number> {
  const v = await c.query("UPDATE meta_version SET version = version + 1 RETURNING version");
  return Number(v.rows[0].version);
}

/** The entity types with a status field on a status list, retired fields included (they can come back). */
async function statusListUsers(c: pg.ClientBase, list: string): Promise<string[]> {
  const r = await c.query("SELECT DISTINCT entity_type FROM fields WHERE type = 'status' AND settings->>'statusList' = $1", [list]);
  return r.rows.map((row) => row.entity_type as string);
}

/** Every entity type's schema version (ADR-0060): the metadata version of the last change that touched it. */
export async function schemaTypeVersions(c: pg.Pool | pg.ClientBase): Promise<Record<string, number>> {
  const r = await c.query("SELECT entity_type, version FROM schema_type_versions ORDER BY entity_type");
  return Object.fromEntries(r.rows.map((row) => [row.entity_type as string, Number(row.version)]));
}

/** Checks a formula (ADR-0093) for a field, throwing its positioned errors as a FormulaCheckError. */
function formulaDefinition(schema: LoadedSchema, owner: string, self: string | null, key: string, source: unknown): FormulaDefinition {
  if (typeof source !== "string") throw new MetaError("settings.formula must be the formula's text");
  const r = checkFormulaDefinition(schema, owner, self, source);
  if (!r.ok) throw new FormulaCheckError(key, r.errors);
  return r;
}

/** The types a formula field's schema event moves (ADR-0060): its own and every type it reads. */
function formulaTypes(owner: string, def: FormulaDefinition): string[] {
  return [...new Set([owner, ...def.info.reads.map((r) => r.type), ...def.info.hops])];
}

/** Settings of a formula field of a type: the source, and the display settings that type takes. */
function formulaSettings(type: FieldType, def: FormulaDefinition, rest: Record<string, unknown>, source: string): Record<string, unknown> {
  if (!def.allowedTypes.includes(type)) throw new MetaError(`a formula giving ${def.resultType === "boolean" ? "true or false" : `a ${def.resultType}`} can be a field of type ${def.allowedTypes.join(", ")}, not ${type}`);
  const allowed: Partial<Record<FieldType, readonly string[]>> = { number: ["decimals"], currency: ["decimals", "currency"], timecode: ["fps"] };
  const extra = Object.keys(rest).filter((k) => !(allowed[type] ?? []).includes(k));
  if (extra.length) throw new MetaError(`a ${type} formula field takes settings.formula${allowed[type] ? ` and ${allowed[type]!.join(", ")}` : ""}, not ${extra.map((k) => `"${k}"`).join(", ")}`);
  return { formula: source, ...rest };
}

/** Checks a query field definition (ADR-0070) as a MetaError for the admin. */
function checkQuery(schema: LoadedSchema, entityType: string, query: unknown): ReturnType<typeof checkQuerySpec> {
  try {
    return checkQuerySpec(schema, entityType, query);
  } catch (e) {
    if (e instanceof QuerySpecError) throw new MetaError(e.message);
    throw e;
  }
}

/** A checked, trimmed translations map for a new item (ADR-0119); a problem is a MetaError naming the item. */
function checkedNames(value: unknown, what: string): Names {
  const problem = namesProblem(value);
  if (problem) throw new MetaError(`${what}: ${problem}`);
  return cleanNames(value);
}

/** A stored map after a patch (strings set, null or "" removes); a problem is a MetaError naming the item. */
function patchedNames(before: unknown, patch: unknown, what: string): Names {
  const problem = namesPatchProblem(patch);
  if (problem) throw new MetaError(`${what}: ${problem}`);
  return mergeNames(cleanNames(before), patch as Record<string, string | null>);
}

/**
 * A whole list of choices or statuses sent back: an item without `names` keeps the translations it had (a client or a
 * script that knows nothing of them loses none), and `names: {}` clears them (ADR-0119).
 */
function keepNames<T extends { key: string; names?: unknown }>(items: T[], before: Array<{ key: string; names?: unknown }>): T[] {
  return items.map((x) => (x.names !== undefined ? x : { ...x, names: before.find((b) => b.key === x.key)?.names }));
}

/** A system column's built-in name (ADR-0122); `project` is not here: it reads the project type's names. */
function builtinName(key: Exclude<SystemField, "project">): { label: string; names: Names } {
  const n = BUILTIN_NAMES[key];
  return { label: n.label, names: cleanNames(n.names) };
}

/** A system column's name as it reads now, before any edit of it (ADR-0122). */
async function systemFieldName(c: pg.ClientBase, key: SystemField): Promise<{ label: string; names: Names }> {
  if (key !== "project") return builtinName(key);
  const r = await c.query("SELECT label, names FROM entity_types WHERE key = $1", [PROJECT_TYPE]);
  return r.rowCount ? { label: r.rows[0].label as string, names: cleanNames(r.rows[0].names) } : { label: BUILTIN_NAMES.projectType.label, names: cleanNames(BUILTIN_NAMES.projectType.names) };
}

/** The item with its translations cleaned, and without `names` when it has none (choices, statuses, events). */
function withNames<T extends { names?: unknown }>(item: T): T {
  const { names, ...rest } = item;
  const clean = cleanNames(names);
  return (Object.keys(clean).length ? { ...rest, names: clean } : rest) as T;
}
