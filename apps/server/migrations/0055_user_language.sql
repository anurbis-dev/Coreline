-- A user's interface language (ADR-0115). NULL means "the browser's language"; otherwise a language the web client has
-- a translation for. Additive: every existing account keeps following its browser.
ALTER TABLE users ADD COLUMN language text CHECK (language IS NULL OR language ~ '^[a-z]{2,3}$');
