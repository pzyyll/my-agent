package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/czllo/event-center/server/internal/store/generated"
)

// Receiver queries are scoped by the consumer bound to the receiver connection. Every read either filters by
// consumer_id directly or requires a subscription owned by that consumer, so other queues behave like missing rows.

// ListReceiverSubscriptions lists subscriptions owned by consumerID newest first with a keyset cursor.
func (s *Store) ListReceiverSubscriptions(ctx context.Context, consumerID uuid.UUID, limit int, cursor string) ([]SubscriptionRow, *string, error) {
	var cursorAt *time.Time
	var cursorID *uuid.UUID
	if cursor != "" {
		t, id, err := decodeCursor(cursor)
		if err != nil {
			return nil, nil, err
		}
		cursorAt, cursorID = &t, &id
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, consumer_id, source_id, title, enabled, filter, created_at, updated_at, scope_mode,
		       instructions, instructions_revision, instructions_updated_at, instructions_updated_by
		FROM subscriptions
		WHERE consumer_id = $1
		  AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
		ORDER BY created_at DESC, id DESC
		LIMIT $2`, consumerID, int64(limit+1), cursorAt, cursorID)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []SubscriptionRow
	for rows.Next() {
		row, err := scanReceiverSubscription(rows)
		if err != nil {
			return nil, nil, err
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	items, next := encodeNextCursor(out, limit, func(r SubscriptionRow) (time.Time, uuid.UUID) { return r.CreatedAt, r.ID })
	return items, next, nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanReceiverSubscription(row rowScanner) (SubscriptionRow, error) {
	var r SubscriptionRow
	var filter []byte
	if err := row.Scan(&r.ID, &r.ConsumerID, &r.SourceID, &r.Title, &r.Enabled, &filter, &r.CreatedAt, &r.UpdatedAt, &r.ScopeMode,
		&r.Instructions, &r.InstructionsRevision, &r.InstructionsUpdatedAt, &r.InstructionsUpdatedBy); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return SubscriptionRow{}, fmt.Errorf("%w: subscription", ErrNotFound)
		}
		return SubscriptionRow{}, err
	}
	r.Filter = filter
	return r, nil
}

// GetReceiverSubscription reads one subscription only when it belongs to consumerID.
func (s *Store) GetReceiverSubscription(ctx context.Context, consumerID, id uuid.UUID) (SubscriptionRow, error) {
	row := s.pool.QueryRow(ctx, `
		SELECT id, consumer_id, source_id, title, enabled, filter, created_at, updated_at, scope_mode,
		       instructions, instructions_revision, instructions_updated_at, instructions_updated_by
		FROM subscriptions
		WHERE id = $1 AND consumer_id = $2`, id, consumerID)
	return scanReceiverSubscription(row)
}

// PatchReceiverSubscriptionEnabled toggles only enabled for a subscription owned by consumerID.
// Filter, scope_mode, source_id and consumer_id are never writable through this path.
func (s *Store) PatchReceiverSubscriptionEnabled(ctx context.Context, consumerID, id uuid.UUID, enabled bool) (SubscriptionRow, error) {
	row := s.pool.QueryRow(ctx, `
		UPDATE subscriptions
		SET enabled = $3, updated_at = now()
		WHERE id = $1 AND consumer_id = $2
		RETURNING id, consumer_id, source_id, title, enabled, filter, created_at, updated_at, scope_mode,
		          instructions, instructions_revision, instructions_updated_at, instructions_updated_by`, id, consumerID, enabled)
	return scanReceiverSubscription(row)
}

// PatchReceiverSubscriptionInstructions replaces instructions on a subscription owned by consumerID. Ownership, CAS
// revision compare and the revision history write happen under one row lock in a single transaction; a cross-consumer
// id maps to ErrNotFound and a stale revision to ErrInstructionsConflict.
func (s *Store) PatchReceiverSubscriptionInstructions(ctx context.Context, consumerID, id uuid.UUID, instructions string, expected int64) (SubscriptionRow, error) {
	if err := ValidateInstructions(instructions); err != nil {
		return SubscriptionRow{}, err
	}
	if expected < 0 {
		return SubscriptionRow{}, fmt.Errorf("%w: expected_revision must be non-negative", ErrInvalid)
	}
	var out SubscriptionRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		locked, err := q.GetReceiverSubscriptionForUpdate(ctx, generated.GetReceiverSubscriptionForUpdateParams{ID: id, ConsumerID: consumerID})
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("%w: subscription", ErrNotFound)
		}
		if err != nil {
			return err
		}
		cur := subscriptionFromGenerated(locked)
		next := cur
		changed, err := ApplyInstructions(&next, instructions, expected, "receiver")
		if err != nil {
			return err
		}
		if !changed {
			out = cur
			return nil
		}
		persisted, err := s.persistSubscriptionUpdate(ctx, q, cur, next)
		if err != nil {
			return err
		}
		out = persisted
		return nil
	})
	if err != nil {
		return SubscriptionRow{}, err
	}
	return out, nil
}

// DeleteReceiverSubscription removes one subscription (and its deliveries by cascade) only when owned by consumerID.
func (s *Store) DeleteReceiverSubscription(ctx context.Context, consumerID, id uuid.UUID) error {
	tag, err := s.pool.Exec(ctx, `DELETE FROM subscriptions WHERE id = $1 AND consumer_id = $2`, id, consumerID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: subscription", ErrNotFound)
	}
	return nil
}

// GetReceiverSource reads the summary columns of a source only when it is linked to an own subscription.
// Metadata, webhook endpoints, watcher configs and errors are never loaded on this path.
func (s *Store) GetReceiverSource(ctx context.Context, consumerID, sourceID uuid.UUID) (SourceRow, error) {
	var r SourceRow
	err := s.pool.QueryRow(ctx, `
		SELECT s.id, s.name, s.kind, s.provider, s.external_id, s.status, s.created_at, s.updated_at
		FROM sources s
		WHERE s.id = $2
		  AND EXISTS (SELECT 1 FROM subscriptions sub WHERE sub.source_id = s.id AND sub.consumer_id = $1)`, consumerID, sourceID).
		Scan(&r.ID, &r.Name, &r.Kind, &r.Provider, &r.ExternalID, &r.Status, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return SourceRow{}, fmt.Errorf("%w: source", ErrNotFound)
	}
	if err != nil {
		return SourceRow{}, err
	}
	return r, nil
}

// ReceiverDeliveryFilter selects deliveries for one own subscription.
type ReceiverDeliveryFilter struct {
	SubscriptionID uuid.UUID
	Limit          int
	Cursor         string
	Status         string
	EventID        *uuid.UUID
}

// ListReceiverDeliveries lists deliveries of one subscription owned by consumerID. Lease tokens and last_error are
// not selected, so they cannot leak from this path.
func (s *Store) ListReceiverDeliveries(ctx context.Context, consumerID uuid.UUID, f ReceiverDeliveryFilter) ([]DeliveryRow, *string, error) {
	var owned bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM subscriptions WHERE id = $1 AND consumer_id = $2)`, f.SubscriptionID, consumerID).Scan(&owned); err != nil {
		return nil, nil, err
	}
	if !owned {
		return nil, nil, fmt.Errorf("%w: subscription", ErrNotFound)
	}
	var status *string
	if f.Status != "" {
		st := f.Status
		status = &st
	}
	var cursorAt *time.Time
	var cursorID *uuid.UUID
	if f.Cursor != "" {
		t, id, err := decodeCursor(f.Cursor)
		if err != nil {
			return nil, nil, err
		}
		cursorAt, cursorID = &t, &id
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, subscription_id, consumer_id, event_id, status, attempt_count, max_attempts,
		       next_attempt_at, lease_expires_at, acked_at, created_at, updated_at
		FROM deliveries
		WHERE consumer_id = $1 AND subscription_id = $2
		  AND ($3::text IS NULL OR status = $3::text)
		  AND ($4::uuid IS NULL OR event_id = $4::uuid)
		  AND ($5::timestamptz IS NULL OR (created_at, id) < ($5::timestamptz, $6::uuid))
		ORDER BY created_at DESC, id DESC
		LIMIT $7`, consumerID, f.SubscriptionID, status, f.EventID, cursorAt, cursorID, int64(f.Limit+1))
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []DeliveryRow
	for rows.Next() {
		var d DeliveryRow
		if err := rows.Scan(&d.ID, &d.SubscriptionID, &d.ConsumerID, &d.EventID, &d.Status, &d.AttemptCount, &d.MaxAttempts,
			&d.NextAttemptAt, &d.LeaseExpiresAt, &d.AckedAt, &d.CreatedAt, &d.UpdatedAt); err != nil {
			return nil, nil, err
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	items, next := encodeNextCursor(out, f.Limit, func(d DeliveryRow) (time.Time, uuid.UUID) { return d.CreatedAt, d.ID })
	return items, next, nil
}

// GetReceiverEvent reads a UI event only when consumerID has at least one delivery for it. Payload and source
// internals are not selected; any event without an own delivery maps to ErrNotFound.
func (s *Store) GetReceiverEvent(ctx context.Context, consumerID, eventID uuid.UUID) (EventRow, error) {
	var e EventRow
	err := s.pool.QueryRow(ctx, `
		SELECT e.id, e.source_id, e.type, e.subject, e.occurred_at, e.received_at
		FROM events e
		WHERE e.id = $2
		  AND EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.id AND d.consumer_id = $1)`, consumerID, eventID).
		Scan(&e.ID, &e.SourceID, &e.Type, &e.Subject, &e.OccurredAt, &e.ReceivedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return EventRow{}, fmt.Errorf("%w: event", ErrNotFound)
	}
	if err != nil {
		return EventRow{}, err
	}
	return e, nil
}

// ClaimReceiverDeliveries claims due deliveries for the consumer bound to connectionID. The active-connection check
// runs inside the same transaction as the claim, so a committed revocation or disabled consumer can never lease new
// deliveries. The claim mechanics (lease expiry, SKIP LOCKED selection, lease tokens) are those of ClaimDeliveries.
func (s *Store) ClaimReceiverDeliveries(ctx context.Context, connectionID uuid.UUID, limit int, leaseTTL time.Duration) ([]Claimed, error) {
	var claimed []Claimed
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		var consumerID uuid.UUID
		// FOR SHARE serializes with a concurrent revoke or consumer disable: whichever commits first wins, and a
		// revocation that commits before this check always makes the claim fail.
		err := tx.QueryRow(ctx, `
			SELECT cc.consumer_id
			FROM consumer_connections cc
			JOIN consumers c ON c.id = cc.consumer_id
			WHERE cc.id = $1 AND cc.status = 'active' AND cc.revoked_at IS NULL AND c.status = 'active'
			FOR SHARE OF cc, c`, connectionID).Scan(&consumerID)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrUnauthorized
		}
		if err != nil {
			return err
		}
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
