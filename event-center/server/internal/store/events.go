package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/czllo/event-center/server/internal/store/generated"
)

// EventRow is a stored normalized event.
type EventRow struct {
	ID             uuid.UUID
	SourceID       uuid.UUID
	ExternalID     string
	Type           string
	Subject        string
	Payload        map[string]any
	SourceURI      string
	OccurredAt     time.Time
	ReceivedAt     time.Time
	DuplicateCount *int32
}

// GitHubRawRetention is how long a stored GitHub raw body stays readable after the event was received.
const GitHubRawRetention = 30 * 24 * time.Hour

func eventFromGenerated(e generated.Event) EventRow {
	out := EventRow{
		ID:         e.ID,
		SourceID:   e.SourceID,
		ExternalID: e.ExternalID,
		Type:       e.Type,
		Subject:    e.Subject,
		SourceURI:  e.SourceUri,
		OccurredAt: e.OccurredAt,
		ReceivedAt: e.ReceivedAt,
	}
	if e.DuplicateCount.Valid {
		v := e.DuplicateCount.Int32
		out.DuplicateCount = &v
	}
	if len(e.Payload) > 0 {
		_ = json.Unmarshal(e.Payload, &out.Payload)
	}
	if out.Payload == nil {
		out.Payload = map[string]any{}
	}
	return out
}

func eventNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: event", ErrNotFound)
	}
	return err
}

// InsertEventTx inserts an event once per (source_id, external_id). On a duplicate it returns the existing row with
// created=false. It runs in tx so the caller can enqueue the dispatch job in the same commit.
func (s *Store) InsertEventTx(ctx context.Context, tx pgx.Tx, e EventRow) (EventRow, bool, error) {
	if e.ID == uuid.Nil {
		e.ID = uuid.New()
	}
	if e.ReceivedAt.IsZero() {
		e.ReceivedAt = time.Now().UTC()
	}
	if e.Payload == nil {
		e.Payload = map[string]any{}
	}
	payload, _ := json.Marshal(e.Payload)
	q := s.queries.WithTx(tx)
	inserted, err := q.InsertEvent(ctx, generated.InsertEventParams{
		ID:             e.ID,
		SourceID:       e.SourceID,
		ExternalID:     e.ExternalID,
		Type:           e.Type,
		Subject:        e.Subject,
		Payload:        payload,
		SourceUri:      e.SourceURI,
		OccurredAt:     e.OccurredAt,
		ReceivedAt:     e.ReceivedAt,
		DuplicateCount: nullableInt4(e.DuplicateCount),
	})
	if err == nil {
		return eventFromGenerated(inserted), true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return EventRow{}, false, err
	}
	existing, err := q.GetEventBySourceExternal(ctx, generated.GetEventBySourceExternalParams{
		SourceID:   e.SourceID,
		ExternalID: e.ExternalID,
	})
	if err != nil {
		return EventRow{}, false, eventNotFound(err)
	}
	return eventFromGenerated(existing), false, nil
}

// InsertGitHubEventTx inserts a normalized GitHub event and, only when the event row is new, its exact raw body in
// the same transaction. New GitHub events initialize duplicate_count to zero. Duplicate deliveries increment the
// persisted duplicate_count only when that event already has tracking (NULL historical rows stay unknown), return the
// existing event, and never insert raw bytes or refresh received_at/raw expiry.
func (s *Store) InsertGitHubEventTx(ctx context.Context, tx pgx.Tx, e EventRow, body []byte) (EventRow, bool, error) {
	if e.DuplicateCount == nil {
		zero := int32(0)
		e.DuplicateCount = &zero
	}
	stored, created, err := s.InsertEventTx(ctx, tx, e)
	if err != nil {
		return stored, created, err
	}
	q := s.queries.WithTx(tx)
	if !created {
		updated, incErr := q.IncrementGitHubEventDuplicateCount(ctx, stored.ID)
		if incErr != nil {
			if errors.Is(incErr, pgx.ErrNoRows) {
				return stored, false, nil
			}
			return EventRow{}, false, incErr
		}
		if updated.Valid {
			v := updated.Int32
			stored.DuplicateCount = &v
		}
		return stored, false, nil
	}
	raw := append([]byte(nil), body...)
	if err := q.InsertGitHubRawEvent(ctx, generated.InsertGitHubRawEventParams{
		EventID:   stored.ID,
		Body:      raw,
		ExpiresAt: stored.ReceivedAt.Add(GitHubRawRetention),
	}); err != nil {
		return EventRow{}, false, err
	}
	return stored, true, nil
}

func nullableInt4(v *int32) pgtype.Int4 {
	if v == nil {
		return pgtype.Int4{}
	}
	return pgtype.Int4{Int32: *v, Valid: true}
}

// GetGitHubRawEvent returns the original body only while it exists and has not expired according to database time.
func (s *Store) GetGitHubRawEvent(ctx context.Context, eventID uuid.UUID) ([]byte, error) {
	body, err := s.queries.GetUnexpiredGitHubRawEvent(ctx, eventID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: raw event", ErrNotFound)
		}
		return nil, err
	}
	return body, nil
}

// DeleteExpiredGitHubRawEvents removes expired raw bodies in bounded batches. It stops on the first error so the
// caller can retry the failed batch; previously committed batches stay removed.
func (s *Store) DeleteExpiredGitHubRawEvents(ctx context.Context, batchSize int64) (int64, error) {
	if batchSize <= 0 {
		batchSize = 500
	}
	var total int64
	for {
		n, err := s.queries.DeleteExpiredGitHubRawEvents(ctx, batchSize)
		if err != nil {
			return total, err
		}
		total += n
		if n < batchSize {
			return total, nil
		}
	}
}

// GetEvent reads an event.
func (s *Store) GetEvent(ctx context.Context, id uuid.UUID) (EventRow, error) {
	e, err := s.queries.GetEvent(ctx, id)
	if err != nil {
		return EventRow{}, eventNotFound(err)
	}
	return eventFromGenerated(e), nil
}

// ListEvents lists events newest first with optional filters and keyset cursor.
func (s *Store) ListEvents(ctx context.Context, limit int, cursor, sourceID, eventType string) ([]EventRow, *string, error) {
	var sourceIDPtr *uuid.UUID
	if sourceID != "" {
		id, err := uuid.Parse(sourceID)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: source_id", ErrInvalid)
		}
		sourceIDPtr = &id
	}
	var eventTypePtr *string
	if eventType != "" {
		eventTypePtr = &eventType
	}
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
	rows, err := s.queries.ListEvents(ctx, generated.ListEventsParams{
		SourceID: sourceIDPtr,
		Type:     eventTypePtr,
		CursorAt: cursorAt,
		CursorID: cursorID,
		Limit:    int64(limit + 1),
	})
	if err != nil {
		return nil, nil, err
	}
	var out []EventRow
	for _, row := range rows {
		out = append(out, eventFromGenerated(row))
	}
	items, next := encodeNextCursor(out, limit, func(e EventRow) (time.Time, uuid.UUID) { return e.ReceivedAt, e.ID })
	return items, next, nil
}

// DispatchEvent creates deliveries for eventID's matching active subscriptions in one transaction.
func (s *Store) DispatchEvent(ctx context.Context, eventID uuid.UUID, maxAttempts int) ([]uuid.UUID, error) {
	var created []uuid.UUID
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		ev, err := q.GetEvent(ctx, eventID)
		if err != nil {
			return eventNotFound(err)
		}
		created, err = s.DispatchEventTx(ctx, tx, eventFromGenerated(ev), maxAttempts)
		return err
	})
	return created, err
}
