-- +goose Up
ALTER TABLE subscriptions
    ADD COLUMN scope_mode text NOT NULL DEFAULT 'current'
    CHECK (scope_mode IN ('legacy_v1', 'legacy_v2', 'current'));

-- +goose StatementBegin
DO $$
DECLARE
    existing_count integer;
    legacy_mode text;
BEGIN
    SELECT count(*)
    INTO existing_count
    FROM subscriptions sub
    JOIN sources src ON src.id = sub.source_id
    WHERE src.kind = 'webhook' AND src.provider = 'github';

    IF existing_count > 0 THEN
        legacy_mode := nullif(btrim(coalesce(current_setting('event_center.github_legacy_scope', true), '')), '');
        IF legacy_mode IS NULL OR legacy_mode NOT IN ('legacy_v1', 'legacy_v2') THEN
            RAISE EXCEPTION 'migration 00006 cannot classify % existing GitHub webhook subscription(s): PostgreSQL parameter event_center.github_legacy_scope must be set to a legal value (legacy_v1 or legacy_v2) before migrating. Verify which deployed GitHub webhook receiver version is the source of truth: legacy_v1 has 5 event types before 2fd30b5; legacy_v2 adds pull_request edited and synchronize at 2fd30b5.',
                existing_count
                USING HINT = 'Set event_center.github_legacy_scope to legacy_v1 or legacy_v2 after verifying the deployed receiver version, then rerun migration 00006.';
        END IF;

        UPDATE subscriptions sub
        SET scope_mode = legacy_mode
        FROM sources src
        WHERE src.id = sub.source_id
          AND src.kind = 'webhook'
          AND src.provider = 'github';
    END IF;
END $$;
-- +goose StatementEnd

-- +goose Down
ALTER TABLE subscriptions DROP COLUMN scope_mode;
