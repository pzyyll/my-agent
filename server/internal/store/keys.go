package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// APIKey is a stored API key (only its hash is kept).
type APIKey struct {
	ID         uuid.UUID
	Name       string
	Prefix     string
	KeyHash    string
	Scopes     []string
	ConsumerID *uuid.UUID
	RevokedAt  *time.Time
	CreatedAt  time.Time
}

// CreateAPIKey inserts an API key.
func (s *Store) CreateAPIKey(ctx context.Context, name, prefix, hash string, scopes []string, consumerID *uuid.UUID) (APIKey, error) {
	key := APIKey{ID: uuid.New(), Name: name, Prefix: prefix, KeyHash: hash, Scopes: scopes, ConsumerID: consumerID}
	err := s.pool.QueryRow(ctx, `INSERT INTO api_keys(id, name, prefix, key_hash, scopes, consumer_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING created_at`,
		key.ID, key.Name, key.Prefix, key.KeyHash, key.Scopes, key.ConsumerID).Scan(&key.CreatedAt)
	if err != nil {
		return APIKey{}, err
	}
	return key, nil
}

// FindAPIKeyByHash returns the key row (including revoked) by its hash.
func (s *Store) FindAPIKeyByHash(ctx context.Context, hash string) (APIKey, error) {
	var k APIKey
	err := s.pool.QueryRow(ctx, `SELECT id, name, prefix, key_hash, scopes, consumer_id, revoked_at, created_at FROM api_keys WHERE key_hash=$1`, hash).
		Scan(&k.ID, &k.Name, &k.Prefix, &k.KeyHash, &k.Scopes, &k.ConsumerID, &k.RevokedAt, &k.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return APIKey{}, fmt.Errorf("%w: api key", ErrNotFound)
	}
	return k, err
}

// TouchAPIKey records last use.
func (s *Store) TouchAPIKey(ctx context.Context, id uuid.UUID) error {
	_, err := s.pool.Exec(ctx, `UPDATE api_keys SET last_used_at=now() WHERE id=$1`, id)
	return err
}

// RevokeAPIKey marks a key revoked; the row must exist.
func (s *Store) RevokeAPIKey(ctx context.Context, id uuid.UUID) error {
	tag, err := s.pool.Exec(ctx, `UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		// Already revoked still counts as revoked; check existence.
		var exists bool
		if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM api_keys WHERE id=$1)`, id).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: api key", ErrNotFound)
		}
	}
	return nil
}
