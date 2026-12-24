// Schema description shared by the server, clients, and the agent.
// The real schema is data (metadata tables); these types describe its shape, not its contents.

export const FIELD_TYPES = [
  "text",
  "longtext",
  "url",
  "number",
  "percent",
  "duration",
  "checkbox",
  "date",
  "datetime",
  "enum",
  "status",
  "entity",
  "multi_entity",
  "tags",
  "file",
  "email",
  "color",
  "currency",
  "timecode",
  "multi_enum",
  "image",
  "date_ranges",
  "link_terms",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/**
 * Field types grouped by how they store, compare, and filter. Code that is generic over field types should
 * branch on these families, so a new type needs one entry here rather than a case in every module.
 */
export const TEXT_TYPES: ReadonlySet<FieldType> = new Set(["text", "longtext", "url", "email", "color"]);
/** Numbers: number (decimals setting), percent, duration (seconds), currency (amount), timecode (frames). */
export const NUMBER_TYPES: ReadonlySet<FieldType> = new Set(["number", "percent", "duration", "currency", "timecode"]);
/** Single choices from a fixed list of keys. */
export const CHOICE_TYPES: ReadonlySet<FieldType> = new Set(["enum", "status"]);
/** JSON arrays: links, tags, and choices. */
export const LIST_TYPES: ReadonlySet<FieldType> = new Set(["multi_entity", "tags", "multi_enum"]);
/** References to uploaded files; image fields accept images only (thumbnails). */
export const FILE_TYPES: ReadonlySet<FieldType> = new Set(["file", "image"]);

export interface FieldDef {
  /** Stable internal key, never shown to users. */
  key: string;
  type: FieldType;
  /** Entity type keys a link field can point to (entity and multi_entity only). */
  targets?: readonly string[];
  /** Allowed keys for enum and multi_enum fields, and for status fields the keys of their status list. */
  values?: readonly string[];
  /** number and currency: digits after the point (0 means whole numbers); absent means any. */
  decimals?: number;
  /** A query field (ADR-0070) or a formula field (ADR-0093): computed on read, never written. */
  computed?: boolean;
  /**
   * A formula field (ADR-0093): "local" reads only the record's own stored fields and is not volatile, so deltas carry
   * its value; "read" (paths, query fields, today()) is re-read after a notice, as a query field.
   */
  formula?: "local" | "read";
}

export interface EntityTypeDef {
  key: string;
  fields: readonly FieldDef[];
}

export type Schema = Readonly<Record<string, EntityTypeDef>>;

export interface EntityRef {
  type: string;
  id: number;
}

/** A record as clients and the agent hold it: field values keyed by field key. */
export interface EntityRecord {
  type: string;
  id: number;
  fields: Readonly<Record<string, unknown>>;
}

export function findField(schema: Schema, entityType: string, key: string): FieldDef | undefined {
  return schema[entityType]?.fields.find((f) => f.key === key);
}

export function isEntityRef(v: unknown): v is EntityRef {
  return typeof v === "object" && v !== null && typeof (v as EntityRef).type === "string" && Number.isInteger((v as EntityRef).id);
}
