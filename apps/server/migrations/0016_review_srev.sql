-- Review packages (ADR-0037): a stable server id for asset ids, and leases for storing pictures.

-- A stable id for this server (ADR-0037): exported review packages name their media `coreline:<server id>:<file id>`,
-- the same whether the server is reached by IP, LAN name or domain, and not taken from a client's Host header.

CREATE TABLE server_identity (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  id       text    NOT NULL DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 16)
);
INSERT INTO server_identity DEFAULT VALUES;

-- One import of a review stores its pictures at a time (ADR-0037). A lease row, not a session lock, so neither the
-- holder nor a waiting import keeps a database connection while it works or waits; a lease left by a crash expires.
CREATE TABLE review_shot_leases (
  review_key text        PRIMARY KEY,
  holder     uuid        NOT NULL,
  expires_at timestamptz NOT NULL
);
