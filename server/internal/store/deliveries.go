package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/czllo/event-center/server/internal/filter"
)

// DeliveryRow is a stored delivery.
type DeliveryRow struct {
	ID             uuid.UUID
	SubscriptionID uuid.UUID
	ConsumerID     uuid.UUID
	EventID        uuid.UUID
	Status         string
	AttemptCount   int
	MaxAttempts    int
	NextAttemptAt  time.Time
	LeaseToken     *string
	LeaseExpiresAt *time.Time
	AckedAt        *time.Time
	LastError      *string
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

const deliveryColumns = `id,subscription_id,consumer_id,event_id,status,attempt_count,max_attempts,next_attempt_at,lease_token,lease_expires_at,acked_at,last_error,created_at,updated_at`

func scanDelivery(row pgx.Row) (DeliveryRow, error) {
	var d DeliveryRow
	err := row.Scan(&d.ID, &d.SubscriptionID, &d.ConsumerID, &d.EventID, &d.Status, &d.AttemptCount, &d.MaxAttempts, &d.NextAttemptAt, &d.LeaseToken, &d.LeaseExpiresAt, &d.AckedAt, &d.LastError, &d.CreatedAt, &d.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return DeliveryRow{}, fmt.Errorf("%w: delivery", ErrNotFound)
	}
	return d, err
}

// DispatchEventTx creates one delivery per active subscription of the event's source matching its filter, inside tx.
// It is idempotent: (subscription_id, event_id) conflicts are ignored. The caller enqueues the job/commits.
func (s *Store) DispatchEventTx(ctx context.Context, tx pgx.Tx, e EventRow, maxAttempts int) ([]uuid.UUID, error) {
	rows, err := tx.Query(ctx, `SELECT id, consumer_id, filter FROM subscriptions WHERE source_id=$1 AND enabled=true`, e.SourceID)
	if err != nil {
		return nil, err
	}
	type sub struct {
		id         uuid.UUID
		consumerID uuid.UUID
		filter     []byte
	}
	var subs []sub
	for rows.Next() {
		var x sub
		if err := rows.Scan(&x.id, &x.consumerID, &x.filter); err != nil {
			rows.Close()
			return nil, err
		}
		subs = append(subs, x)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	actor, _ := e.Payload["actor"].(string)
	var created []uuid.UUID
	for _, x := range subs {
		f := filter.Parse(x.filter)
		if !f.Matches(e.Type, actor) {
			continue
		}
		id := uuid.New()
		var out uuid.UUID
		err := tx.QueryRow(ctx, `INSERT INTO deliveries(id,subscription_id,consumer_id,event_id,status,max_attempts)
			VALUES($1,$2,$3,$4,'pending',$5) ON CONFLICT (subscription_id,event_id) DO NOTHING RETURNING id`,
			id, x.id, x.consumerID, e.ID, maxAttempts).Scan(&out)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		created = append(created, out)
	}
	return created, nil
}

// Claimed is one delivery leased to a consumer along with its event.
type Claimed struct {
	Delivery DeliveryRow
	Event    EventRow
}

// ClaimDeliveries leases up to limit claimable deliveries to consumerID. Expired leases are moved to retry (or dead
// letter when attempts are exhausted). Rows are locked with SKIP LOCKED so concurrent claimants never share a lease.
func (s *Store) ClaimDeliveries(ctx context.Context, consumerID uuid.UUID, limit int, leaseTTL time.Duration) ([]Claimed, error) {
	var claimed []Claimed
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE deliveries SET status = CASE WHEN attempt_count >= max_attempts THEN 'dead_letter' ELSE 'retry' END,
			lease_token=NULL, lease_expires_at=NULL, next_attempt_at=now(), updated_at=now()
			WHERE consumer_id=$1 AND status='leased' AND lease_expires_at <= now()`, consumerID)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT `+deliveryColumns+` FROM deliveries
			WHERE consumer_id=$1 AND status IN ('pending','retry') AND next_attempt_at <= now()
			ORDER BY next_attempt_at ASC, created_at ASC FOR UPDATE SKIP LOCKED LIMIT $2`, consumerID, limit)
		if err != nil {
			return err
		}
		var candidates []DeliveryRow
		for rows.Next() {
			d, err := scanDelivery(rows)
			if err != nil {
				rows.Close()
				return err
			}
			candidates = append(candidates, d)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, d := range candidates {
			token := uuid.NewString()
			expires := time.Now().UTC().Add(leaseTTL)
			updated, err := scanDelivery(tx.QueryRow(ctx, `UPDATE deliveries SET status='leased', attempt_count=attempt_count+1, lease_token=$2, lease_expires_at=$3, updated_at=now() WHERE id=$1 RETURNING `+deliveryColumns, d.ID, token, expires))
			if err != nil {
				return err
			}
			ev, err := scanEvent(tx.QueryRow(ctx, `SELECT `+eventColumns+` FROM events WHERE id=$1`, updated.EventID))
			if err != nil {
				return err
			}
			claimed = append(claimed, Claimed{Delivery: updated, Event: ev})
		}
		return nil
	})
	return claimed, err
}

// GetDelivery reads one delivery.
func (s *Store) GetDelivery(ctx context.Context, id uuid.UUID) (DeliveryRow, error) {
	return scanDelivery(s.pool.QueryRow(ctx, `SELECT `+deliveryColumns+` FROM deliveries WHERE id=$1`, id))
}

