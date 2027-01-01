package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// ErrUnauthorized marks a missing, revoked or disabled receiver credential or binding.
var ErrUnauthorized = errors.New("unauthorized")

// ErrConnectionInvalid marks a pairing code that is unknown, expired, already used or revoked.
var ErrConnectionInvalid = errors.New("connection code is invalid or unavailable")

// ErrConsumerDisabled marks a pairing attempt for a disabled consumer.
var ErrConsumerDisabled = errors.New("consumer is disabled")

// ConnectionRow is one consumer connection. Only metadata is exposed; hashes never leave the store.
type ConnectionRow struct {
	ID         uuid.UUID
	ConsumerID uuid.UUID
	Status     string
	CreatedAt  time.Time
	ExpiresAt  time.Time
	PairedAt   *time.Time
	RevokedAt  *time.Time
}

// ReceiverIdentity is the active consumer binding behind a receiver bearer token.
type ReceiverIdentity struct {
	ConnectionID uuid.UUID
	ConsumerID   uuid.UUID
	ConsumerName string
}

// ConnectionStatus derives the externally visible lifecycle state. Pending connections past the exchange deadline
// report expired even before any cleanup runs.
func ConnectionStatus(status string, expiresAt, now time.Time) string {
	if status == "pending" && !expiresAt.After(now) {
		return "expired"
	}
	return status
}

// CreateConnection issues a pending connection for consumerID. The caller stores only hashes. A missing consumer
// maps to ErrNotFound through the foreign key.
func (s *Store) CreateConnection(ctx context.Context, consumerID uuid.UUID, codeHash string, expiresAt time.Time) (ConnectionRow, error) {
	row := ConnectionRow{ID: uuid.New(), ConsumerID: consumerID, Status: "pending", ExpiresAt: expiresAt}
	err := s.pool.QueryRow(ctx, `
		INSERT INTO consumer_connections (id, consumer_id, code_hash, expires_at)
		VALUES ($1, $2, $3, $4)
		RETURNING created_at`, row.ID, row.ConsumerID, codeHash, row.ExpiresAt).Scan(&row.CreatedAt)
	if pgconnErr(err) == "23503" {
		return ConnectionRow{}, fmt.Errorf("%w: consumer", ErrNotFound)
	}
	if err != nil {
		return ConnectionRow{}, err
	}
	return row, nil
}

// ListConnections returns connection metadata for consumerID newest first. A missing consumer maps to ErrNotFound.
func (s *Store) ListConnections(ctx context.Context, consumerID uuid.UUID) ([]ConnectionRow, error) {
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM consumers WHERE id=$1)`, consumerID).Scan(&exists); err != nil {
		return nil, err
	}
	if !exists {
		return nil, fmt.Errorf("%w: consumer", ErrNotFound)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, consumer_id, status, created_at, expires_at, paired_at, revoked_at
		FROM consumer_connections
		WHERE consumer_id = $1
		ORDER BY created_at DESC, id DESC`, consumerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ConnectionRow
	for rows.Next() {
		var r ConnectionRow
		if err := rows.Scan(&r.ID, &r.ConsumerID, &r.Status, &r.CreatedAt, &r.ExpiresAt, &r.PairedAt, &r.RevokedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// RevokeConnection revokes a connection addressed by both consumer id and connection id. Revocation clears the
// stored token digest and is idempotent for an already revoked connection of the same consumer.
func (s *Store) RevokeConnection(ctx context.Context, consumerID, connectionID uuid.UUID) error {
	tag, err := s.pool.Exec(ctx, `
		UPDATE consumer_connections
		SET status = 'revoked', revoked_at = now(), updated_at = now(), token_hash = NULL
		WHERE id = $1 AND consumer_id = $2 AND status <> 'revoked'`, connectionID, consumerID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() > 0 {
		return nil
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM consumer_connections WHERE id=$1 AND consumer_id=$2)`, connectionID, consumerID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("%w: connection", ErrNotFound)
	}
	return nil
}

// RedeemConnection exchanges a pending, unexpired code for a receiver token hash exactly once. The connection row is
// locked so concurrent redeem and revoke attempts serialize: only one redeem can succeed and a revoke that commits
// later clears the token so access is never restored.
func (s *Store) RedeemConnection(ctx context.Context, codeHash, tokenHash string) (ConnectionRow, error) {
	var out ConnectionRow
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		var status, consumerStatus string
		err := tx.QueryRow(ctx, `
			SELECT c.id, c.consumer_id, c.status, c.created_at, c.expires_at, u.status
			FROM consumer_connections c
			JOIN consumers u ON u.id = c.consumer_id
			WHERE c.code_hash = $1
			FOR UPDATE OF c`, codeHash).Scan(&out.ID, &out.ConsumerID, &status, &out.CreatedAt, &out.ExpiresAt, &consumerStatus)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrConnectionInvalid
		}
		if err != nil {
			return err
		}
		if status != "pending" || !out.ExpiresAt.After(time.Now().UTC()) {
			return ErrConnectionInvalid
		}
		if consumerStatus != "active" {
			return ErrConsumerDisabled
		}
		err = tx.QueryRow(ctx, `
			UPDATE consumer_connections
			SET status = 'active', token_hash = $2, paired_at = now(), updated_at = now()
			WHERE id = $1
			RETURNING paired_at`, out.ID, tokenHash).Scan(&out.PairedAt)
		if err != nil {
			return err
		}
		out.Status = "active"
		return nil
	})
	if err != nil {
		return ConnectionRow{}, err
	}
	return out, nil
}

// AuthenticateReceiverToken resolves a receiver token digest to its active connection and active consumer.
func (s *Store) AuthenticateReceiverToken(ctx context.Context, tokenHash string) (ReceiverIdentity, error) {
	var id ReceiverIdentity
	err := s.pool.QueryRow(ctx, `
		SELECT c.id, c.consumer_id, u.name
		FROM consumer_connections c
		JOIN consumers u ON u.id = c.consumer_id
		WHERE c.token_hash = $1 AND c.status = 'active' AND c.revoked_at IS NULL AND u.status = 'active'`, tokenHash).
		Scan(&id.ConnectionID, &id.ConsumerID, &id.ConsumerName)
	if errors.Is(err, pgx.ErrNoRows) {
		return ReceiverIdentity{}, ErrUnauthorized
	}
	if err != nil {
		return ReceiverIdentity{}, err
	}
	return id, nil
}

// ActiveReceiverConnection re-checks an already authenticated connection. Long polls and SSE streams call it before
// each round, hint and heartbeat so revocation or consumer disabling ends access promptly.
func (s *Store) ActiveReceiverConnection(ctx context.Context, connectionID uuid.UUID) (ReceiverIdentity, error) {
	var id ReceiverIdentity
	err := s.pool.QueryRow(ctx, `
		SELECT c.id, c.consumer_id, u.name
		FROM consumer_connections c
		JOIN consumers u ON u.id = c.consumer_id
		WHERE c.id = $1 AND c.status = 'active' AND c.revoked_at IS NULL AND u.status = 'active'`, connectionID).
		Scan(&id.ConnectionID, &id.ConsumerID, &id.ConsumerName)
	if errors.Is(err, pgx.ErrNoRows) {
		return ReceiverIdentity{}, ErrUnauthorized
	}
	if err != nil {
		return ReceiverIdentity{}, err
	}
	return id, nil
}
