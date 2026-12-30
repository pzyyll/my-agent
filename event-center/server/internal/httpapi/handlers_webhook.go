package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
	"github.com/czllo/event-center/server/internal/webhook"
)

type hookRequestKey struct{}

// hookRequest carries raw bytes and headers so signature verification happens inside the strict handler.
type hookRequest struct {
	raw     []byte
	headers http.Header
}

func withHookRequest(ctx context.Context, h hookRequest) context.Context {
	return context.WithValue(ctx, hookRequestKey{}, h)
}

func hookRequestFrom(ctx context.Context) (hookRequest, bool) {
	if g, ok := ctx.(interface{ Get(any) (any, bool) }); ok {
		if v, ok := g.Get("hook_request"); ok {
			if h, ok := v.(hookRequest); ok {
				return h, true
			}
		}
	}
	h, ok := ctx.Value(hookRequestKey{}).(hookRequest)
	return h, ok
}

func hook400(detail string) gen.ReceiveWebhookResponseObject {
	p := newProblem(400, "", "Bad Request", detail)
	return gen.ReceiveWebhook400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

func hook401(detail string) gen.ReceiveWebhookResponseObject {
	p := newProblem(401, "", "Unauthorized", detail)
	return gen.ReceiveWebhook401ApplicationProblemPlusJSONResponse(p)
}

func hook404() gen.ReceiveWebhookResponseObject {
	p := newProblem(404, "", "Not Found", "webhook not found")
	return gen.ReceiveWebhook404ApplicationProblemPlusJSONResponse(p)
}

// ReceiveWebhook implements POST /hooks/{public_id}: verify, normalize, persist (with the River dispatch job in the
// same transaction) and only then answer 2xx.
func (s *Server) ReceiveWebhook(ctx context.Context, req gen.ReceiveWebhookRequestObject) (gen.ReceiveWebhookResponseObject, error) {
	h, ok := hookRequestFrom(ctx)
	if !ok {
		return hook400("missing webhook request context"), nil
	}
	wh, src, err := s.store.GetWebhookByPublicID(ctx, string(req.PublicId))
	if err != nil {
		if isNotFound(err) {
			return hook404(), nil
		}
		return nil, err
	}
	if src.Status != "active" {
		return hook404(), nil
	}
	secret, err := auth.DecryptSecret(s.cfg.MasterKey, wh.SecretCiphertext)
	if err != nil {
		return nil, err
	}
	var norm webhook.Normalized
	var rawBody []byte
	switch src.Provider {
	case "github":
		if !webhook.VerifyGitHub(h.headers, h.raw, secret) {
			s.metrics.RecordValidationFailure()
			return hook401("invalid GitHub signature"), nil
		}
		eventType := strings.TrimSpace(h.headers.Get("X-GitHub-Event"))
		delivery := strings.TrimSpace(h.headers.Get("X-GitHub-Delivery"))
		if eventType == "" || delivery == "" {
			s.metrics.RecordValidationFailure()
			return hook400("missing X-GitHub-Event or X-GitHub-Delivery"), nil
		}
		norm, err = webhook.NormalizeGitHub(eventType, h.raw)
		if errors.Is(err, webhook.Ping) {
			if merr := s.store.MarkWebhookReceived(ctx, wh.SourceID, true); merr != nil {
				return nil, merr
			}
			return gen.ReceiveWebhook200JSONResponse{Status: "ping"}, nil
		}
		if err != nil {
			s.metrics.RecordValidationFailure()
			return hook400(err.Error()), nil
		}
		if norm.Type == "" {
			s.metrics.RecordValidationFailure()
			return hook400("invalid GitHub payload: missing event type"), nil
		}
		// Verify the repository identity before any business-event or raw-body storage.
		repo, _ := norm.Payload["repository"].(string)
		sourceRepo := strings.TrimSpace(src.ExternalID)
		if sourceRepo == "" || repo == "" || repo != sourceRepo {
			s.metrics.RecordValidationFailure()
			return hook400("repository does not match the source"), nil
		}
		norm.ExternalID = delivery
		rawBody = h.raw
	case "generic":
		if !webhook.VerifyGeneric(h.headers, h.raw, wh.VerificationType, secret) {
			s.metrics.RecordValidationFailure()
			return hook401("invalid webhook credentials"), nil
		}
		norm, err = webhook.NormalizeGeneric(h.headers, h.raw)
		if err != nil {
			s.metrics.RecordValidationFailure()
			return hook400(err.Error()), nil
		}
	default:
		s.metrics.RecordValidationFailure()
		return hook400("unsupported provider"), nil
	}

	ev := store.EventRow{
		ID: uuid.New(), SourceID: src.ID, ExternalID: norm.ExternalID, Type: norm.Type, Subject: norm.Subject,
		Payload: norm.Payload, SourceURI: norm.SourceURI, OccurredAt: norm.OccurredAt,
	}
	var stored store.EventRow
	var created bool
	err = s.store.InTx(ctx, func(tx pgx.Tx) error {
		var e error
		if rawBody != nil {
			stored, created, e = s.store.InsertGitHubEventTx(ctx, tx, ev, rawBody)
		} else {
			stored, created, e = s.store.InsertEventTx(ctx, tx, ev)
		}
		if e != nil {
			return e
		}
		if created {
			if rawBody != nil && s.worker == nil {
				// GitHub intake must fail closed when dispatch enqueue is unavailable.
				s.metrics.RecordDispatchError()
				return errors.New("webhook dispatch queue unavailable")
			}
			if s.worker != nil {
				if e := s.worker.EnqueueDispatchTx(ctx, tx, stored.ID); e != nil {
					if rawBody != nil {
						s.metrics.RecordDispatchError()
					}
					return e
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	_ = s.store.MarkWebhookReceived(ctx, wh.SourceID, false)
	id := stored.ID.String()
	if !created {
		s.metrics.RecordDuplicate()
		dup := true
		return gen.ReceiveWebhook200JSONResponse{Status: "duplicate", EventId: &id, Duplicate: &dup}, nil
	}
	s.metrics.RecordStoredEvent()
	return gen.ReceiveWebhook202JSONResponse{Status: "accepted", EventId: &id}, nil
}
