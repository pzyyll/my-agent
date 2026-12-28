package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// IdempotencyRecord is a stored management response keyed by Idempotency-Key.
type IdempotencyRecord struct {
	PrincipalID  uuid.UUID
	Key          string
	Method       string
	Path         string
	RequestHash  string
	Status       int
	ContentType  string
	ResponseBody []byte
	CreatedAt    time.Time
}

// GetIdempotency reads a stored record; ErrNotFound when absent.
func (s *Store) GetIdempotency(ctx context.Context, principalID uuid.UUID, key string) (IdempotencyRecord, error) {
	var r IdempotencyRecord
	err := s.pool.QueryRow(ctx, `SELECT principal_id,key,method,path,request_hash,status,content_type,response_body,created_at FROM idempotency_keys WHERE principal_id=$1 AND key=$2`, principalID, key).
		Scan(&r.PrincipalID, &r.Key, &r.Method, &r.Path, &r.RequestHash, &r.Status, &r.ContentType, &r.ResponseBody, &r.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return IdempotencyRecord{}, ErrNotFound
	}
	return r, err
}

// PutIdempotency stores a response record once per key.
func (s *Store) PutIdempotency(ctx context.Context, r IdempotencyRecord) error {
	_, err := s.pool.Exec(ctx, `INSERT INTO idempotency_keys(principal_id,key,method,path,request_hash,status,content_type,response_body) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (principal_id,key) DO NOTHING`,
		r.PrincipalID, r.Key, r.Method, r.Path, r.RequestHash, r.Status, r.ContentType, r.ResponseBody)
	return err
}

// AuditEntry is one redacted management audit row (never contains headers, bodies or secrets).
type AuditEntry struct {
	ActorKeyID uuid.UUID
	ActorName  string
	Action     string
	Resource   string
	ResourceID string
	RequestID  string
	Status     int
	Metadata   []byte
}

// InsertAudit writes an audit row.
func (s *Store) InsertAudit(ctx context.Context, e AuditEntry) error {
	if len(e.Metadata) == 0 {
		e.Metadata = []byte(`{}`)
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO audit_logs(actor_key_id,actor_name,action,resource_type,resource_id,request_id,status,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
		e.ActorKeyID, e.ActorName, e.Action, e.Resource, e.ResourceID, e.RequestID, e.Status, e.Metadata)
	return err
}
