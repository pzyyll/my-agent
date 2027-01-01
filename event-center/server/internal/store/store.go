// Package store holds Event Center's PostgreSQL access and row mapping. SQL lives in queries/*.sql and is compiled by
// sqlc; transaction boundaries (event + dispatch job, claim leases, delivery transitions) remain explicit here.
package store

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/czllo/event-center/server/internal/store/generated"
)

// Sentinel errors mapped to HTTP responses by the API layer.
var (
	ErrNotFound             = errors.New("not found")
	ErrConflict             = errors.New("conflict")
	ErrInvalid              = errors.New("invalid")
	ErrLeaseConflict        = errors.New("lease conflict")
	ErrInstructionsConflict = errors.New("instructions_conflict")
)

// Store is the PostgreSQL-backed repository.
type Store struct {
	pool    *pgxpool.Pool
	queries *generated.Queries
}

// New wraps a pgx pool.
func New(pool *pgxpool.Pool) *Store {
	return &Store{pool: pool, queries: generated.New(pool)}
}

// Pool exposes the pool for transactions shared with River job insertion.
func (s *Store) Pool() *pgxpool.Pool { return s.pool }

// InTx runs fn in a transaction, committing on nil error.
func (s *Store) InTx(ctx context.Context, fn func(pgx.Tx) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func encodeCursor(t time.Time, id uuid.UUID) string {
	return base64.RawURLEncoding.EncodeToString([]byte(t.UTC().Format(time.RFC3339Nano) + "|" + id.String()))
}

func decodeCursor(cursor string) (time.Time, uuid.UUID, error) {
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return time.Time{}, uuid.Nil, fmt.Errorf("%w: bad cursor", ErrInvalid)
	}
	parts := strings.SplitN(string(raw), "|", 2)
	if len(parts) != 2 {
		return time.Time{}, uuid.Nil, fmt.Errorf("%w: bad cursor", ErrInvalid)
	}
	t, err := time.Parse(time.RFC3339Nano, parts[0])
	if err != nil {
		return time.Time{}, uuid.Nil, fmt.Errorf("%w: bad cursor", ErrInvalid)
	}
	id, err := uuid.Parse(parts[1])
	if err != nil {
		return time.Time{}, uuid.Nil, fmt.Errorf("%w: bad cursor", ErrInvalid)
	}
	return t, id, nil
}

func encodeNextCursor[T any](rows []T, limit int, at func(T) (time.Time, uuid.UUID)) ([]T, *string) {
	if len(rows) > limit {
		rows = rows[:limit]
		t, id := at(rows[len(rows)-1])
		c := encodeCursor(t, id)
		return rows, &c
	}
	return rows, nil
}
