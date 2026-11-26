-- A stable id for this server (ADR-0037): exported review packages name their media `coreline:<server id>:<file id>`,
-- the same whether the server is reached by IP, LAN name or domain, and not taken from a client's Host header.

CREATE TABLE server_identity (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  id       text    NOT NULL DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 16)
);
INSERT INTO server_identity DEFAULT VALUES;
