-- Notification recipients over link paths and groups (ADR-0109). Additive: existing rules keep their meaning.
-- `notify` entries may now be paths ("about:task.assignees"); the column is unchanged (text[]).

-- A `created` rule fires when a record is created: it watches no field.
ALTER TABLE notification_rules ALTER COLUMN field DROP NOT NULL;
ALTER TABLE notification_rules DROP CONSTRAINT IF EXISTS notification_rules_kind_check;
ALTER TABLE notification_rules ADD CONSTRAINT notification_rules_kind_check CHECK (kind IN ('link_added', 'mention', 'watch_field', 'created'));
ALTER TABLE notification_rules ADD CONSTRAINT notification_rules_field_check CHECK ((field IS NULL) = (kind = 'created'));

-- Group keys whose current members are told (watch_field and created rules).
ALTER TABLE notification_rules ADD COLUMN notify_groups text[] NOT NULL DEFAULT '{}';
