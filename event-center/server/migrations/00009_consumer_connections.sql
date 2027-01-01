-- +goose Up
-- Consumer connections pair one Pi server session with one consumer. Codes and receiver tokens are stored only as
-- SHA-256 digests; expires_at is the single-use exchange deadline, not a limit on the issued receiver token.
CREATE TABLE consumer_connections (
    id uuid PRIMARY KEY,
    consumer_id uuid NOT NULL REFERENCES consumers(id) ON DELETE CASCADE,
    code_hash text NOT NULL UNIQUE,
    token_hash text UNIQUE,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired', 'revoked')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    paired_at timestamptz,
    revoked_at timestamptz,
    CONSTRAINT consumer_connections_token_shape CHECK (token_hash IS NULL OR status = 'active'),
    CONSTRAINT consumer_connections_paired_shape CHECK (paired_at IS NULL OR status IN ('active', 'revoked')),
    CONSTRAINT consumer_connections_active_complete CHECK (status <> 'active' OR (token_hash IS NOT NULL AND paired_at IS NOT NULL))
);
CREATE INDEX consumer_connections_consumer ON consumer_connections (consumer_id, created_at DESC, id DESC);

-- +goose Down
DROP TABLE consumer_connections;
