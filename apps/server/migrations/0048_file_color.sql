-- Colour management of review renditions (ADR-0106). Additive: three nullable columns on files.

-- The file's own input colour space (a key of COLOR_SPACES in apps/server/src/files/color.ts), set at upload or later;
-- null: the project's or the studio's setting decides.
ALTER TABLE files ADD COLUMN color_space text;
-- The project the file was uploaded for, a hint for the project's colour settings before a record holds the file.
ALTER TABLE files ADD COLUMN project_id bigint;
-- What the worker applied to the renditions: { space, view, display } or, when it could not, the same with a warning.
-- Null: shown as it is (display-referred source) or processed before colour management.
ALTER TABLE files ADD COLUMN color jsonb;
