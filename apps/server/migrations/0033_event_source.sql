-- Why an event was written, when a code path knows (ADR-0079): `cascade` marks changes another change caused (the
-- tasks a Gantt move shifts). Old events keep NULL, a plain change. A nullable column without a default does not
-- rewrite the table.
ALTER TABLE events ADD COLUMN source text;
