-- Client review site (ADR-0098): client accounts, client groups per project, shares of container records, and
-- one-time invite links. Additive: a column with a default (no table rewrite on PostgreSQL 11+), new tables, and
-- user_is_admin() narrowed to studio accounts (no client account exists before this migration, so no result
-- changes). Back up first, as for every migration (deploy/install.sh does it before migrating a non-empty database).

ALTER TABLE users ADD COLUMN kind text NOT NULL DEFAULT 'studio' CHECK (kind IN ('studio', 'client'));

-- A client account is never an administrator, whatever assignments exist (defense in depth; assignments are refused).
CREATE OR REPLACE FUNCTION user_is_admin(uid bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM role_assignments ra JOIN roles r ON r.id = ra.role_id JOIN users u ON u.id = uid
    WHERE r.key = 'admin' AND ra.project_id IS NULL AND u.kind = 'studio'
      AND (ra.user_id = uid OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = uid))
  )
$$;

-- Nor does it ever hold a role, a studio group or a project membership, whichever code path tries (SQLSTATE CL001,
-- answered 400 by the API). An account's kind never changes.
CREATE FUNCTION refuse_client_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND kind = 'client') THEN
    RAISE EXCEPTION 'a client account cannot have roles, studio groups or project membership' USING ERRCODE = 'CL001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER role_assignments_no_client BEFORE INSERT OR UPDATE ON role_assignments FOR EACH ROW EXECUTE FUNCTION refuse_client_account();
CREATE TRIGGER group_members_no_client BEFORE INSERT OR UPDATE ON group_members FOR EACH ROW EXECUTE FUNCTION refuse_client_account();
CREATE TRIGGER project_members_no_client BEFORE INSERT OR UPDATE ON project_members FOR EACH ROW EXECUTE FUNCTION refuse_client_account();

CREATE FUNCTION keep_user_kind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind <> OLD.kind THEN
    RAISE EXCEPTION 'an account''s kind cannot change' USING ERRCODE = 'CL001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER users_keep_kind BEFORE UPDATE OF kind ON users FOR EACH ROW EXECUTE FUNCTION keep_user_kind();

-- Client accounts are listed in client_group_members, and only client accounts.
CREATE FUNCTION require_client_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND kind = 'client') THEN
    RAISE EXCEPTION 'only client accounts can join client groups' USING ERRCODE = 'CL001';
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE client_groups (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id bigint      NOT NULL,
  name       text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_by bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX client_groups_project ON client_groups (project_id);

CREATE TABLE client_group_members (
  group_id bigint      NOT NULL REFERENCES client_groups (id) ON DELETE CASCADE,
  user_id  bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  added_by bigint      REFERENCES users (id) ON DELETE SET NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX client_group_members_user ON client_group_members (user_id);
CREATE TRIGGER client_group_members_clients_only BEFORE INSERT OR UPDATE ON client_group_members FOR EACH ROW EXECUTE FUNCTION require_client_account();

CREATE TABLE client_shares (
  group_id    bigint      NOT NULL REFERENCES client_groups (id) ON DELETE CASCADE,
  entity_type text        NOT NULL,
  entity_id   bigint      NOT NULL,
  shared_by   bigint      REFERENCES users (id) ON DELETE SET NULL,
  shared_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, entity_type, entity_id)
);
CREATE INDEX client_shares_record ON client_shares (entity_type, entity_id);

CREATE TABLE client_invites (
  user_id    bigint      PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  token_hash bytea       NOT NULL UNIQUE,
  created_by bigint      REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

UPDATE permissions_version SET version = version + 1;
