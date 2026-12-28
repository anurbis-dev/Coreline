-- Single sign-on (OpenID Connect) and two-factor authentication (ADR-0114). Additive: existing accounts keep signing
-- in with their passwords, and the sign-in policy's defaults (settings auth.*) change nothing.
-- Secrets (client secrets, TOTP seeds) are sealed with AES-256-GCM under a key derived from SESSION_SECRET.

-- TOTP (RFC 6238): the sealed secret once enabled, the last accepted time step (a code is never accepted twice), and a
-- pending secret during enrolment.
ALTER TABLE users ADD COLUMN totp_secret bytea;
ALTER TABLE users ADD COLUMN totp_enabled_at timestamptz;
ALTER TABLE users ADD COLUMN totp_last_step bigint;
ALTER TABLE users ADD COLUMN totp_pending bytea;
ALTER TABLE users ADD COLUMN totp_pending_at timestamptz;
ALTER TABLE users ADD CONSTRAINT users_totp_enabled CHECK ((totp_secret IS NULL) = (totp_enabled_at IS NULL));

-- Single-use recovery codes, as HMAC-SHA256 under a server key.
CREATE TABLE recovery_codes (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  bytea       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at    timestamptz,
  UNIQUE (user_id, code_hash)
);

-- A right password waiting for its second factor: a short-lived token, stored hashed, with a budget of wrong codes.
CREATE TABLE auth_challenges (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash bytea       NOT NULL UNIQUE,
  user_id    bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  user_agent text,
  attempts   integer     NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX auth_challenges_user ON auth_challenges (user_id);
CREATE INDEX auth_challenges_expiry ON auth_challenges (expires_at);

-- How each session started: password, password_totp, password_recovery, sso, local.
ALTER TABLE sessions ADD COLUMN method text NOT NULL DEFAULT 'password';
-- Sessions from local sign-in (ADR-0029) keep their exemption from a forced password change.
UPDATE sessions SET method = 'local' WHERE local;

-- OpenID Connect providers. The client secret is sealed and never returned.
CREATE TABLE identity_providers (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key             text        NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  name            text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  issuer          text        NOT NULL,
  client_id       text        NOT NULL,
  client_secret   bytea,
  scopes          text        NOT NULL DEFAULT 'openid email profile',
  claims          jsonb       NOT NULL DEFAULT '{}',
  enabled         boolean     NOT NULL DEFAULT true,
  jit             boolean     NOT NULL DEFAULT false,
  new_user_groups text[]      NOT NULL DEFAULT '{}',
  new_user_admin  boolean     NOT NULL DEFAULT false,
  allowed_domains text[]      NOT NULL DEFAULT '{}',
  trust_email     boolean     NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- A provider's subject linked to a Coreline account: the only thing an SSO sign-in trusts.
CREATE TABLE user_identities (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider_id  bigint      NOT NULL REFERENCES identity_providers (id) ON DELETE CASCADE,
  subject      text        NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  email        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  UNIQUE (provider_id, subject)
);
CREATE INDEX user_identities_user ON user_identities (user_id);

-- Sign-ins under way at a provider: state (hashed), nonce, PKCE verifier, and the browser that started it (hashed).
CREATE TABLE oidc_logins (
  state_hash    bytea PRIMARY KEY,
  provider_id   bigint      NOT NULL REFERENCES identity_providers (id) ON DELETE CASCADE,
  browser_hash  bytea       NOT NULL,
  nonce         text        NOT NULL,
  code_verifier text        NOT NULL,
  redirect_uri  text        NOT NULL,
  next_path     text        NOT NULL DEFAULT '/',
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL
);
CREATE INDEX oidc_logins_expiry ON oidc_logins (expires_at);

-- A password session that must enrol a second factor before anything else (the policy asks for one and the account has
-- none, ADR-0114); lifted as soon as the account has one.
ALTER TABLE sessions ADD COLUMN two_factor_setup boolean NOT NULL DEFAULT false;
