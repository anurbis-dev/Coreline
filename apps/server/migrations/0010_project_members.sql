-- Project members (ADR-0022): who works on which project; "my projects" in filters and role rules.

CREATE TABLE project_members (
  project_id bigint      NOT NULL,
  user_id    bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  added_by   bigint      REFERENCES users (id) ON DELETE SET NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members (user_id);
