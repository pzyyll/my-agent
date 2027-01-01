-- +goose Up
-- Subscription titles are mandatory short single-line labels. Existing rows inherit a cleaned and truncated copy of
-- their source name, falling back to "Subscription" when that yields no text. Control characters are replaced with a
-- space so words stay separated; leading and trailing whitespace is trimmed before and after the 120 code point cut.
ALTER TABLE subscriptions ADD COLUMN title text;

UPDATE subscriptions s
SET title = COALESCE(
    NULLIF(
        regexp_replace(
            left(
                regexp_replace(
                    regexp_replace(src.name, '[[:cntrl:]]+', ' ', 'g'),
                    '^[[:space:]]+|[[:space:]]+$', '', 'g'
                ),
                120
            ),
            '^[[:space:]]+|[[:space:]]+$', '', 'g'
        ),
        ''
    ),
    'Subscription'
)
FROM sources src
WHERE src.id = s.source_id;

ALTER TABLE subscriptions
    ALTER COLUMN title SET NOT NULL,
    ADD CONSTRAINT subscriptions_title_length CHECK (char_length(title) BETWEEN 1 AND 120),
    ADD CONSTRAINT subscriptions_title_no_control_characters CHECK (title !~ '[[:cntrl:]]');

-- +goose Down
ALTER TABLE subscriptions
    DROP CONSTRAINT subscriptions_title_no_control_characters,
    DROP CONSTRAINT subscriptions_title_length,
    DROP COLUMN title;
