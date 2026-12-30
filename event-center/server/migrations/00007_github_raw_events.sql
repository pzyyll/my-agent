-- +goose Up
CREATE TABLE github_raw_events (
    event_id uuid PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    body bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX github_raw_events_expires_at ON github_raw_events (expires_at);

-- Duplicate delivery statistics are tracked per event for GitHub intake. NULL means unknown for historical rows
-- that existed before tracking began; new GitHub events initialize to zero.
ALTER TABLE events
    ADD COLUMN duplicate_count integer CHECK (duplicate_count IS NULL OR duplicate_count >= 0);

-- +goose Down
DROP TABLE github_raw_events;
ALTER TABLE events DROP COLUMN duplicate_count;
