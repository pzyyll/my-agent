package httpapi

import (
	"context"
	"errors"
	"net/http"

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
	switch src.Provider {
	case "github":
		if !webhook.VerifyGitHub(h.headers, h.raw, secret) {
			return hook401("invalid GitHub signature"), nil
		}
		eventType := h.headers.Get("X-GitHub-Event")
		delivery := h.headers.Get("X-GitHub-Delivery")
		if eventType == "" || delivery == "" {
			return hook400("missing X-GitHub-Event or X-GitHub-Delivery"), nil
		}
		norm, err = webhook.NormalizeGitHub(eventType, h.raw)
		if errors.Is(err, webhook.Ping) {
			_ = s.store.MarkWebhookReceived(ctx, wh.SourceID, true)
			return gen.ReceiveWebhook200JSONResponse{Status: "ping"}, nil
		}
		if err != nil {
			return hook400(err.Error()), nil
		}
		if norm.Type == "ignored" || norm.Type == "" {
			_ = s.store.MarkWebhookReceived(ctx, wh.SourceID, false)
			return gen.ReceiveWebhook200JSONResponse{Status: "ignored"}, nil
		}
		// Verify the repository matches the source.
		if src.ExternalID != "" {
			repo, _ := norm.Payload["repository"].(string)
			if repo != src.ExternalID {
				return hook400("repository does not match the source"), nil
			}
		}
		norm.ExternalID = delivery
	case "generic":
		if !webhook.VerifyGeneric(h.headers, h.raw, wh.VerificationType, secret) {
			return hook401("invalid webhook credentials"), nil
		}
		norm, err = webhook.NormalizeGeneric(h.headers, h.raw)
		if err != nil {
			return hook400(err.Error()), nil
		}
	default:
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
		stored, created, e = s.store.InsertEventTx(ctx, tx, ev)
		if e != nil {
			return e
		}
		if created && s.worker != nil {
			if e := s.worker.EnqueueDispatchTx(ctx, tx, stored.ID); e != nil {
				return e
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
		dup := true
		return gen.ReceiveWebhook200JSONResponse{Status: "duplicate", EventId: &id, Duplicate: &dup}, nil
	}
	return gen.ReceiveWebhook202JSONResponse{Status: "accepted", EventId: &id}, nil
}
