package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/czllo/event-center/server/internal/filter"
	"github.com/czllo/event-center/server/internal/store/generated"
)

const (
	replaySuccessStatus   = 200
	replayResponseType    = "application/json"
	replayOutcomeCreated  = "created"
	replayOutcomeReset    = "reset"
	replayOutcomeReplayed = "replayed"
)

// ReplayEventParams describes one targeted event replay. Idempotency records are scoped by principal, key, target
// event and target subscription so concurrent callers cannot double-create or double-reset a delivery.
type ReplayEventParams struct {
	PrincipalID    uuid.UUID
	IdempotencyKey string
	Method         string
	Path           string
	RequestHash    string
	EventID        uuid.UUID
	SubscriptionID uuid.UUID
	MaxAttempts    int
}

// ReplayEventResult is either a freshly committed replay or the stored response for an identical idempotent request.
type ReplayEventResult struct {
	Delivery     DeliveryRow
	ResponseBody []byte
	ContentType  string
	Status       int
	Replayed     bool
	Outcome      string
}

// ReplayEvent creates a missing delivery or resets an acknowledged/dead-lettered delivery for one matching active
// GitHub webhook subscription. The delivery transition and Idempotency-Key record commit in one transaction; a
// conflicting same-key request is rejected and concurrent different-key requests observe the first committed state.
func (s *Store) ReplayEvent(ctx context.Context, p ReplayEventParams, render func(DeliveryRow) ([]byte, error)) (ReplayEventResult, error) {
	if p.PrincipalID == uuid.Nil || p.IdempotencyKey == "" || p.Method == "" || p.Path == "" || p.RequestHash == "" || render == nil {
		return ReplayEventResult{}, fmt.Errorf("%w: replay request is incomplete", ErrInvalid)
	}
	var result ReplayEventResult
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		reserved, err := q.ReserveIdempotency(ctx, generated.ReserveIdempotencyParams{
			PrincipalID: p.PrincipalID,
			Key:         p.IdempotencyKey,
			Method:      p.Method,
			Path:        p.Path,
			RequestHash: p.RequestHash,
		})
		if err != nil {
			return err
		}
		if reserved == 0 {
			rec, err := q.GetIdempotency(ctx, generated.GetIdempotencyParams{
				PrincipalID: p.PrincipalID,
				Key:         p.IdempotencyKey,
			})
			if err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return fmt.Errorf("%w: idempotency reservation is not visible", ErrConflict)
				}
				return err
			}
			if rec.Method != p.Method || rec.Path != p.Path || rec.RequestHash != p.RequestHash {
				return fmt.Errorf("%w: Idempotency-Key reused with a different request", ErrConflict)
			}
			if rec.Status < 200 || rec.Status >= 300 {
				return fmt.Errorf("%w: stored replay response is incomplete", ErrConflict)
			}
			contentType := rec.ContentType
			if contentType == "" {
				contentType = replayResponseType
			}
			result = ReplayEventResult{
				ResponseBody: append([]byte(nil), rec.ResponseBody...),
				ContentType:  contentType,
				Status:       int(rec.Status),
				Replayed:     true,
				Outcome:      replayOutcomeReplayed,
			}
			return nil
		}

		eventRow, err := q.LockEventForReplay(ctx, p.EventID)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: event", ErrNotFound)
			}
			return err
		}
		if eventRow.SourceKind != "webhook" || eventRow.SourceProvider != "github" {
			return fmt.Errorf("%w: only GitHub webhook events can be replayed", ErrConflict)
		}

		subRow, err := q.LockSubscriptionForReplay(ctx, p.SubscriptionID)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: subscription", ErrNotFound)
			}
			return err
		}
		if subRow.SourceID != eventRow.SourceID {
			return fmt.Errorf("%w: subscription", ErrNotFound)
		}
		if !subRow.Enabled {
			return fmt.Errorf("%w: subscription is disabled", ErrConflict)
		}

		payload := map[string]any{}
		if len(eventRow.Payload) > 0 {
			_ = json.Unmarshal(eventRow.Payload, &payload)
		}
		actor, _ := payload["actor"].(string)
		draft, _ := payload["draft"].(bool)
		if !filter.Parse(subRow.Filter).MatchesGitHubEvent(subRow.ScopeMode, eventRow.Type, actor, draft, payload) {
			return fmt.Errorf("%w: event does not match subscription filter", ErrConflict)
		}

		maxAttempts := p.MaxAttempts
		if maxAttempts < 1 {
			maxAttempts = 1
		}
		delivery, outcome, err := lockOrInsertReplayDelivery(ctx, q, subRow.ConsumerID, p.SubscriptionID, p.EventID, maxAttempts)
		if err != nil {
			return err
		}
		body, err := render(delivery)
		if err != nil {
			return err
		}
		updated, err := q.CompleteIdempotency(ctx, generated.CompleteIdempotencyParams{
			Status:       replaySuccessStatus,
			ContentType:  replayResponseType,
			ResponseBody: body,
			PrincipalID:  p.PrincipalID,
			Key:          p.IdempotencyKey,
		})
		if err != nil {
			return err
		}
		if updated != 1 {
			return fmt.Errorf("complete replay idempotency record: affected %d rows", updated)
		}
		result = ReplayEventResult{
			Delivery:     delivery,
			ResponseBody: append([]byte(nil), body...),
			ContentType:  replayResponseType,
			Status:       replaySuccessStatus,
			Outcome:      outcome,
		}
		return nil
	})
	if err != nil {
		return ReplayEventResult{}, err
	}
	return result, nil
}

