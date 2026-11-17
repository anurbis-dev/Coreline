-- Journal audit view (GET /api/journal): without these, a filter by actor or by a time window reads the journal
-- backwards from the newest event until it has a page, which is the whole table for a rare actor or an old window.
-- With them, both are index range scans (measured on 2M events: under 10 ms instead of 300-400 ms).

CREATE INDEX events_actor_seq ON events (actor_id, seq DESC);
CREATE INDEX events_created_at ON events (created_at);
