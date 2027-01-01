package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/czllo/event-center/server/internal/filter"
	"github.com/czllo/event-center/server/internal/store/generated"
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

func deliveryFromGenerated(d generated.Delivery) DeliveryRow {
	return DeliveryRow{
		ID:             d.ID,
		SubscriptionID: d.SubscriptionID,
		ConsumerID:     d.ConsumerID,
		EventID:        d.EventID,
		Status:         d.Status,
		AttemptCount:   int(d.AttemptCount),
		MaxAttempts:    int(d.MaxAttempts),
		NextAttemptAt:  d.NextAttemptAt,
		LeaseToken:     d.LeaseToken,
		LeaseExpiresAt: d.LeaseExpiresAt,
		AckedAt:        d.AckedAt,
		LastError:      d.LastError,
		CreatedAt:      d.CreatedAt,
		UpdatedAt:      d.UpdatedAt,
	}
}

func deliveryNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: delivery", ErrNotFound)
	}
	return err
}

// DispatchEventTx creates one delivery per active subscription of the event's source matching its filter, inside tx.
// It is idempotent: (subscription_id, event_id) conflicts are ignored. The caller enqueues the job/commits.
func (s *Store) DispatchEventTx(ctx context.Context, tx pgx.Tx, e EventRow, maxAttempts int) ([]uuid.UUID, error) {
	q := s.queries.WithTx(tx)
	subs, err := q.ListEnabledSubscriptionsBySource(ctx, e.SourceID)
	if err != nil {
		return nil, err
	}
	actor, _ := e.Payload["actor"].(string)
	draft, _ := e.Payload["draft"].(bool)
	var created []uuid.UUID
	for _, x := range subs {
		f := filter.Parse(x.Filter)
		matches := false
		if x.SourceKind == "webhook" && x.SourceProvider == "github" {
			matches = f.MatchesGitHubEvent(x.ScopeMode, e.Type, actor, draft, e.Payload)
		} else {
			matches = f.MatchesEvent(e.Type, actor, e.Payload)
		}
		if !matches {
			continue
		}
		id := uuid.New()
		out, err := q.InsertDeliveryIfAbsent(ctx, generated.InsertDeliveryIfAbsentParams{
			ID:             id,
			SubscriptionID: x.ID,
			ConsumerID:     x.ConsumerID,
			EventID:        e.ID,
			MaxAttempts:    int32(maxAttempts),
		})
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

// Claimed is one delivery leased to a consumer along with its event and the subscription's instructions snapshot
// captured by the claim query in the same transaction.
type Claimed struct {
	Delivery             DeliveryRow
	Event                EventRow
	Instructions         string
	InstructionsRevision int64
}

func deliveryFromClaimable(c generated.ListClaimableDeliveriesRow) DeliveryRow {
	return DeliveryRow{
		ID:             c.ID,
		SubscriptionID: c.SubscriptionID,
		ConsumerID:     c.ConsumerID,
		EventID:        c.EventID,
		Status:         c.Status,
		AttemptCount:   int(c.AttemptCount),
		MaxAttempts:    int(c.MaxAttempts),
		NextAttemptAt:  c.NextAttemptAt,
		LeaseToken:     c.LeaseToken,
		LeaseExpiresAt: c.LeaseExpiresAt,
		AckedAt:        c.AckedAt,
		LastError:      c.LastError,
		CreatedAt:      c.CreatedAt,
		UpdatedAt:      c.UpdatedAt,
	}
}

// ClaimDeliveries leases up to limit claimable deliveries to consumerID. Expired leases are moved to retry (or dead
// letter when attempts are exhausted). Rows are locked with SKIP LOCKED so concurrent claimants never share a lease.
func (s *Store) ClaimDeliveries(ctx context.Context, consumerID uuid.UUID, limit int, leaseTTL time.Duration) ([]Claimed, error) {
	var claimed []Claimed
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.ExpireLeases(ctx, consumerID); err != nil {
			return err
		}
		candidates, err := q.ListClaimableDeliveries(ctx, generated.ListClaimableDeliveriesParams{
			ConsumerID: consumerID,
			Limit:      int64(limit),
		})
		if err != nil {
			return err
		}
		for _, candidate := range candidates {
			d := deliveryFromClaimable(candidate)
			token := uuid.NewString()
			expires := time.Now().UTC().Add(leaseTTL)
			updatedRow, err := q.LeaseDelivery(ctx, generated.LeaseDeliveryParams{
				ID:             d.ID,
				LeaseToken:     &token,
				LeaseExpiresAt: &expires,
			})
			if err != nil {
				return deliveryNotFound(err)
			}
			updated := deliveryFromGenerated(updatedRow)
			evRow, err := q.GetEvent(ctx, updated.EventID)
			if err != nil {
				return eventNotFound(err)
			}
			claimed = append(claimed, Claimed{
				Delivery:             updated,
				Event:                eventFromGenerated(evRow),
				Instructions:         candidate.SubscriptionInstructions,
				InstructionsRevision: candidate.SubscriptionInstructionsRevision,
			})
		}
		return nil
	})
	return claimed, err
}

