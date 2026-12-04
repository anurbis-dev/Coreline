-- Account management (ADR-0054): password state, last sign-in, and sessions that can be listed and ended one by one.
-- Only adds columns with defaults; existing rows keep working. Back up first (deploy/install.sh does it before
-- migrating a non-empty database; on the developer's PC start-coreline.cmd backs up with tools/dev/backup-local.ps1).

-- The account must set a new password at its next interactive sign-in.
ALTER TABLE users ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;
-- When the password was last set; null for passwords set before this migration and for accounts without one.
ALTER TABLE users ADD COLUMN password_changed_at timestamptz;
ALTER TABLE users ADD COLUMN last_sign_in_at timestamptz;

-- Existing sessions are numbered too, so they can be listed and ended without exposing their token hash.
ALTER TABLE sessions ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY;
ALTER TABLE sessions ADD CONSTRAINT sessions_id_key UNIQUE (id);
-- Started by local sign-in on the server's own machine (ADR-0029): such sessions skip the forced password change.
ALTER TABLE sessions ADD COLUMN local boolean NOT NULL DEFAULT false;
-- The browser or program that signed in (its User-Agent, cut to 200 characters), to tell sessions apart.
ALTER TABLE sessions ADD COLUMN user_agent text;
