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
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export interface FieldDef {
  /** Stable internal key, never shown to users. */
  key: string;
  type: FieldType;
  /** Entity type keys a link field can point to (entity and multi_entity only). */
  targets?: readonly string[];
  /** Allowed keys for enum fields, and for status fields the keys of their status list. */
  values?: readonly string[];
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