// GetDelivery reads one delivery.
func (s *Store) GetDelivery(ctx context.Context, id uuid.UUID) (DeliveryRow, error) {
	d, err := s.queries.GetDelivery(ctx, id)
	if err != nil {
		return DeliveryRow{}, deliveryNotFound(err)
	}
	return deliveryFromGenerated(d), nil
}

// ListDeliveries lists deliveries newest first with optional status, subscription and event filters.
func (s *Store) ListDeliveries(ctx context.Context, limit int, cursor, status, subscriptionID, eventID string) ([]DeliveryRow, *string, error) {
	var statusPtr *string
	if status != "" {
		statusPtr = &status
	}
	var subscriptionIDPtr *uuid.UUID
	if subscriptionID != "" {
		id, err := uuid.Parse(subscriptionID)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: subscription_id", ErrInvalid)
		}
		subscriptionIDPtr = &id
	}
	var eventIDPtr *uuid.UUID
	if eventID != "" {
		id, err := uuid.Parse(eventID)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: event_id", ErrInvalid)
		}
		eventIDPtr = &id
	}
	var cursorAt *time.Time
	var cursorID *uuid.UUID
	if cursor != "" {
		t, id, err := decodeCursor(cursor)
		if err != nil {
			return nil, nil, err
		}
		cursorAt = &t
		cursorID = &id
	}
	rows, err := s.queries.ListDeliveries(ctx, generated.ListDeliveriesParams{
		Status:         statusPtr,
		SubscriptionID: subscriptionIDPtr,
		EventID:        eventIDPtr,
		CursorAt:       cursorAt,
		CursorID:       cursorID,
		Limit:          int64(limit + 1),
	})
	if err != nil {
		return nil, nil, err
	}
	var out []DeliveryRow
	for _, row := range rows {
		out = append(out, deliveryFromGenerated(row))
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
		q := s.queries.WithTx(tx)
		locked, err := q.LockDelivery(ctx, id)
		if err != nil {
			return deliveryNotFound(err)
		}
		d := deliveryFromGenerated(locked)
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
		updated, err := q.AckDelivery(ctx, id)
		if err != nil {
			return deliveryNotFound(err)
		}
		out = deliveryFromGenerated(updated)
		return nil
	})
	return out, err
}

