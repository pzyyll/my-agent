package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

// ReplayEvent implements POST /api/v1/events/{id}/replay. It requires administrator access and an Idempotency-Key,
// replays only a matching active GitHub webhook subscription, and records the outcome without exposing raw event data.
func (s *Server) ReplayEvent(ctx context.Context, req gen.ReplayEventRequestObject) (gen.ReplayEventResponseObject, error) {
	principal, ok := principalFromCtx(ctx)
	if !ok || !isManagementAdmin(principal) {
		return replayEventProblem(http.StatusForbidden, "forbidden", "Forbidden", "administrator access is required to replay events"), nil
	}
	eventID, err := pathID(req.Id)
	if err != nil {
		return replayEventProblem(http.StatusNotFound, "", "Not Found", "event not found"), nil
	}

	subscriptionID := uuid.Nil
	if req.Body != nil {
		subscriptionID = uuid.UUID(req.Body.SubscriptionId)
	}
	idemKey := strings.TrimSpace(req.Params.IdempotencyKey)
	if idemKey == "" {
		s.auditEventReplay(ctx, principal, eventID, subscriptionID, http.StatusBadRequest, "missing_idempotency_key")
		return replayEventProblem(http.StatusBadRequest, "", "Bad Request", "Idempotency-Key header is required"), nil
	}
	if req.Body == nil {
		s.auditEventReplay(ctx, principal, eventID, subscriptionID, http.StatusBadRequest, "missing_subscription_id")
		return replayEventProblem(http.StatusBadRequest, "", "Bad Request", "subscription_id is required"), nil
	}
	principalID, ok := replayIdempotencyPrincipalID(principal)
	if !ok {
		return replayEventProblem(http.StatusForbidden, "forbidden", "Forbidden", "administrator identity is unavailable"), nil
	}

	method := http.MethodPost
	path := "/api/v1/events/" + eventID.String() + "/replay"
	sum := sha256.Sum256([]byte(method + " " + path + "\nsubscription_id=" + subscriptionID.String()))
	result, err := s.store.ReplayEvent(ctx, store.ReplayEventParams{
		PrincipalID:    principalID,
		IdempotencyKey: idemKey,
		Method:         method,
		Path:           path,
		RequestHash:    hex.EncodeToString(sum[:]),
		EventID:        eventID,
		SubscriptionID: subscriptionID,
		MaxAttempts:    s.cfg.MaxAttempts,
	}, func(d store.DeliveryRow) ([]byte, error) {
		return json.Marshal(deliveryAPI(d))
	})
	if err != nil {
		status, typ, title, detail := replayEventError(err)
		outcome := "conflict"
		if status == http.StatusNotFound {
			outcome = "not_found"
		} else if status == http.StatusBadRequest {
			outcome = "invalid"
		} else if status >= 500 {
			outcome = "error"
		}
		s.auditEventReplay(ctx, principal, eventID, subscriptionID, status, outcome)
		if status >= 500 {
			return nil, err
		}
		return replayEventProblem(status, typ, title, detail), nil
	}
	s.auditEventReplay(ctx, principal, eventID, subscriptionID, result.Status, result.Outcome)
	return replayEventResponse{
		status:      result.Status,
		contentType: result.ContentType,
		body:        result.ResponseBody,
	}, nil
}

// replayIdempotencyPrincipalID scopes targeted event replay keys to the API key or Web Admin user. Web Admin
// sessions carry a nil KeyID, so their stable user ID is the idempotency principal for this endpoint only.
func replayIdempotencyPrincipalID(p auth.Principal) (uuid.UUID, bool) {
	if p.AuthKind == "admin_user" {
		if p.UserID != nil && *p.UserID != uuid.Nil {
			return *p.UserID, true
		}
		return uuid.Nil, false
	}
	if p.KeyID != uuid.Nil {
		return p.KeyID, true
	}
	if p.UserID != nil && *p.UserID != uuid.Nil {
		return *p.UserID, true
	}
	return uuid.Nil, false
}

func replayEventError(err error) (status int, typ, title, detail string) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		return http.StatusNotFound, "not_found", "Not Found", err.Error()
	case errors.Is(err, store.ErrConflict):
		return http.StatusConflict, "conflict", "Conflict", err.Error()
	case errors.Is(err, store.ErrInvalid):
		return http.StatusBadRequest, "bad_request", "Invalid Request", err.Error()
	default:
		return http.StatusInternalServerError, "internal_error", "Internal Server Error", "internal error"
	}
}

func replayEventProblem(status int, typ, title, detail string) gen.ReplayEventResponseObject {
	problem := newProblem(status, typ, title, detail)
	body, _ := json.Marshal(problem)
	return replayEventResponse{status: status, contentType: "application/problem+json", body: body}
}

type replayEventResponse struct {
	status      int
	contentType string
	body        []byte
}

func (r replayEventResponse) VisitReplayEventResponse(w http.ResponseWriter) error {
	w.Header().Set("Content-Type", r.contentType)
	w.WriteHeader(r.status)
	_, err := w.Write(r.body)
	return err
}

func (s *Server) auditEventReplay(ctx context.Context, principal auth.Principal, eventID, subscriptionID uuid.UUID, status int, outcome string) {
	meta, _ := json.Marshal(map[string]string{
		"event_id":        eventID.String(),
		"subscription_id": subscriptionID.String(),
		"outcome":         outcome,
	})
	entry := store.AuditEntry{
		ActorKeyID:  principal.KeyID,
		ActorUserID: principal.UserID,
		ActorName:   principal.Name,
		Action:      "POST events/replay",
		Resource:    "events",
		ResourceID:  eventID.String(),
		RequestID:   requestIDFrom(ctx),
		Status:      status,
		Metadata:    meta,
	}
	if err := s.store.InsertAudit(ctx, entry); err != nil {
		s.logger().Warn("audit_event_replay_failed", zap.Error(err))
	}
}
