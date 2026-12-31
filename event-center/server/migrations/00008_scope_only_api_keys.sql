-- +goose Up
-- Do not silently grant global queue access to existing credentials.
LOCK TABLE api_keys IN ACCESS EXCLUSIVE MODE;
UPDATE api_keys SET revoked_at = now()
WHERE revoked_at IS NULL AND (consumer_id IS NOT NULL OR scopes = ARRAY['deliveries:consume']::text[]);

-- The old CLI issued all scopes, but unbound keys could not consume deliveries.
UPDATE api_keys SET scopes = array_remove(scopes, 'deliveries:consume')
WHERE revoked_at IS NULL AND 'deliveries:consume' = ANY(scopes);

DROP INDEX IF EXISTS api_keys_consumer;
ALTER TABLE api_keys DROP COLUMN consumer_id;

-- +goose Down
ALTER TABLE api_keys ADD COLUMN consumer_id uuid REFERENCES consumers(id) ON DELETE CASCADE;
CREATE INDEX api_keys_consumer ON api_keys (consumer_id) WHERE consumer_id IS NOT NULL;