// NackDelivery releases a leased delivery atomically: the row is locked and the lease token and expiry are validated
// before any transition, so a stale NACK can never overwrite a newer lease or acknowledgement.
func (s *Store) NackDelivery(ctx context.Context, id, consumerID uuid.UUID, token, errText string, backoff func(attempt int) time.Duration) (DeliveryRow, error) {
	var out DeliveryRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		locked, err := q.LockDelivery(ctx, id)
		if err != nil {
			return deliveryNotFound(err)
		}
		d := deliveryFromGenerated(locked)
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
			updated, err := q.DeadLetterDelivery(ctx, generated.DeadLetterDeliveryParams{ID: id, LastError: lastErr})
			if err != nil {
				return deliveryNotFound(err)
			}
			out = deliveryFromGenerated(updated)
			return nil
		}
		next := time.Now().UTC().Add(backoff(d.AttemptCount))
		updated, err := q.RetryDelivery(ctx, generated.RetryDeliveryParams{
			ID:            id,
			NextAttemptAt: next,
			LastError:     lastErr,
		})
		if err != nil {
			return deliveryNotFound(err)
		}
		out = deliveryFromGenerated(updated)
		return nil
	})
	return out, err
}

// ReplayDelivery resets a delivery to pending for manual reprocessing. The row is locked before checking and updating
// so a concurrent claim or targeted replay cannot be reset while it is leased.
func (s *Store) ReplayDelivery(ctx context.Context, id uuid.UUID) (DeliveryRow, error) {
	var out DeliveryRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		locked, err := q.LockDelivery(ctx, id)
		if err != nil {
			return deliveryNotFound(err)
		}
		d := deliveryFromGenerated(locked)
		if d.Status == "leased" {
			return fmt.Errorf("%w: delivery is currently leased", ErrConflict)
		}
		updated, err := q.ReplayDelivery(ctx, id)
		if err != nil {
			return deliveryNotFound(err)
		}
		out = deliveryFromGenerated(updated)
		return nil
	})
	if err != nil {
		return DeliveryRow{}, err
	}
	return out, nil
}

// ConsumerSchedule summarizes due work and the earliest future retry/lease deadline using database time.
type ConsumerSchedule struct {
	HasDue     bool
	NextWakeAt *time.Time
	DBNow      time.Time
}

// GetConsumerSchedule computes due work and the earliest future deadline without locking or leasing.
func (s *Store) GetConsumerSchedule(ctx context.Context, consumerID uuid.UUID) (ConsumerSchedule, error) {
	row, err := s.queries.GetConsumerSchedule(ctx, consumerID)
	if err != nil {
		return ConsumerSchedule{}, err
	}
	var next *time.Time
	for _, cand := range []any{row.NextRetryAt, row.NextLeaseAt} {
		var t time.Time
		switch v := cand.(type) {
		case time.Time:
			t = v
		case *time.Time:
			if v == nil {
				continue
			}
			t = *v
		default:
			continue
		}
		if next == nil || t.Before(*next) {
			cp := t
			next = &cp
		}
	}
	return ConsumerSchedule{
		HasDue:     row.HasDue,
		NextWakeAt: next,
		DBNow:      row.DbNow,
	}, nil
}

// HasDueDelivery checks without locking whether consumerID has any due pending/retry delivery or expired lease.
func (s *Store) HasDueDelivery(ctx context.Context, consumerID uuid.UUID) (bool, error) {
	return s.queries.HasDueDelivery(ctx, consumerID)
}

// NotifyDeliveryContention notifies all instances to schedule a bounded contention retry for consumerID.
func (s *Store) NotifyDeliveryContention(ctx context.Context, consumerID uuid.UUID) error {
	return s.queries.NotifyDeliveryContention(ctx, consumerID.String())
}

// CanStreamDeliveries revalidates that keyID is unrevoked and scoped for consumption, and that consumerID is active.
func (s *Store) CanStreamDeliveries(ctx context.Context, keyID, consumerID uuid.UUID) (bool, error) {
	return s.queries.CanStreamDeliveries(ctx, generated.CanStreamDeliveriesParams{
		KeyID:      keyID,
		ConsumerID: consumerID,
	})
}

// DeleteAcknowledgedBefore prunes acknowledged deliveries older than cutoff (retention).
func (s *Store) DeleteAcknowledgedBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	return s.queries.DeleteAcknowledgedBefore(ctx, &cutoff)
}
