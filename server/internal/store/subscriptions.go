package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// SubscriptionRow is a stored subscription.
type SubscriptionRow struct {
	ID           uuid.UUID
	ConsumerID   uuid.UUID
	SourceID     uuid.UUID
	Enabled      bool
	Filter       json.RawMessage
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

const subColumns = `id,consumer_id,source_id,enabled,filter,created_at,updated_at`

func scanSub(row pgx.Row) (SubscriptionRow, error) {
	var s SubscriptionRow
	err := row.Scan(&s.ID, &s.ConsumerID, &s.SourceID, &s.Enabled, &s.Filter, &s.CreatedAt, &s.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return SubscriptionRow{}, fmt.Errorf("%w: subscription", ErrNotFound)
	}
	return s, err
}

// CreateSubscription inserts a subscription after verifying consumer and source exist (FK violations map to ErrNotFound).
func (s *Store) CreateSubscription(ctx context.Context, consumerID, sourceID uuid.UUID, enabled bool, filter json.RawMessage) (SubscriptionRow, error) {
	row := SubscriptionRow{ID: uuid.New(), ConsumerID: consumerID, SourceID: sourceID, Enabled: enabled, Filter: filter}
	if len(row.Filter) == 0 {
		row.Filter = json.RawMessage(`{}`)
	}
	err := s.pool.QueryRow(ctx, `INSERT INTO subscriptions(id,consumer_id,source_id,enabled,filter) VALUES($1,$2,$3,$4,$5) RETURNING created_at, updated_at`,
		row.ID, row.ConsumerID, row.SourceID, row.Enabled, []byte(row.Filter)).Scan(&row.CreatedAt, &row.UpdatedAt)
	if pgconnErr(err) == "23503" {
		return SubscriptionRow{}, fmt.Errorf("%w: consumer or source", ErrNotFound)
	}
	return row, err
}

// GetSubscription reads a subscription.
func (s *Store) GetSubscription(ctx context.Context, id uuid.UUID) (SubscriptionRow, error) {
	return scanSub(s.pool.QueryRow(ctx, `SELECT `+subColumns+` FROM subscriptions WHERE id=$1`, id))
}

// ListSubscriptions lists subscriptions newest first with optional filters.
func (s *Store) ListSubscriptions(ctx context.Context, limit int, cursor string, consumerID, sourceID *uuid.UUID) ([]SubscriptionRow, *string, error) {
	args := []any{}
	conds := []string{"1=1"}
	if consumerID != nil {
		args = append(args, *consumerID)
		conds = append(conds, fmt.Sprintf("consumer_id=$%d", len(args)))
	}
	if sourceID != nil {
		args = append(args, *sourceID)
		conds = append(conds, fmt.Sprintf("source_id=$%d", len(args)))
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
	rows, err := s.pool.Query(ctx, fmt.Sprintf(`SELECT %s FROM subscriptions WHERE %s ORDER BY created_at DESC, id DESC LIMIT $%d`, subColumns, joinAnd(conds), len(args)), args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []SubscriptionRow
	for rows.Next() {
		var r SubscriptionRow
		if err := rows.Scan(&r.ID, &r.ConsumerID, &r.SourceID, &r.Enabled, &r.Filter, &r.CreatedAt, &r.UpdatedAt); err != nil {
			return nil, nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	items, next := encodeNextCursor(out, limit, func(r SubscriptionRow) (time.Time, uuid.UUID) { return r.CreatedAt, r.ID })
	return items, next, nil
}

// PatchSubscription changes enabled/filter when provided.
func (s *Store) PatchSubscription(ctx context.Context, id uuid.UUID, enabled *bool, filter json.RawMessage) (SubscriptionRow, error) {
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
	err = s.pool.QueryRow(ctx, `UPDATE subscriptions SET enabled=$2, filter=$3, updated_at=now() WHERE id=$1 RETURNING updated_at`, id, cur.Enabled, []byte(cur.Filter)).Scan(&cur.UpdatedAt)
	return cur, err
}

// DeleteSubscription removes a subscription (deliveries cascade).
func (s *Store) DeleteSubscription(ctx context.Context, id uuid.UUID) error {
	tag, err := s.pool.Exec(ctx, `DELETE FROM subscriptions WHERE id=$1`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: subscription", ErrNotFound)
	}
	return nil
}
