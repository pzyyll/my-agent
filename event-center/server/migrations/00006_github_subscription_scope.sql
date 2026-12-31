-- +goose Up
ALTER TABLE subscriptions
    ADD COLUMN scope_mode text NOT NULL DEFAULT 'current'
    CHECK (scope_mode IN ('legacy_v1', 'legacy_v2', 'current'));

-- Existing GitHub webhook subscriptions were created by a receiver that did not
-- understand the current wildcard scope. Every published image before this
-- migration only delivered the five legacy_v1 types. The upgrade therefore
-- classifies those rows as legacy_v1 and leaves their stored filters unchanged.
-- An optional session parameter event_center.github_legacy_scope=legacy_v2
-- records an unreleased receiver that already delivered pull_request edited
-- and synchronize. A missing or unrecognized value never blocks startup.
-- +goose StatementBegin
DO $$
DECLARE
    existing_count integer;
    requested text;
    legacy_mode text;
BEGIN
    SELECT count(*)
    INTO existing_count
    FROM subscriptions sub
    JOIN sources src ON src.id = sub.source_id
    WHERE src.kind = 'webhook' AND src.provider = 'github';

    IF existing_count = 0 THEN
        RETURN;
    END IF;

    requested := nullif(btrim(coalesce(current_setting('event_center.github_legacy_scope', true), '')), '');
    IF requested = 'legacy_v2' THEN
        legacy_mode := 'legacy_v2';
    ELSE
        legacy_mode := 'legacy_v1';
        IF requested IS NOT NULL AND requested <> 'legacy_v1' THEN
            RAISE WARNING 'migration 00006 ignored event_center.github_legacy_scope=%; classifying % GitHub webhook subscription(s) as legacy_v1',
                requested, existing_count;
        END IF;
    END IF;

    UPDATE subscriptions sub
    SET scope_mode = legacy_mode
    FROM sources src
    WHERE src.id = sub.source_id
      AND src.kind = 'webhook'
      AND src.provider = 'github';
END $$;
-- +goose StatementEnd

-- +goose Down
ALTER TABLE subscriptions DROP COLUMN scope_mode;
