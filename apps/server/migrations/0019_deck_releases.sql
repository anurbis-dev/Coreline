-- Coreline Deck releases served to the workstations by this server (ADR-0053).

CREATE TABLE deck_releases (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  version     text        NOT NULL UNIQUE,
  notes       text        NOT NULL DEFAULT '',
  created_by  bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- A release's installers, update payloads, blockmaps and update metadata, each an ordinary file in the storages.
CREATE TABLE deck_release_files (
  release_id  bigint NOT NULL REFERENCES deck_releases (id) ON DELETE CASCADE,
  name        text   NOT NULL,
  file_id     bigint NOT NULL UNIQUE REFERENCES files (id),
  platform    text   NOT NULL CHECK (platform IN ('windows', 'macos', 'linux')),
  arch        text,
  kind        text   NOT NULL CHECK (kind IN ('nsis', 'dmg', 'zip', 'appimage', 'deb', 'rpm', 'blockmap', 'metadata')),
  PRIMARY KEY (release_id, name)
);

CREATE INDEX deck_release_files_name ON deck_release_files (name);

-- What each channel serves now; publishing and rolling back move the pointer.
CREATE TABLE deck_channels (
  name        text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9-]{0,31}$'),
  release_id  bigint      NOT NULL REFERENCES deck_releases (id),
  updated_by  bigint      REFERENCES users (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
