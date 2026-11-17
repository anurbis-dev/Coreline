-- Journal audit view (GET /api/journal). Without these, a filter by actor or by time reads the journal backwards
-- from the newest event until it has a page: the whole table for a rare actor or an old window.
-- Time-filtered pages are ordered by (created_at, seq), so the second index serves the range and the order at once.
-- Measured on 2M synthetic events (10 s apart), first page of 101, before → after:
--   rare actor (no match) whole-table read → 0.04 ms; old week 400 ms → 0.14 ms; old month 0.09 ms; old week + type 0.16 ms
--   (rare type 0.4 ms); project + to only 314 ms → 0.5 ms; to only 330 ms → 0.06 ms; recent week 0.08 ms;
--   next page by cursor 0.12 ms; actor + old week 8 ms.

CREATE INDEX events_actor_seq ON events (actor_id, seq DESC);
CREATE INDEX events_created_seq ON events (created_at DESC, seq DESC);