func lockOrInsertReplayDelivery(ctx context.Context, q *generated.Queries, consumerID, subscriptionID, eventID uuid.UUID, maxAttempts int) (DeliveryRow, string, error) {
	locked, err := q.LockDeliveryBySubscriptionEvent(ctx, generated.LockDeliveryBySubscriptionEventParams{
		SubscriptionID: subscriptionID,
		EventID:        eventID,
	})
	if err == nil {
		return replayExistingDelivery(ctx, q, deliveryFromGenerated(locked))
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return DeliveryRow{}, "", err
	}

	insertedID, err := q.InsertDeliveryIfAbsent(ctx, generated.InsertDeliveryIfAbsentParams{
		ID:             uuid.New(),
		SubscriptionID: subscriptionID,
		ConsumerID:     consumerID,
		EventID:        eventID,
		MaxAttempts:    int32(maxAttempts),
	})
	if err == nil {
		row, err := q.GetDelivery(ctx, insertedID)
		if err != nil {
			return DeliveryRow{}, "", deliveryNotFound(err)
		}
		return deliveryFromGenerated(row), replayOutcomeCreated, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return DeliveryRow{}, "", err
	}

	// A concurrent dispatch or replay inserted the unique subscription/event pair first.
	locked, err = q.LockDeliveryBySubscriptionEvent(ctx, generated.LockDeliveryBySubscriptionEventParams{
		SubscriptionID: subscriptionID,
		EventID:        eventID,
	})
	if err != nil {
		return DeliveryRow{}, "", deliveryNotFound(err)
	}
	return replayExistingDelivery(ctx, q, deliveryFromGenerated(locked))
}

func replayExistingDelivery(ctx context.Context, q *generated.Queries, d DeliveryRow) (DeliveryRow, string, error) {
	switch d.Status {
	case "acknowledged", "dead_letter":
		reset, err := q.ReplayDelivery(ctx, d.ID)
		if err != nil {
			return DeliveryRow{}, "", deliveryNotFound(err)
		}
		return deliveryFromGenerated(reset), replayOutcomeReset, nil
	case "pending", "leased", "retry":
		return DeliveryRow{}, "", fmt.Errorf("%w: delivery is already %s", ErrConflict, d.Status)
	default:
		return DeliveryRow{}, "", fmt.Errorf("%w: delivery has unsupported status %q", ErrConflict, d.Status)
	}
}
