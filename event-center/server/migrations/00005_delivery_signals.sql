-- +goose Up
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION notify_delivery_signal() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        PERFORM pg_notify('delivery_signals', NEW.consumer_id::text);
    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.status IS DISTINCT FROM OLD.status
           OR NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at
           OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at THEN
            PERFORM pg_notify('delivery_signals', NEW.consumer_id::text);
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- +goose StatementEnd

CREATE TRIGGER deliveries_signal_trigger
AFTER INSERT OR UPDATE ON deliveries
FOR EACH ROW EXECUTE FUNCTION notify_delivery_signal();

-- +goose Down
DROP TRIGGER IF EXISTS deliveries_signal_trigger ON deliveries;
DROP FUNCTION IF EXISTS notify_delivery_signal();
