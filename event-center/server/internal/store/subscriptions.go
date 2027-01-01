package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/czllo/event-center/server/internal/store/generated"
)

// MaxInstructionsRunes is the maximum persisted instructions length in Unicode code points.
const MaxInstructionsRunes = 16000

// SubscriptionRow is a stored subscription.
type SubscriptionRow struct {
	ID                    uuid.UUID
	ConsumerID            uuid.UUID
	SourceID              uuid.UUID
	Enabled               bool
	Filter                json.RawMessage
	ScopeMode             string
	Instructions          string
	InstructionsRevision  int64
	InstructionsUpdatedAt time.Time
	InstructionsUpdatedBy string
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

func subscriptionFromGenerated(r generated.Subscription) SubscriptionRow {
	return SubscriptionRow{
		ID:                    r.ID,
		ConsumerID:            r.ConsumerID,
		SourceID:              r.SourceID,
		Enabled:               r.Enabled,
		Filter:                json.RawMessage(r.Filter),
		ScopeMode:             r.ScopeMode,
		Instructions:          r.Instructions,
		InstructionsRevision:  r.InstructionsRevision,
		InstructionsUpdatedAt: r.InstructionsUpdatedAt,
		InstructionsUpdatedBy: r.InstructionsUpdatedBy,
		CreatedAt:             r.CreatedAt,
		UpdatedAt:             r.UpdatedAt,
	}
}

func subscriptionNotFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: subscription", ErrNotFound)
	}
	return err
}

// ValidateInstructions validates persisted subscription instructions: valid UTF-8 plain text without NUL and at most
// 16000 Unicode code points. Invalid input wraps ErrInvalid and never includes the submitted text.
func ValidateInstructions(text string) error {
	if !utf8.ValidString(text) {
		return fmt.Errorf("%w: instructions must be valid UTF-8", ErrInvalid)
	}
	if strings.ContainsRune(text, '\x00') {
		return fmt.Errorf("%w: instructions must not contain NUL", ErrInvalid)
	}
	if utf8.RuneCountInString(text) > MaxInstructionsRunes {
		return fmt.Errorf("%w: instructions exceed %d code points", ErrInvalid, MaxInstructionsRunes)
	}
	return nil
}

func validCreateInstructionSource(by string) bool {
	return by == "management" || by == "mcp"
}

func validUpdateInstructionSource(by string) bool {
	return by == "management" || by == "mcp" || by == "receiver"
}

// ApplyInstructions applies an optimistic-concurrency instructions update to row while its database row is locked.
// It validates input first, then compares expected with the row revision before checking equality: a stale revision
// always returns ErrInstructionsConflict even when text equals the stored text. Equal text at the current revision is
// a no-op. A real change increments the revision and records by; UpdateSubscription persists the row and its history.
func ApplyInstructions(row *SubscriptionRow, text string, expected int64, by string) (bool, error) {
	if row == nil {
		return false, fmt.Errorf("%w: subscription row is missing", ErrInvalid)
	}
	if err := ValidateInstructions(text); err != nil {
		return false, err
	}
	if expected < 0 {
		return false, fmt.Errorf("%w: expected_revision must be non-negative", ErrInvalid)
	}
	if !validUpdateInstructionSource(by) {
		return false, fmt.Errorf("%w: invalid instructions source", ErrInvalid)
	}
	if row.InstructionsRevision != expected {
		return false, fmt.Errorf("%w: expected revision %d, current revision %d", ErrInstructionsConflict, expected, row.InstructionsRevision)
	}
	if row.Instructions == text {
		return false, nil
	}
	row.Instructions = text
	row.InstructionsRevision++
	row.InstructionsUpdatedAt = time.Now().UTC()
	row.InstructionsUpdatedBy = by
	return true, nil
}