// ListDeliveries lists deliveries newest first with optional status/subscription filter.
func (s *Store) ListDeliveries(ctx context.Context, limit int, cursor, status, subscriptionID string) ([]DeliveryRow, *string, error) {
	args := []any{}
	conds := []string{"1=1"}
	if status != "" {
		args = append(args, status)
		conds = append(conds, fmt.Sprintf("status=$%d", len(args)))
	}
	if subscriptionID != "" {
		id, err := uuid.Parse(subscriptionID)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: subscription_id", ErrInvalid)
		}
		args = append(args, id)
		conds = append(conds, fmt.Sprintf("subscription_id=$%d", len(args)))
	}
	if cursor != "" {
		t, id, err := decodeCursor(cursor)
		if err != nil {
			return nil, nil, err
		}
		args = append(args, t, id)
		conds = append(conds, fmt.Sprintf("(created_at, id) < ($%d, $%d)", len(args)-1, len(args)))
	}
	args = append(args, limit+1)
	rows, err := s.pool.Query(ctx, fmt.Sprintf(`SELECT %s FROM deliveries WHERE %s ORDER BY created_at DESC, id DESC LIMIT $%d`, deliveryColumns, joinAnd(conds), len(args)), args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []DeliveryRow
	for rows.Next() {
		d, err := scanDelivery(rows)
		if err != nil {
			return nil, nil, err
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	items, next := encodeNextCursor(out, limit, func(d DeliveryRow) (time.Time, uuid.UUID) { return d.CreatedAt, d.ID })
	return items, next, nil
}

// AckDelivery acknowledges a leased delivery atomically: the row is locked, the consumer, lease token and expiry are
// checked against the latest committed state, and the acknowledgement is written under the same lock. A retry with the
// same token after acknowledgement succeeds idempotently.
func (s *Store) AckDelivery(ctx context.Context, id, consumerID uuid.UUID, token string) (DeliveryRow, error) {
	var out DeliveryRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		d, err := scanDelivery(tx.QueryRow(ctx, `SELECT `+deliveryColumns+` FROM deliveries WHERE id=$1 FOR UPDATE`, id))
		if err != nil {
			return err
		}
		if d.ConsumerID != consumerID {
			return fmt.Errorf("%w: wrong consumer", ErrNotFound)
		}
		if d.Status == "acknowledged" && d.LeaseToken != nil && *d.LeaseToken == token {
			out = d
			return nil
		}
		if d.Status != "leased" || d.LeaseToken == nil || *d.LeaseToken != token || d.LeaseExpiresAt == nil || !d.LeaseExpiresAt.After(time.Now()) {
			return fmt.Errorf("%w: lease token is not current or has expired", ErrLeaseConflict)
		}
		out, err = scanDelivery(tx.QueryRow(ctx, `UPDATE deliveries SET status='acknowledged', acked_at=now(), lease_expires_at=NULL, updated_at=now() WHERE id=$1 RETURNING `+deliveryColumns, id))
		return err
	})
	return out, err
}

// NackDelivery releases a leased delivery atomically: the row is locked and the lease token and expiry are validated
// before any transition, so a stale NACK can never overwrite a newer lease or acknowledgement.
func (s *Store) NackDelivery(ctx context.Context, id, consumerID uuid.UUID, token, errText string, backoff func(attempt int) time.Duration) (DeliveryRow, error) {
	var out DeliveryRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		d, err := scanDelivery(tx.QueryRow(ctx, `SELECT `+deliveryColumns+` FROM deliveries WHERE id=$1 FOR UPDATE`, id))
		if err != nil {
			return err
		}
		if d.ConsumerID != consumerID {
			return fmt.Errorf("%w: wrong consumer", ErrNotFound)
		}
		if d.Status != "leased" || d.LeaseToken == nil || *d.LeaseToken != token || d.LeaseExpiresAt == nil || !d.LeaseExpiresAt.After(time.Now()) {
			return fmt.Errorf("%w: lease token is not current or has expired", ErrLeaseConflict)
		}
		var lastErr *string
		if errText != "" {
			lastErr = &errText
		}
		if d.AttemptCount >= d.MaxAttempts {
			out, err = scanDelivery(tx.QueryRow(ctx, `UPDATE deliveries SET status='dead_letter', lease_token=NULL, lease_expires_at=NULL, last_error=$2, updated_at=now() WHERE id=$1 RETURNING `+deliveryColumns, id, lastErr))
			return err
		}
		next := time.Now().UTC().Add(backoff(d.AttemptCount))
		out, err = scanDelivery(tx.QueryRow(ctx, `UPDATE deliveries SET status='retry', lease_token=NULL, lease_expires_at=NULL, next_attempt_at=$2, last_error=$3, updated_at=now() WHERE id=$1 RETURNING `+deliveryColumns, id, next, lastErr))
		return err
	})
	return out, err
}

// ReplayDelivery resets a delivery to pending for manual reprocessing.
func (s *Store) ReplayDelivery(ctx context.Context, id uuid.UUID) (DeliveryRow, error) {
	d, err := s.GetDelivery(ctx, id)
	if err != nil {
		return DeliveryRow{}, err
	}
	if d.Status == "leased" {
		return DeliveryRow{}, fmt.Errorf("%w: delivery is currently leased", ErrConflict)
	}
	return scanDelivery(s.pool.QueryRow(ctx, `UPDATE deliveries SET status='pending', attempt_count=0, next_attempt_at=now(), lease_token=NULL, lease_expires_at=NULL, acked_at=NULL, last_error=NULL, updated_at=now() WHERE id=$1 RETURNING `+deliveryColumns, id))
}

// DeleteAcknowledgedBefore prunes acknowledged deliveries older than cutoff (retention).
func (s *Store) DeleteAcknowledgedBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM deliveries WHERE status='acknowledged' AND acked_at < $1`, cutoff)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
