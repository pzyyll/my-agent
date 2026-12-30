package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/czllo/event-center/server/internal/store/generated"
)

// SubscriptionRow is a stored subscription.
type SubscriptionRow struct {
	ID         uuid.UUID
	ConsumerID uuid.UUID
	SourceID   uuid.UUID
	Enabled    bool
	Filter     json.RawMessage
	ScopeMode  string
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

func subscriptionFromGenerated(r generated.Subscription) SubscriptionRow {
	return SubscriptionRow{
		ID:         r.ID,
		ConsumerID: r.ConsumerID,
		SourceID:   r.SourceID,
		Enabled:    r.Enabled,
		Filter:     json.RawMessage(r.Filter),
		ScopeMode:  r.ScopeMode,
		CreatedAt:  r.CreatedAt,
		UpdatedAt:  r.UpdatedAt,
	}
}

func subscriptionNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: subscription", ErrNotFound)
	}
	return err
}

// CreateSubscription inserts a subscription after verifying consumer and source exist (FK violations map to ErrNotFound).
func (s *Store) CreateSubscription(ctx context.Context, consumerID, sourceID uuid.UUID, enabled bool, filter json.RawMessage) (SubscriptionRow, error) {
	row := SubscriptionRow{ID: uuid.New(), ConsumerID: consumerID, SourceID: sourceID, Enabled: enabled, Filter: filter, ScopeMode: "current"}
	if len(row.Filter) == 0 {
		row.Filter = json.RawMessage(`{}`)
	}
	created, err := s.queries.CreateSubscription(ctx, generated.CreateSubscriptionParams{
		ID:         row.ID,
		ConsumerID: row.ConsumerID,
		SourceID:   row.SourceID,
		Enabled:    row.Enabled,
		Filter:     []byte(row.Filter),
		ScopeMode:  row.ScopeMode,
	})
	if pgconnErr(err) == "23503" {
		return SubscriptionRow{}, fmt.Errorf("%w: consumer or source", ErrNotFound)
	}
	if err == nil {
		row.ScopeMode = created.ScopeMode
		row.CreatedAt = created.CreatedAt
		row.UpdatedAt = created.UpdatedAt
	}
	return row, err
}

// GetSubscription reads a subscription.
func (s *Store) GetSubscription(ctx context.Context, id uuid.UUID) (SubscriptionRow, error) {
	r, err := s.queries.GetSubscription(ctx, id)
	if err != nil {
		return SubscriptionRow{}, subscriptionNotFound(err)
	}
	return subscriptionFromGenerated(r), nil
}

// ListSubscriptions lists subscriptions newest first with optional filters.
func (s *Store) ListSubscriptions(ctx context.Context, limit int, cursor string, consumerID, sourceID *uuid.UUID) ([]SubscriptionRow, *string, error) {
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
	rows, err := s.queries.ListSubscriptions(ctx, generated.ListSubscriptionsParams{
		ConsumerID: consumerID,
		SourceID:   sourceID,
		CursorAt:   cursorAt,
		CursorID:   cursorID,
		Limit:      int64(limit + 1),
	})
	if err != nil {
		return nil, nil, err
	}
	var out []SubscriptionRow
	for _, row := range rows {
		out = append(out, subscriptionFromGenerated(row))
	}
	items, next := encodeNextCursor(out, limit, func(r SubscriptionRow) (time.Time, uuid.UUID) { return r.CreatedAt, r.ID })
	return items, next, nil
}

// PatchSubscription changes enabled/filter when provided and preserves scope_mode.
func (s *Store) PatchSubscription(ctx context.Context, id uuid.UUID, enabled *bool, filter json.RawMessage) (SubscriptionRow, error) {
	return s.PatchSubscriptionWithScope(ctx, id, enabled, filter, "")
}

// PatchSubscriptionWithScope changes enabled/filter when provided and sets scopeMode unless it is empty.
func (s *Store) PatchSubscriptionWithScope(ctx context.Context, id uuid.UUID, enabled *bool, filter json.RawMessage, scopeMode string) (SubscriptionRow, error) {
	cur, err := s.GetSubscription(ctx, id)
	if err != nil {
		return SubscriptionRow{}, err
	}
	if enabled != nil {
		cur.Enabled = *enabled
	}
	if filter != nil {
		cur.Filter = filter
	}
	if scopeMode != "" {
		cur.ScopeMode = scopeMode
	}
	updated, err := s.queries.PatchSubscription(ctx, generated.PatchSubscriptionParams{
		ID:        id,
		Enabled:   cur.Enabled,
		Filter:    []byte(cur.Filter),
		ScopeMode: cur.ScopeMode,
	})
	if err != nil {
		return SubscriptionRow{}, err
	}
	cur.ScopeMode = updated.ScopeMode
	cur.UpdatedAt = updated.UpdatedAt
	return cur, nil
}

// DeleteSubscription removes a subscription (deliveries cascade).
func (s *Store) DeleteSubscription(ctx context.Context, id uuid.UUID) error {
	rows, err := s.queries.DeleteSubscription(ctx, id)
	if err != nil {
		return err
	}
	if rows == 0 {
		return fmt.Errorf("%w: subscription", ErrNotFound)
	}
	return nil
}
