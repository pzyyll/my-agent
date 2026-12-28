-- +goose Up
CREATE TABLE admin_users (
    id uuid PRIMARY KEY,
    username text NOT NULL,
    email text,
    password_hash text NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    totp_secret_ciphertext text,
    totp_enabled_at timestamptz,
    totp_last_used_step bigint,
    failed_login_count integer NOT NULL DEFAULT 0,
    locked_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX admin_users_username_lower ON admin_users (lower(username));

CREATE TABLE admin_recovery_codes (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    code_hash text NOT NULL,
    used_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_recovery_codes_unused ON admin_recovery_codes (user_id) WHERE used_at IS NULL;

CREATE TABLE admin_webauthn_credentials (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    name text NOT NULL,
    credential_id bytea NOT NULL UNIQUE,
    public_key bytea NOT NULL,
    attestation_type text NOT NULL DEFAULT '',
    aaguid bytea,
    sign_count bigint NOT NULL DEFAULT 0,
    transports text[] NOT NULL DEFAULT '{}',
    backup_eligible boolean NOT NULL DEFAULT false,
    backup_state boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
);
CREATE INDEX admin_webauthn_credentials_user ON admin_webauthn_credentials (user_id);

CREATE TABLE admin_sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE,
    kind text NOT NULL CHECK (kind IN ('full', 'mfa_pending')),
    ip text NOT NULL DEFAULT '',
    user_agent text NOT NULL DEFAULT '',
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_sessions_user ON admin_sessions (user_id);
CREATE INDEX admin_sessions_expires ON admin_sessions (expires_at);

CREATE TABLE admin_webauthn_challenges (
    id uuid PRIMARY KEY,
    user_id uuid REFERENCES admin_users(id) ON DELETE CASCADE,
    purpose text NOT NULL CHECK (purpose IN ('register', 'mfa', 'login')),
    session_data jsonb NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_webauthn_challenges_expires ON admin_webauthn_challenges (expires_at);

ALTER TABLE audit_logs ADD COLUMN actor_user_id uuid REFERENCES admin_users(id) ON DELETE SET NULL;
CREATE INDEX audit_logs_created ON audit_logs (at DESC, id DESC);
CREATE INDEX api_keys_created ON api_keys (created_at DESC, id DESC);
CREATE INDEX deliveries_event ON deliveries (event_id, created_at DESC, id DESC);

-- +goose Down
DROP INDEX IF EXISTS deliveries_event;
DROP INDEX IF EXISTS api_keys_created;
DROP INDEX IF EXISTS audit_logs_created;
ALTER TABLE audit_logs DROP COLUMN IF EXISTS actor_user_id;
DROP TABLE IF EXISTS admin_webauthn_challenges;
DROP TABLE IF EXISTS admin_sessions;
DROP TABLE IF EXISTS admin_webauthn_credentials;
DROP TABLE IF EXISTS admin_recovery_codes;
DROP TABLE IF EXISTS admin_users;
