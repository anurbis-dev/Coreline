-- Per-type schema versions (ADR-0058): every metadata write moves the version of the entity types it touches, in the
-- same transaction as its "schema" event, so clients drop only what those types' views stored. Only adds a table.

CREATE TABLE schema_type_versions (
  entity_type text   PRIMARY KEY,
  version     bigint NOT NULL
);

-- Every type known now starts at the current metadata version (retired ones too: they can come back).
INSERT INTO schema_type_versions (entity_type, version)
SELECT key, (SELECT version FROM meta_version) FROM entity_types;
