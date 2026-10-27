-- Accounts, sessions, API keys, groups, roles, and rules (ADR-0009).

CREATE TABLE users (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  login         text        NOT NULL CHECK (login ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  name          text        NOT NULL,
  email         text,
  password_hash text,
  is_admin      boolean     NOT NULL DEFAULT false,
  active        boolean     NOT NULL DEFAULT true,
  -- Optional link to a production record (for example a Person) that "me" in rules stands for.
  person_type   text,
  person_id     bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((person_type IS NULL) = (person_id IS NULL))
);
CREATE UNIQUE INDEX users_login ON users (login);

-- Tokens are stored as SHA-256 hashes; the raw token exists only in the client.
CREATE TABLE sessions (
  token_hash   bytea PRIMARY KEY,
  user_id      bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE api_keys (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash   bytea       NOT NULL UNIQUE,
  user_id      bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name         text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz
);

CREATE TABLE groups (
  id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key  text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  name text NOT NULL
);

CREATE TABLE group_members (
  group_id bigint NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  user_id  bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE roles (
  id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key   text  NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  name  text  NOT NULL,
  -- [{ entityType: "task" | "*", ops: ["view", ...], where?: filter, fields?: { view?: [...], edit?: [...] } }]
  rules jsonb NOT NULL DEFAULT '[]'
);

-- A role given to a user or a group, system-wide (project_id NULL) or for one project.
CREATE TABLE role_assignments (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  role_id    bigint NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  user_id    bigint REFERENCES users (id) ON DELETE CASCADE,
  group_id   bigint REFERENCES groups (id) ON DELETE CASCADE,
  project_id bigint,
  CHECK ((user_id IS NULL) <> (group_id IS NULL))
);
CREATE UNIQUE INDEX role_assignments_unique ON role_assignments (role_id, coalesce(user_id, 0), coalesce(group_id, 0), coalesce(project_id, 0));

-- Bumped by every change to users' roles, groups, or role rules, so compiled permissions can be invalidated.
CREATE TABLE permissions_version (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  version  bigint  NOT NULL
);
INSERT INTO permissions_version (version) VALUES (1);
