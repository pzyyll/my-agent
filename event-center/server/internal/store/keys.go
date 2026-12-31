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

// APIKey is a stored API key (only its hash is kept).
type APIKey struct {
	ID        uuid.UUID
	Name      string
	Prefix    string
	KeyHash   string
	Scopes    []string
	RevokedAt *time.Time
	CreatedAt time.Time
}

// CreateAPIKey inserts an API key.
func (s *Store) CreateAPIKey(ctx context.Context, name, prefix, hash string, scopes []string) (APIKey, error) {
	key := APIKey{ID: uuid.New(), Name: name, Prefix: prefix, KeyHash: hash, Scopes: scopes}
	createdAt, err := s.queries.CreateAPIKey(ctx, generated.CreateAPIKeyParams{
		ID:      key.ID,
		Name:    key.Name,
		Prefix:  key.Prefix,
		KeyHash: key.KeyHash,
		Scopes:  key.Scopes,
	})
	if err != nil {
		return APIKey{}, err
	}
	key.CreatedAt = createdAt
	return key, nil
}

// FindAPIKeyByHash returns the key row (including revoked) by its hash.
func (s *Store) FindAPIKeyByHash(ctx context.Context, hash string) (APIKey, error) {
	row, err := s.queries.FindAPIKeyByHash(ctx, hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return APIKey{}, fmt.Errorf("%w: api key", ErrNotFound)
	}
	if err != nil {
		return APIKey{}, err
	}
	return APIKey{
		ID:        row.ID,
		Name:      row.Name,
		Prefix:    row.Prefix,
		KeyHash:   row.KeyHash,
		Scopes:    row.Scopes,
		RevokedAt: row.RevokedAt,
		CreatedAt: row.CreatedAt,
	}, nil
}

// TouchAPIKey records last use.
func (s *Store) TouchAPIKey(ctx context.Context, id uuid.UUID) error {
	return s.queries.TouchAPIKey(ctx, id)
}

// RevokeAPIKey marks a key revoked; the row must exist.
func (s *Store) RevokeAPIKey(ctx context.Context, id uuid.UUID) error {
	rows, err := s.queries.RevokeAPIKey(ctx, id)
	if err != nil {
		return err
	}
	if rows == 0 {
		// Already revoked still counts as revoked; check existence.
		exists, err := s.queries.APIKeyExists(ctx, id)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: api key", ErrNotFound)
		}
	}
	return nil
}

// DeleteRevokedAPIKey removes a revoked key. An active key returns ErrConflict.
func (s *Store) DeleteRevokedAPIKey(ctx context.Context, id uuid.UUID) error {
	rows, err := s.queries.DeleteRevokedAPIKey(ctx, id)
	if err != nil {
		return err
	}
	if rows > 0 {
		return nil
	}
	exists, err := s.queries.APIKeyExists(ctx, id)
	if err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("%w: api key", ErrNotFound)
	}
	return fmt.Errorf("%w: revoke the api key before deleting it", ErrConflict)
}
