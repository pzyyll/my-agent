package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
)

const mcpIdempotencyKeyMaxLength = 200

// mcpDeliverySummary is the field allowlist for delivery objects returned over MCP. It keeps
// the observable delivery state and timestamps, and deliberately excludes last_error (raw
// consumer-supplied text), lease tokens and any other secrets.
type mcpDeliverySummary struct {
	ID             openapi_types.UUID `json:"id"`
	SubscriptionID openapi_types.UUID `json:"subscription_id"`
	ConsumerID     openapi_types.UUID `json:"consumer_id"`
	EventID        openapi_types.UUID `json:"event_id"`
	Status         gen.DeliveryStatus `json:"status"`
	AttemptCount   int                `json:"attempt_count"`
	MaxAttempts    int                `json:"max_attempts"`
	NextAttemptAt  time.Time          `json:"next_attempt_at"`
	LeaseExpiresAt *time.Time         `json:"lease_expires_at"`
	AckedAt        *time.Time         `json:"acked_at"`
	CreatedAt      time.Time          `json:"created_at"`
	UpdatedAt      time.Time          `json:"updated_at"`
}

type mcpDeliveryList struct {
	Items      []mcpDeliverySummary `json:"items"`
	NextCursor *string              `json:"next_cursor,omitempty"`
}

func mcpSafeDelivery(d gen.Delivery) mcpDeliverySummary {
	return mcpDeliverySummary{
		ID:             d.Id,
		SubscriptionID: d.SubscriptionId,
		ConsumerID:     d.ConsumerId,
		EventID:        d.EventId,
		Status:         d.Status,
		AttemptCount:   d.AttemptCount,
		MaxAttempts:    d.MaxAttempts,
		NextAttemptAt:  d.NextAttemptAt,
		LeaseExpiresAt: d.LeaseExpiresAt,
		AckedAt:        d.AckedAt,
		CreatedAt:      d.CreatedAt,
		UpdatedAt:      d.UpdatedAt,
	}
}

// mcpDeliveryTools is the M3 delivery catalogue: per-subscription delivery diagnosis and
// targeted single-subscription event replay. Neither tool exposes raw event bodies, secrets
// or lease tokens, and replay never supports bulk targets.
func (s *Server) mcpDeliveryTools() []mcpTool {
	return []mcpTool{
		{
			name: "list_deliveries",
			description: "List stored delivery rows for one subscription newest first (read-only). Requires " +
				"subscription_id; optional event_id and status filters narrow the page. limit is 1-100 (default 50); " +
				"pass next_cursor as cursor for the next page. Returns {items, next_cursor?} with a field allowlist: id, " +
				"subscription_id, consumer_id, event_id, status, attempt_count, max_attempts, next_attempt_at, " +
				"lease_expires_at, acked_at, created_at and updated_at. Raw consumer-supplied error text, lease tokens " +
				"and secrets are never returned. An empty page only means no stored delivery row matches the query; check " +
				"get_event for receipt and preview_subscription for filter matching. Status reports only the stored row " +
				"state: pending (queued), leased (currently claimed by a consumer), retry (scheduled for another attempt), " +
				"acknowledged (the consumer acknowledged it) or dead_letter (attempts exhausted).",
			routes: []string{"GET /api/v1/deliveries"},
			input: mcpObject(map[string]any{
				"subscription_id": map[string]any{
					"type":        "string",
					"minLength":   1,
					"description": "Subscription id whose deliveries are listed.",
				},
				"event_id": map[string]any{
					"type":        "string",
					"minLength":   1,
					"description": "Optional stored event id filter.",
				},
				"status": map[string]any{
					"type":        "string",
					"enum":        []string{"pending", "leased", "retry", "acknowledged", "dead_letter"},
					"description": "Optional delivery status filter.",
				},
				"limit":  mcpResourceLimitProperty(),
				"cursor": mcpResourceCursorProperty(),
			}, "subscription_id"),
			call: s.mcpCallListDeliveries,
		},
		{
			name: "replay_event",
			description: "Replay one stored GitHub webhook event to one active matching subscription (write). Requires " +
				"full administrator access and the deliveries:replay scope. Provide event_id, subscription_id and a " +
				"caller-chosen idempotency_key (1-200 characters). Creates a missing delivery or resets an acknowledged " +
				"or dead_letter delivery to pending; refuses pending, leased, retry, disabled, cross-source or " +
				"filter-mismatched targets and non-GitHub events. Replaying the same event and subscription with the " +
				"same idempotency_key returns the same single delivery, including retries through REST for the same " +
				"caller; reusing the key for a different target conflicts. If the outcome is unclear, retry with the " +
				"same idempotency_key rather than a new one. Replays exactly one subscription per call (no bulk replay). " +
				"Returns only the safe delivery summary with the same field allowlist as list_deliveries; raw event " +
				"data, raw consumer error text, lease tokens and secrets are never returned.",
			routes: []string{"POST /api/v1/events/:id/replay"},
			admin:  true,
			input: mcpObject(map[string]any{
				"event_id": map[string]any{
					"type":        "string",
					"minLength":   1,
					"description": "Stored GitHub webhook event id to replay.",
				},
				"subscription_id": map[string]any{
					"type":        "string",
					"minLength":   1,
					"description": "Target subscription id; it must be enabled and match this event.",
				},
				"idempotency_key": map[string]any{
					"type":        "string",
					"minLength":   1,
					"maxLength":   mcpIdempotencyKeyMaxLength,
					"description": "Caller-chosen idempotency key (1-200 characters). Reuse the same key only for retries of the same event_id and subscription_id; the same key is shared with the REST replay endpoint for this caller.",
				},
			}, "event_id", "subscription_id", "idempotency_key"),
			call: s.mcpCallReplayEvent,
		},
	}
}

