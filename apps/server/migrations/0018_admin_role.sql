-- Administrator is a built-in role, not a flag on the account (ADR-0044).
-- A system-wide assignment of role "admin", to the user or to a group the user is in, makes the user an administrator.

ALTER TABLE roles ADD COLUMN builtin boolean NOT NULL DEFAULT false;

-- Any role an administrator may already have created with this key becomes the built-in one.
INSERT INTO roles (key, name, rules, builtin)
VALUES ('admin', 'Administrator', '[{"entityType":"*","ops":["view","create","edit","delete"]}]', true)
ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, rules = EXCLUDED.rules, builtin = true;

INSERT INTO role_assignments (role_id, user_id, project_id)
SELECT (SELECT id FROM roles WHERE key = 'admin'), u.id, NULL FROM users u WHERE u.is_admin
ON CONFLICT DO NOTHING;

ALTER TABLE users DROP COLUMN is_admin;

-- Whether a user is an administrator. STABLE: read in the same query as the user row.
CREATE FUNCTION user_is_admin(uid bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM role_assignments ra JOIN roles r ON r.id = ra.role_id
    WHERE r.key = 'admin' AND ra.project_id IS NULL
      AND (ra.user_id = uid OR ra.group_id IN (SELECT group_id FROM group_members WHERE user_id = uid))
  )
$$;

UPDATE permissions_version SET version = version + 1;