// CreateSubscriptionWithInstructions inserts a subscription and, for non-empty instructions, its revision 1 history
// row in one transaction. New rows use source management or mcp; legacy is reserved for migrated rows.
func (s *Store) CreateSubscriptionWithInstructions(ctx context.Context, consumerID, sourceID uuid.UUID, enabled bool, filter json.RawMessage, instructions, updatedBy string) (SubscriptionRow, error) {
	if err := ValidateInstructions(instructions); err != nil {
		return SubscriptionRow{}, err
	}
	if !validCreateInstructionSource(updatedBy) {
		return SubscriptionRow{}, fmt.Errorf("%w: invalid instructions source", ErrInvalid)
	}
	row := SubscriptionRow{
		ID: uuid.New(), ConsumerID: consumerID, SourceID: sourceID, Enabled: enabled,
		Filter: filter, ScopeMode: "current", Instructions: instructions, InstructionsUpdatedBy: updatedBy,
	}
	if len(row.Filter) == 0 {
		row.Filter = json.RawMessage(`{}`)
	}
	if instructions != "" {
		row.InstructionsRevision = 1
	}
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		created, err := q.CreateSubscription(ctx, generated.CreateSubscriptionParams{
			ID:                    row.ID,
			ConsumerID:            row.ConsumerID,
			SourceID:              row.SourceID,
			Enabled:               row.Enabled,
			Filter:                []byte(row.Filter),
			ScopeMode:             row.ScopeMode,
			Instructions:          row.Instructions,
			InstructionsRevision:  row.InstructionsRevision,
			InstructionsUpdatedBy: row.InstructionsUpdatedBy,
		})
		if pgconnErr(err) == "23503" {
			return fmt.Errorf("%w: consumer or source", ErrNotFound)
		}
		if err != nil {
			return err
		}
		row.ScopeMode = created.ScopeMode
		row.CreatedAt = created.CreatedAt
		row.UpdatedAt = created.UpdatedAt
		row.InstructionsUpdatedAt = created.InstructionsUpdatedAt
		if row.InstructionsRevision > 0 {
			if err := q.InsertSubscriptionInstructionRevision(ctx, generated.InsertSubscriptionInstructionRevisionParams{
				SubscriptionID: row.ID,
				Revision:       row.InstructionsRevision,
				Instructions:   row.Instructions,
				UpdatedAt:      row.InstructionsUpdatedAt,
				UpdatedBy:      row.InstructionsUpdatedBy,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return SubscriptionRow{}, err
	}
	return row, nil
}

// CreateSubscription inserts a subscription without instructions for legacy callers.
func (s *Store) CreateSubscription(ctx context.Context, consumerID, sourceID uuid.UUID, enabled bool, filter json.RawMessage) (SubscriptionRow, error) {
	return s.CreateSubscriptionWithInstructions(ctx, consumerID, sourceID, enabled, filter, "", "management")
}

// GetSubscription reads a subscription.
func (s *Store) GetSubscription(ctx context.Context, id uuid.UUID) (SubscriptionRow, error) {
	r, err := s.queries.GetSubscription(ctx, id)
	if err != nil {
		return SubscriptionRow{}, subscriptionNotFound(err)
	}
	return subscriptionFromGenerated(r), nil
}

// ListSubscriptions lists subscriptions newest first with optional filters.
func (s *Store) ListSubscriptions(ctx context.Context, limit int, cursor string, consumerID, sourceID *uuid.UUID) ([]SubscriptionRow, *string, error) {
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
	rows, err := s.queries.ListSubscriptions(ctx, generated.ListSubscriptionsParams{
		ConsumerID: consumerID,
		SourceID:   sourceID,
		CursorAt:   cursorAt,
		CursorID:   cursorID,
		Limit:      int64(limit + 1),
	})
	if err != nil {
		return nil, nil, err
	}
	var out []SubscriptionRow
	for _, row := range rows {
		out = append(out, subscriptionFromGenerated(row))
	}
	items, next := encodeNextCursor(out, limit, func(r SubscriptionRow) (time.Time, uuid.UUID) { return r.CreatedAt, r.ID })
	return items, next, nil
}

// PatchSubscription changes enabled/filter when provided and preserves scope_mode.
func (s *Store) PatchSubscription(ctx context.Context, id uuid.UUID, enabled *bool, filter json.RawMessage) (SubscriptionRow, error) {
	return s.PatchSubscriptionWithScope(ctx, id, enabled, filter, "")
}

// UpdateSubscription reads one subscription under a row lock, lets mutate derive the next state from the latest
// committed row and writes enabled/filter/scope_mode/instructions when mutate reports a change. Concurrent updates
// serialize on the row lock, so read-merge-write callers never overwrite each other with a stale snapshot.
// Instructions changes must go through ApplyInstructions; this method persists them and their version history in
// the same transaction.
func (s *Store) UpdateSubscription(ctx context.Context, id uuid.UUID, mutate func(SubscriptionRow) (SubscriptionRow, bool, error)) (SubscriptionRow, bool, error) {
	if mutate == nil {
		return SubscriptionRow{}, false, fmt.Errorf("%w: subscription update is incomplete", ErrInvalid)
	}
	var out SubscriptionRow
	var changed bool
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		locked, err := q.GetSubscriptionForUpdate(ctx, id)
		if err != nil {
			return subscriptionNotFound(err)
		}
		cur := subscriptionFromGenerated(locked)
		next, didChange, err := mutate(cur)
		if err != nil {
			return err
		}
		if !didChange {
			out = cur
			changed = false
			return nil
		}
		persisted, err := s.persistSubscriptionUpdate(ctx, q, cur, next)
		if err != nil {
			return err
		}
		out = persisted
		changed = true
		return nil
	})
	if err != nil {
		return SubscriptionRow{}, false, err
	}
	return out, changed, nil
}