func (s *Server) mcpCallListDeliveries(ctx context.Context, raw json.RawMessage) (any, error) {
	var args struct {
		SubscriptionID string  `json:"subscription_id"`
		EventID        *string `json:"event_id"`
		Status         *string `json:"status"`
		Limit          *int    `json:"limit"`
		Cursor         *string `json:"cursor"`
	}
	if err := mcpResourceDecode(raw, &args); err != nil {
		return nil, err
	}
	subscriptionID, err := mcpResourceParseID(args.SubscriptionID, "subscription_id")
	if err != nil {
		return nil, err
	}
	var eventID *openapi_types.UUID
	if args.EventID != nil {
		parsed, err := mcpResourceParseID(*args.EventID, "event_id")
		if err != nil {
			return nil, err
		}
		value := openapi_types.UUID(parsed)
		eventID = &value
	}
	var status *gen.ListDeliveriesParamsStatus
	if args.Status != nil {
		switch *args.Status {
		case "pending", "leased", "retry", "acknowledged", "dead_letter":
			value := gen.ListDeliveriesParamsStatus(*args.Status)
			status = &value
		default:
			return nil, mcpError("invalid_request", "status must be pending, leased, retry, acknowledged or dead_letter")
		}
	}
	limit, err := mcpResourceLimit(args.Limit)
	if err != nil {
		return nil, err
	}
	cursor, err := mcpResourceCursor(args.Cursor)
	if err != nil {
		return nil, err
	}
	subscription := openapi_types.UUID(subscriptionID)
	resp, err := s.ListDeliveries(ctx, gen.ListDeliveriesRequestObject{Params: gen.ListDeliveriesParams{
		Limit:          &limit,
		Cursor:         cursor,
		Status:         status,
		SubscriptionId: &subscription,
		EventId:        eventID,
	}})
	if err != nil {
		return nil, mcpResourceStoreError(err)
	}
	switch r := resp.(type) {
	case gen.ListDeliveries200JSONResponse:
		list := gen.DeliveryList(r)
		out := mcpDeliveryList{
			Items:      make([]mcpDeliverySummary, 0, len(list.Items)),
			NextCursor: list.NextCursor,
		}
		for _, item := range list.Items {
			out.Items = append(out.Items, mcpSafeDelivery(item))
		}
		return out, nil
	default:
		return nil, errors.New("unexpected list_deliveries response")
	}
}

func (s *Server) mcpCallReplayEvent(ctx context.Context, raw json.RawMessage) (any, error) {
	var args struct {
		EventID        string `json:"event_id"`
		SubscriptionID string `json:"subscription_id"`
		IdempotencyKey string `json:"idempotency_key"`
	}
	if err := mcpResourceDecode(raw, &args); err != nil {
		return nil, err
	}
	eventID, err := mcpResourceParseID(args.EventID, "event_id")
	if err != nil {
		return nil, err
	}
	subscriptionID, err := mcpResourceParseID(args.SubscriptionID, "subscription_id")
	if err != nil {
		return nil, err
	}
	idemKey := strings.TrimSpace(args.IdempotencyKey)
	if idemKey == "" {
		return nil, mcpError("invalid_request", "idempotency_key is required")
	}
	if utf8.RuneCountInString(idemKey) > mcpIdempotencyKeyMaxLength {
		return nil, mcpError("invalid_request", "idempotency_key must be at most 200 characters")
	}
	principal, ok := principalFromCtx(ctx)
	if !ok {
		return nil, mcpError("unauthorized", "authentication required")
	}
	result, err := s.replayEventCore(ctx, principal, eventID, subscriptionID, true, idemKey)
	if err != nil {
		var failure *replayEventFailure
		if errors.As(err, &failure) {
			return nil, mcpReplayEventError(failure, eventID, subscriptionID)
		}
		return nil, err
	}
	return mcpSafeDelivery(result.delivery), nil
}

func mcpReplayEventError(failure *replayEventFailure, eventID, subscriptionID uuid.UUID) error {
	switch failure.status {
	case http.StatusBadRequest:
		return mcpError("invalid_request", failure.detail)
	case http.StatusForbidden:
		return mcpError("forbidden", failure.detail)
	case http.StatusNotFound:
		switch strings.TrimPrefix(failure.detail, "not found: ") {
		case "event":
			return mcpError("not_found", fmt.Sprintf("event %s was not found; check event_id before retrying", eventID))
		case "subscription":
			return mcpError("not_found", fmt.Sprintf("subscription %s was not found for event %s; the subscription must exist and belong to the event's source", subscriptionID, eventID))
		default:
			return mcpError("not_found", fmt.Sprintf("replay target for event %s and subscription %s was not found", eventID, subscriptionID))
		}
	case http.StatusConflict:
		detail := strings.TrimPrefix(failure.detail, "conflict: ")
		if strings.HasPrefix(detail, "Idempotency-Key reused") {
			return mcpError("conflict", fmt.Sprintf("idempotency_key was already used with a different replay target; reuse the key only for event %s and subscription %s, or choose a new key", eventID, subscriptionID))
		}
		return mcpError("conflict", fmt.Sprintf("event %s cannot be replayed to subscription %s: %s; inspect the subscription and delivery state before retrying", eventID, subscriptionID, detail))
	default:
		return mcpError("invalid_request", failure.detail)
	}
}
