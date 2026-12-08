-- Inbox filters (ADR-0062): each notification keeps the categories of its reasons as they were when it was written
-- (mention, direct, following), so a rule changed or deleted later does not move old notifications between filters.
ALTER TABLE notifications ADD COLUMN categories text[] NOT NULL DEFAULT '{}';

-- Existing notifications get the categories of their rules as they are now; "follow" is following.
UPDATE notifications n SET categories = ARRAY(
  SELECT DISTINCT CASE WHEN r = 'follow' THEN 'following' WHEN k.kind = 'mention' THEN 'mention' WHEN k.kind = 'link_added' THEN 'direct' ELSE 'following' END
  FROM unnest(n.reasons) AS r LEFT JOIN notification_rules k ON k.key = r
  WHERE r = 'follow' OR k.kind IS NOT NULL
  ORDER BY 1
);

-- One small index per filter, newest first, like notifications_user.
CREATE INDEX notifications_mention ON notifications (user_id, id DESC) WHERE categories && '{mention}';
CREATE INDEX notifications_direct ON notifications (user_id, id DESC) WHERE categories && '{direct}';
CREATE INDEX notifications_following ON notifications (user_id, id DESC) WHERE categories && '{following}';
