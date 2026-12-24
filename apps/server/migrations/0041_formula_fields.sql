-- Formula fields (ADR-0093): a field computed on read from an expression in settings.formula, like a query field.
-- Additive: only the storage check widens; no row changes and no table rewrite. Back up first, as for every
-- migration (deploy/install.sh does it before migrating a non-empty database).

ALTER TABLE fields DROP CONSTRAINT fields_storage_check;
ALTER TABLE fields ADD CONSTRAINT fields_storage_check CHECK (storage IN ('json', 'column', 'query', 'formula'));
