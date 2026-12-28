-- +goose Up
ALTER TABLE idempotency_keys ADD COLUMN principal_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_pkey;
ALTER TABLE idempotency_keys ADD PRIMARY KEY (principal_id, key);
ALTER TABLE watchers ADD COLUMN known_prerelease_ids jsonb NOT NULL DEFAULT '[]'::jsonb;

-- +goose Down
ALTER TABLE watchers DROP COLUMN known_prerelease_ids;
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_pkey;
ALTER TABLE idempotency_keys ADD PRIMARY KEY (key);
ALTER TABLE idempotency_keys DROP COLUMN principal_id;
