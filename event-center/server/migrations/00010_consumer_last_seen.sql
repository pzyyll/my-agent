-- +goose Up
-- Last time a client held a delivery stream open or claimed deliveries for this consumer. NULL means no client has been
-- seen since this column was added. Administrative reads and edits never change it.
ALTER TABLE consumers ADD COLUMN last_seen_at timestamptz;

-- +goose Down
ALTER TABLE consumers DROP COLUMN last_seen_at;
