package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/czllo/event-center/server/internal/store/generated"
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
	row, err := s.queries.GetIdempotency(ctx, generated.GetIdempotencyParams{PrincipalID: principalID, Key: key})
	if errors.Is(err, pgx.ErrNoRows) {
		return IdempotencyRecord{}, ErrNotFound
	}
	if err != nil {
		return IdempotencyRecord{}, err
	}
	return IdempotencyRecord{
		PrincipalID:  row.PrincipalID,
		Key:          row.Key,
		Method:       row.Method,
		Path:         row.Path,
		RequestHash:  row.RequestHash,
		Status:       int(row.Status),
		ContentType:  row.ContentType,
		ResponseBody: row.ResponseBody,
		CreatedAt:    row.CreatedAt,
	}, nil
}

// PutIdempotency stores a response record once per key.
func (s *Store) PutIdempotency(ctx context.Context, r IdempotencyRecord) error {
	return s.queries.PutIdempotency(ctx, generated.PutIdempotencyParams{
		PrincipalID:  r.PrincipalID,
		Key:          r.Key,
		Method:       r.Method,
		Path:         r.Path,
		RequestHash:  r.RequestHash,
		Status:       int32(r.Status),
		ContentType:  r.ContentType,
		ResponseBody: r.ResponseBody,
	})
}

// AuditEntry is one redacted management audit row (never contains headers, bodies or secrets).
type AuditEntry struct {
	ActorKeyID  uuid.UUID
	ActorUserID *uuid.UUID
	ActorName   string
	Action      string
	Resource    string
	ResourceID  string
	RequestID   string
	Status      int
	Metadata    []byte
}

// InsertAudit writes an audit row.
func (s *Store) InsertAudit(ctx context.Context, e AuditEntry) error {
	if len(e.Metadata) == 0 {
		e.Metadata = []byte(`{}`)
	}
	var actorKeyID *uuid.UUID
	if e.ActorKeyID != uuid.Nil {
		k := e.ActorKeyID
		actorKeyID = &k
	}
	return s.queries.InsertAudit(ctx, generated.InsertAuditParams{
		ActorKeyID:   actorKeyID,
		ActorUserID:  e.ActorUserID,
		ActorName:    e.ActorName,
		Action:       e.Action,
		ResourceType: e.Resource,
		ResourceID:   e.ResourceID,
		RequestID:    e.RequestID,
		Status:       int32(e.Status),
		Metadata:     e.Metadata,
	})
}
