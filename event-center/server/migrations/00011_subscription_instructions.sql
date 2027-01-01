-- +goose Up
-- Persistent per-subscription instructions. Existing rows keep empty instructions at revision 0 with the creation
-- time as the initial instructions timestamp and source legacy. New rows use management or mcp; receiver writes
-- start at revision 1 only when receiver replaces an existing text. Version history is written in the same
-- transaction as each instructions change and cascades with its subscription.
ALTER TABLE subscriptions
    ADD COLUMN instructions text NOT NULL DEFAULT '',
    ADD COLUMN instructions_revision bigint NOT NULL DEFAULT 0,
    ADD COLUMN instructions_updated_at timestamptz,
    ADD COLUMN instructions_updated_by text NOT NULL DEFAULT 'legacy';

UPDATE subscriptions SET instructions_updated_at = created_at;

ALTER TABLE subscriptions
    ALTER COLUMN instructions_updated_at SET NOT NULL,
    ALTER COLUMN instructions_updated_at SET DEFAULT now(),
    ADD CONSTRAINT subscriptions_instructions_length CHECK (char_length(instructions) <= 16000),
    ADD CONSTRAINT subscriptions_instructions_revision_nonnegative CHECK (instructions_revision >= 0),
    ADD CONSTRAINT subscriptions_instructions_revision_body CHECK (instructions_revision > 0 OR instructions = ''),
    ADD CONSTRAINT subscriptions_instructions_updated_by
        CHECK (instructions_updated_by IN ('management', 'receiver', 'mcp', 'legacy'));

CREATE TABLE subscription_instruction_revisions (
    subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    revision bigint NOT NULL CHECK (revision > 0),
    instructions text NOT NULL CHECK (char_length(instructions) <= 16000),
    updated_at timestamptz NOT NULL,
    updated_by text NOT NULL CHECK (updated_by IN ('management', 'receiver', 'mcp', 'legacy')),
    PRIMARY KEY (subscription_id, revision)
);

-- +goose Down
DROP TABLE subscription_instruction_revisions;

ALTER TABLE subscriptions
    DROP CONSTRAINT subscriptions_instructions_updated_by,
    DROP CONSTRAINT subscriptions_instructions_revision_body,
    DROP CONSTRAINT subscriptions_instructions_revision_nonnegative,
    DROP CONSTRAINT subscriptions_instructions_length,
    DROP COLUMN instructions_updated_by,
    DROP COLUMN instructions_updated_at,
    DROP COLUMN instructions_revision,
    DROP COLUMN instructions;
