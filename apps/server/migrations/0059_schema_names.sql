-- Schema display names per language (ADR-0119): optional translations next to every display name, keyed by a UI
-- language ({ "ru": "Шот" }). The main label stays the primary name and the fallback. Additive: constant defaults, so
-- no table is rewritten and every existing name keeps reading as before. Choice translations live inside
-- fields.settings.values[i].names and need no column.
ALTER TABLE entity_types
  ADD COLUMN names jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(names) = 'object'),
  ADD COLUMN plural_names jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(plural_names) = 'object');
ALTER TABLE fields ADD COLUMN names jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(names) = 'object');
ALTER TABLE status_lists ADD COLUMN names jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(names) = 'object');
ALTER TABLE statuses ADD COLUMN names jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(names) = 'object');
