package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/czllo/event-center/server/internal/store/generated"
)

// ConsumerRow is a stored consumer.
type ConsumerRow struct {
	ID        uuid.UUID
	Name      string
	Status    string
	CreatedAt time.Time
	UpdatedAt time.Time
	// LastSeenAt is the last client stream heartbeat or claim; nil means no client has been seen.
	LastSeenAt *time.Time
	// Online reports client activity within the online window, judged by the database clock.
	Online bool
}

func consumerFromGenerated(c generated.GetConsumerRow) ConsumerRow {
	return ConsumerRow{ID: c.ID, Name: c.Name, Status: c.Status, CreatedAt: c.CreatedAt, UpdatedAt: c.UpdatedAt, LastSeenAt: c.LastSeenAt, Online: c.Online}
}

// TouchConsumer records client activity (a stream heartbeat or claim) for a consumer.
func (s *Store) TouchConsumer(ctx context.Context, id uuid.UUID) error {
	return s.queries.TouchConsumer(ctx, id)
}

// CreateConsumer inserts a consumer; duplicate name is ErrConflict.
func (s *Store) CreateConsumer(ctx context.Context, name string) (ConsumerRow, error) {
	c := ConsumerRow{ID: uuid.New(), Name: name, Status: "active"}
	row, err := s.queries.CreateConsumer(ctx, generated.CreateConsumerParams{ID: c.ID, Name: c.Name, Status: c.Status})
	if pgconnErr(err) == "23505" {
		return ConsumerRow{}, fmt.Errorf("%w: consumer name exists", ErrConflict)
	}
	if err == nil {
		c.CreatedAt = row.CreatedAt
		c.UpdatedAt = row.UpdatedAt
	}
	return c, err
}

// GetConsumer reads one consumer.
func (s *Store) GetConsumer(ctx context.Context, id uuid.UUID) (ConsumerRow, error) {
	c, err := s.queries.GetConsumer(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ConsumerRow{}, fmt.Errorf("%w: consumer", ErrNotFound)
	}
	if err != nil {
		return ConsumerRow{}, err
	}
	return consumerFromGenerated(c), nil
}

// ListConsumers lists consumers newest first with keyset cursor.
func (s *Store) ListConsumers(ctx context.Context, limit int, cursor string) ([]ConsumerRow, *string, error) {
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
	rows, err := s.queries.ListConsumers(ctx, generated.ListConsumersParams{
		CursorAt: cursorAt,
		CursorID: cursorID,
		Limit:    int64(limit + 1),
	})
	if err != nil {
		return nil, nil, err
	}
	var out []ConsumerRow
	for _, row := range rows {
		out = append(out, consumerFromGenerated(generated.GetConsumerRow(row)))
	}
	items, next := encodeNextCursor(out, limit, func(c ConsumerRow) (time.Time, uuid.UUID) { return c.CreatedAt, c.ID })
	return items, next, nil
}

// PatchConsumer updates name/status when provided.
func (s *Store) PatchConsumer(ctx context.Context, id uuid.UUID, name, status *string) (ConsumerRow, error) {
	c, err := s.GetConsumer(ctx, id)
	if err != nil {
		return ConsumerRow{}, err
	}
	if name != nil {
		c.Name = *name
	}
	if status != nil {
		c.Status = *status
	}
	updatedAt, err := s.queries.PatchConsumer(ctx, generated.PatchConsumerParams{ID: id, Name: c.Name, Status: c.Status})
	if pgconnErr(err) == "23505" {
		return ConsumerRow{}, fmt.Errorf("%w: consumer name exists", ErrConflict)
	}
	if err == nil {
		c.UpdatedAt = updatedAt
	}
	return c, err
}

// DeleteConsumer removes a consumer (subscriptions and deliveries cascade).
func (s *Store) DeleteConsumer(ctx context.Context, id uuid.UUID) error {
	rows, err := s.queries.DeleteConsumer(ctx, id)
	if err != nil {
		return err
	}
	if rows == 0 {
		return fmt.Errorf("%w: consumer", ErrNotFound)
	}
	return nil
}

func pgconnErr(err error) string {
	var e *pgconn.PgError
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}
