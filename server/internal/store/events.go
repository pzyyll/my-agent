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

// EventRow is a stored normalized event.
type EventRow struct {
	ID         uuid.UUID
	SourceID   uuid.UUID
	ExternalID string
	Type       string
	Subject    string
	Payload    map[string]any
	SourceURI  string
	OccurredAt time.Time
	ReceivedAt time.Time
}

const eventColumns = `id,source_id,external_id,type,subject,payload,source_uri,occurred_at,received_at`

func scanEvent(row pgx.Row) (EventRow, error) {
	var e EventRow
	var payload []byte
	err := row.Scan(&e.ID, &e.SourceID, &e.ExternalID, &e.Type, &e.Subject, &payload, &e.SourceURI, &e.OccurredAt, &e.ReceivedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return EventRow{}, fmt.Errorf("%w: event", ErrNotFound)
	}
	if err != nil {
		return EventRow{}, err
	}
	if len(payload) > 0 {
		_ = json.Unmarshal(payload, &e.Payload)
	}
	if e.Payload == nil {
		e.Payload = map[string]any{}
	}
	return e, nil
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
	var out EventRow
	var raw []byte
	err := tx.QueryRow(ctx, `INSERT INTO events(id,source_id,external_id,type,subject,payload,source_uri,occurred_at,received_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (source_id, external_id) DO NOTHING RETURNING `+eventColumns,
		e.ID, e.SourceID, e.ExternalID, e.Type, e.Subject, payload, e.SourceURI, e.OccurredAt, e.ReceivedAt).
		Scan(&out.ID, &out.SourceID, &out.ExternalID, &out.Type, &out.Subject, &raw, &out.SourceURI, &out.OccurredAt, &out.ReceivedAt)
	if err == nil {
		_ = json.Unmarshal(raw, &out.Payload)
		if out.Payload == nil {
			out.Payload = map[string]any{}
		}
		return out, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return EventRow{}, false, err
	}
	out, err = scanEvent(tx.QueryRow(ctx, `SELECT `+eventColumns+` FROM events WHERE source_id=$1 AND external_id=$2`, e.SourceID, e.ExternalID))
	return out, false, err
}

// GetEvent reads an event.
func (s *Store) GetEvent(ctx context.Context, id uuid.UUID) (EventRow, error) {
	return scanEvent(s.pool.QueryRow(ctx, `SELECT `+eventColumns+` FROM events WHERE id=$1`, id))
}

// ListEvents lists events newest first with optional filters and keyset cursor.
func (s *Store) ListEvents(ctx context.Context, limit int, cursor, sourceID, eventType string) ([]EventRow, *string, error) {
	args := []any{}
	conds := []string{"1=1"}
	if sourceID != "" {
		id, err := uuid.Parse(sourceID)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: source_id", ErrInvalid)
		}
		args = append(args, id)
		conds = append(conds, fmt.Sprintf("source_id=$%d", len(args)))
	}
	if eventType != "" {
		args = append(args, eventType)
		conds = append(conds, fmt.Sprintf("type=$%d", len(args)))
	}
	if cursor != "" {
		t, id, err := decodeCursor(cursor)
		if err != nil {
			return nil, nil, err
		}
		args = append(args, t, id)
		conds = append(conds, fmt.Sprintf("(received_at, id) < ($%d, $%d)", len(args)-1, len(args)))
	}
	args = append(args, limit+1)
	rows, err := s.pool.Query(ctx, fmt.Sprintf(`SELECT %s FROM events WHERE %s ORDER BY received_at DESC, id DESC LIMIT $%d`, eventColumns, joinAnd(conds), len(args)), args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []EventRow
	for rows.Next() {
		var e EventRow
		var payload []byte
		if err := rows.Scan(&e.ID, &e.SourceID, &e.ExternalID, &e.Type, &e.Subject, &payload, &e.SourceURI, &e.OccurredAt, &e.ReceivedAt); err != nil {
			return nil, nil, err
		}
		_ = json.Unmarshal(payload, &e.Payload)
		if e.Payload == nil {
			e.Payload = map[string]any{}
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	items, next := encodeNextCursor(out, limit, func(e EventRow) (time.Time, uuid.UUID) { return e.ReceivedAt, e.ID })
	return items, next, nil
}

// DispatchEvent creates deliveries for eventID's matching active subscriptions in one transaction.
func (s *Store) DispatchEvent(ctx context.Context, eventID uuid.UUID, maxAttempts int) ([]uuid.UUID, error) {
	var created []uuid.UUID
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		ev, err := scanEvent(tx.QueryRow(ctx, `SELECT `+eventColumns+` FROM events WHERE id=$1`, eventID))
		if err != nil {
			return err
		}
		created, err = s.DispatchEventTx(ctx, tx, ev, maxAttempts)
		return err
	})
	return created, err
}
