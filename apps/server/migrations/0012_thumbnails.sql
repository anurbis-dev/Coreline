-- Thumbnails (ADR-0028): where a type's pictures come from; null means its "thumbnail" or first image field.

ALTER TABLE entity_types ADD COLUMN thumbnail jsonb;
