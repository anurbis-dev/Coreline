-- Server settings, upload limits, original retention (ADR-0015).

CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      jsonb       NOT NULL,
  updated_by bigint      REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE files
  ADD COLUMN processed_at        timestamptz,
  -- why no renditions were made on purpose, e.g. 'too_large'
  ADD COLUMN skipped             text,
  ADD COLUMN original_deleted_at timestamptz;

-- The original-deletion sweep looks only at processed files that still have their original.
CREATE INDEX files_original_sweep ON files (processed_at) WHERE original_deleted_at IS NULL AND status = 'ready';
-- Daily upload volume per user.
CREATE INDEX files_uploaded_by_created ON files (uploaded_by, created_at);
CREATE INDEX uploads_user ON uploads (user_id, created_at);