// persistSubscriptionUpdate writes the row update and, when the instructions revision changed, appends one revision
// history row inside the caller's transaction. Non-instruction updates preserve the instruction metadata exactly.
func (s *Store) persistSubscriptionUpdate(ctx context.Context, q *generated.Queries, cur, next SubscriptionRow) (SubscriptionRow, error) {
	next.ID = cur.ID
	next.ConsumerID = cur.ConsumerID
	next.SourceID = cur.SourceID
	if len(next.Filter) == 0 {
		next.Filter = json.RawMessage(`{}`)
	}
	if next.ScopeMode == "" {
		next.ScopeMode = cur.ScopeMode
	}
	instructionsChanged := next.InstructionsRevision != cur.InstructionsRevision ||
		next.Instructions != cur.Instructions ||
		next.InstructionsUpdatedBy != cur.InstructionsUpdatedBy
	if instructionsChanged {
		if next.InstructionsRevision != cur.InstructionsRevision+1 {
			return SubscriptionRow{}, fmt.Errorf("%w: instructions updates must use ApplyInstructions", ErrInvalid)
		}
		if err := ValidateInstructions(next.Instructions); err != nil {
			return SubscriptionRow{}, err
		}
		if !validUpdateInstructionSource(next.InstructionsUpdatedBy) {
			return SubscriptionRow{}, fmt.Errorf("%w: invalid instructions source", ErrInvalid)
		}
	} else {
		next.Instructions = cur.Instructions
		next.InstructionsRevision = cur.InstructionsRevision
		next.InstructionsUpdatedAt = cur.InstructionsUpdatedAt
		next.InstructionsUpdatedBy = cur.InstructionsUpdatedBy
	}
	updated, err := q.PatchSubscription(ctx, generated.PatchSubscriptionParams{
		ID:                    next.ID,
		Enabled:               next.Enabled,
		Filter:                []byte(next.Filter),
		ScopeMode:             next.ScopeMode,
		Instructions:          next.Instructions,
		InstructionsRevision:  next.InstructionsRevision,
		InstructionsUpdatedBy: next.InstructionsUpdatedBy,
	})
	if err != nil {
		return SubscriptionRow{}, err
	}
	next.ScopeMode = updated.ScopeMode
	next.UpdatedAt = updated.UpdatedAt
	next.InstructionsUpdatedAt = updated.InstructionsUpdatedAt
	if instructionsChanged {
		if err := q.InsertSubscriptionInstructionRevision(ctx, generated.InsertSubscriptionInstructionRevisionParams{
			SubscriptionID: next.ID,
			Revision:       next.InstructionsRevision,
			Instructions:   next.Instructions,
			UpdatedAt:      next.InstructionsUpdatedAt,
			UpdatedBy:      next.InstructionsUpdatedBy,
		}); err != nil {
			return SubscriptionRow{}, err
		}
	}
	return next, nil
}

// PatchSubscriptionWithScope changes enabled/filter when provided and sets scopeMode unless it is empty.
func (s *Store) PatchSubscriptionWithScope(ctx context.Context, id uuid.UUID, enabled *bool, filter json.RawMessage, scopeMode string) (SubscriptionRow, error) {
	row, _, err := s.UpdateSubscription(ctx, id, func(cur SubscriptionRow) (SubscriptionRow, bool, error) {
		next := cur
		if enabled != nil {
			next.Enabled = *enabled
		}
		if filter != nil {
			next.Filter = filter
		}
		if scopeMode != "" {
			next.ScopeMode = scopeMode
		}
		return next, true, nil
	})
	return row, err
}

// DeleteSubscription removes a subscription (deliveries and instruction history cascade).
func (s *Store) DeleteSubscription(ctx context.Context, id uuid.UUID) error {
	rows, err := s.queries.DeleteSubscription(ctx, id)
	if err != nil {
		return err
	}
	if rows == 0 {
		return fmt.Errorf("%w: subscription", ErrNotFound)
	}
	return nil
}
