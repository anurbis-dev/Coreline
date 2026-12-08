-- Status rollups (ADR-0058): the journal position the rollup follower has processed, locked while a batch runs so
-- several server processes never write the same rollup twice. Only adds a one-row table; nothing existing changes.
-- Back up first (deploy/install.sh does it before migrating a non-empty database; on the developer's PC
-- start-coreline.cmd backs up with tools/dev/backup-local.ps1). It starts at the current journal position:
-- changes made before the migration are not rolled up until their records change again.
CREATE TABLE rollup_cursor (seq bigint NOT NULL);
INSERT INTO rollup_cursor (seq) SELECT seq FROM journal_counter;
