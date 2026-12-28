-- +goose Up
CREATE TABLE consumers (
    id uuid PRIMARY KEY,
    name text NOT NULL UNIQUE,
    status text NOT NULL CHECK (status IN ('active', 'disabled')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sources (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('webhook', 'watcher')),
    provider text NOT NULL CHECK (provider IN ('github', 'generic')),
    external_id text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sources_unique_monitor ON sources (kind, provider, external_id)
    WHERE external_id <> '' AND status <> 'archived';
CREATE INDEX sources_created ON sources (created_at DESC, id DESC);

CREATE TABLE webhook_endpoints (
    source_id uuid PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
    public_id text NOT NULL UNIQUE,
    verification_type text NOT NULL CHECK (verification_type IN ('hmac_sha256', 'bearer')),
    secret_ciphertext text NOT NULL,
    external_hook_id text,
    verified_at timestamptz,
    last_received_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE watchers (
    source_id uuid PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
    interval_seconds integer NOT NULL,
    config jsonb NOT NULL,
    known_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    etag text,
    last_checked_at timestamptz,
    next_check_at timestamptz,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX watchers_due ON watchers (next_check_at) WHERE next_check_at IS NOT NULL;

CREATE TABLE events (
    id uuid PRIMARY KEY,
    source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    external_id text NOT NULL,
    type text NOT NULL,
    subject text NOT NULL DEFAULT '',
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    source_uri text NOT NULL DEFAULT '',
    occurred_at timestamptz NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source_id, external_id)
);
CREATE INDEX events_created ON events (received_at DESC, id DESC);
CREATE INDEX events_source ON events (source_id, received_at DESC);
CREATE INDEX events_type ON events (type, received_at DESC);

CREATE TABLE subscriptions (
    id uuid PRIMARY KEY,
    consumer_id uuid NOT NULL REFERENCES consumers(id) ON DELETE CASCADE,
    source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    enabled boolean NOT NULL DEFAULT true,
    filter jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_created ON subscriptions (created_at DESC, id DESC);
CREATE INDEX subscriptions_source ON subscriptions (source_id) WHERE enabled;

CREATE TABLE deliveries (
    id uuid PRIMARY KEY,
    subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    consumer_id uuid NOT NULL REFERENCES consumers(id) ON DELETE CASCADE,
    event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('pending', 'leased', 'retry', 'acknowledged', 'dead_letter')),
    attempt_count integer NOT NULL DEFAULT 0,
    max_attempts integer NOT NULL,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    lease_token text,
    lease_expires_at timestamptz,
    acked_at timestamptz,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (subscription_id, event_id)
);
CREATE INDEX deliveries_claimable ON deliveries (consumer_id, status, next_attempt_at, created_at);
CREATE INDEX deliveries_lease ON deliveries (lease_expires_at) WHERE status = 'leased';
CREATE INDEX deliveries_created ON deliveries (created_at DESC, id DESC);

CREATE TABLE api_keys (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    prefix text NOT NULL,
    key_hash text NOT NULL UNIQUE,
    scopes text[] NOT NULL DEFAULT '{}',
    consumer_id uuid REFERENCES consumers(id) ON DELETE CASCADE,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
);
CREATE INDEX api_keys_consumer ON api_keys (consumer_id) WHERE consumer_id IS NOT NULL;

CREATE TABLE audit_logs (
    id bigserial PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT now(),
    actor_key_id uuid,
    actor_name text NOT NULL DEFAULT '',
    action text NOT NULL,
    resource_type text NOT NULL DEFAULT '',
    resource_id text NOT NULL DEFAULT '',
    request_id text NOT NULL DEFAULT '',
    status integer NOT NULL DEFAULT 0,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_logs_at ON audit_logs (at DESC);

CREATE TABLE idempotency_keys (
    key text PRIMARY KEY,
    method text NOT NULL,
    path text NOT NULL,
    request_hash text NOT NULL,
    status integer NOT NULL,
    content_type text NOT NULL,
    response_body bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE idempotency_keys;
DROP TABLE audit_logs;
DROP TABLE api_keys;
DROP TABLE deliveries;
DROP TABLE subscriptions;
DROP TABLE events;
DROP TABLE watchers;
DROP TABLE webhook_endpoints;
DROP TABLE sources;
DROP TABLE consumers;
