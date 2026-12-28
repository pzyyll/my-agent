package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// ConsumerRow is a stored consumer.
type ConsumerRow struct {
	ID        uuid.UUID
	Name      string
	Status    string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// CreateConsumer inserts a consumer; duplicate name is ErrConflict.
func (s *Store) CreateConsumer(ctx context.Context, name string) (ConsumerRow, error) {
	c := ConsumerRow{ID: uuid.New(), Name: name, Status: "active"}
	err := s.pool.QueryRow(ctx, `INSERT INTO consumers(id,name,status) VALUES($1,$2,$3) RETURNING created_at, updated_at`, c.ID, c.Name, c.Status).Scan(&c.CreatedAt, &c.UpdatedAt)
	if pgconnErr(err) == "23505" {
		return ConsumerRow{}, fmt.Errorf("%w: consumer name exists", ErrConflict)
	}
	return c, err
}

// GetConsumer reads one consumer.
func (s *Store) GetConsumer(ctx context.Context, id uuid.UUID) (ConsumerRow, error) {
	var c ConsumerRow
	err := s.pool.QueryRow(ctx, `SELECT id,name,status,created_at,updated_at FROM consumers WHERE id=$1`, id).Scan(&c.ID, &c.Name, &c.Status, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return ConsumerRow{}, fmt.Errorf("%w: consumer", ErrNotFound)
	}
	return c, err
}

// ListConsumers lists consumers newest first with keyset cursor.
func (s *Store) ListConsumers(ctx context.Context, limit int, cursor string) ([]ConsumerRow, *string, error) {
	args := []any{limit + 1}
	where := ""
	if cursor != "" {
		t, id, err := decodeCursor(cursor)
		if err != nil {
			return nil, nil, err
		}
		args = append(args, t, id)
		where = fmt.Sprintf("WHERE (created_at, id) < ($%d, $%d)", len(args)-1, len(args))
	}
	rows, err := s.pool.Query(ctx, `SELECT id,name,status,created_at,updated_at FROM consumers `+where+` ORDER BY created_at DESC, id DESC LIMIT $1`, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []ConsumerRow
	for rows.Next() {
		var c ConsumerRow
		if err := rows.Scan(&c.ID, &c.Name, &c.Status, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, nil, err
		}
		out = append(out, c)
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
	err = s.pool.QueryRow(ctx, `UPDATE consumers SET name=$2, status=$3, updated_at=now() WHERE id=$1 RETURNING updated_at`, id, c.Name, c.Status).Scan(&c.UpdatedAt)
	if pgconnErr(err) == "23505" {
		return ConsumerRow{}, fmt.Errorf("%w: consumer name exists", ErrConflict)
	}
	return c, err
}

func pgconnErr(err error) string {
	var e *pgconn.PgError
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

