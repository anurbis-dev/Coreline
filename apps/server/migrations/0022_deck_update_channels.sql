-- Coreline Deck update channels per user and per workstation, mandatory releases, and the workstations seen (ADR-0056).
-- Only adds a nullable column and new tables; existing rows keep working.

-- Decks on this channel below this version update at once (a release published as mandatory). Null: none.
ALTER TABLE deck_channels ADD COLUMN required_version text;

-- A channel chosen for one person or one workstation; everyone else follows the studio channel (setting deck.channel).
CREATE TABLE deck_channel_assignments (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     bigint UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  device      text   UNIQUE CHECK (device ~ '^[A-Za-z0-9_-]{8,64}$'),
  channel     text   NOT NULL CHECK (channel ~ '^[a-z][a-z0-9-]{0,31}$'),
  updated_by  bigint REFERENCES users (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NULL) <> (device IS NULL))
);

-- Workstations whose Deck asked for its channel: the last user, version and time, so an administrator can pick one.
CREATE TABLE deck_devices (
  device      text PRIMARY KEY CHECK (device ~ '^[A-Za-z0-9_-]{8,64}$'),
  name        text NOT NULL,
  user_id     bigint REFERENCES users (id) ON DELETE SET NULL,
  version     text NOT NULL,
  platform    text,
  arch        text,
  last_seen   timestamptz NOT NULL DEFAULT now()
);
