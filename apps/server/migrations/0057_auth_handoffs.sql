-- Provider sign-in handed off to Deck and the CLI (ADR-0117): a program waits for a browser sign-in, through a loopback
-- redirect (RFC 8252) or a device code (RFC 8628). Additive and short-lived: rows are deleted when used or expired.
-- Codes are stored only as SHA-256 hashes; the PKCE challenge binds the result to the program that asked.

CREATE TABLE auth_handoffs (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  flow             text        NOT NULL CHECK (flow IN ('loopback', 'device')),
  client           text        NOT NULL CHECK (client IN ('cli', 'deck')),
  client_name      text        CHECK (length(client_name) <= 100),
  code_challenge   text        NOT NULL,
  -- Loopback: the exact redirect URI and the program's state, echoed back with the code.
  redirect_uri     text,
  app_state        text,
  -- Device: the polling code and the code the person types, both hashed.
  device_code_hash bytea       UNIQUE,
  user_code_hash   bytea       UNIQUE,
  -- Device: the browser that looked the code up on the /device page (hashed cookie); only it may continue to the
  -- provider, so a link cannot skip the page that shows what is asking.
  confirm_hash     bytea,
  status           text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
  user_id          bigint      REFERENCES users (id) ON DELETE CASCADE,
  provider_key     text,
  -- Loopback: the one-time code given to the program after approval, and when it stops working.
  code_hash        bytea       UNIQUE,
  code_expires_at  timestamptz,
  interval_seconds integer     NOT NULL DEFAULT 5,
  last_polled_at   timestamptz,
  polls            integer     NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  CHECK ((flow = 'loopback') = (redirect_uri IS NOT NULL)),
  CHECK ((flow = 'device') = (device_code_hash IS NOT NULL AND user_code_hash IS NOT NULL))
);
CREATE INDEX auth_handoffs_expiry ON auth_handoffs (expires_at);

-- A provider sign-in started for a waiting program instead of the browser itself.
ALTER TABLE oidc_logins ADD COLUMN handoff_id bigint REFERENCES auth_handoffs (id) ON DELETE CASCADE;
