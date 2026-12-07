-- Temporary passwords expire (ADR-0054): a password from a reset is good for 72 hours. Only adds a nullable column;
-- existing rows keep working (null: the password does not expire, as before). Back up first (deploy/install.sh does
-- it before migrating a non-empty database; on the developer's PC start-coreline.cmd backs up with
-- tools/dev/backup-local.ps1).
ALTER TABLE users ADD COLUMN password_expires_at timestamptz;
