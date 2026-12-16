-- Query fields (ADR-0070): a third kind of field storage, with no column and no data. Additive: existing fields
-- keep 'json' or 'column', and the constraint that ties a column name to 'column' storage is unchanged.
ALTER TABLE fields DROP CONSTRAINT fields_storage_check;
ALTER TABLE fields ADD CONSTRAINT fields_storage_check CHECK (storage IN ('json', 'column', 'query'));
