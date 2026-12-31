package httpapi

import (
	"context"
	"net/url"
	"strings"

	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
)

func allowedScopeSet() map[string]bool {
	out := make(map[string]bool, len(auth.AllScopes))
	for _, s := range auth.AllScopes {
		out[s] = true
	}
	return out
}

// ListApiKeys implements GET /api/v1/keys.
func (s *Server) ListApiKeys(ctx context.Context, req gen.ListApiKeysRequestObject) (gen.ListApiKeysResponseObject, error) {
	limit := 50
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	cursor := ""
	if req.Params.Cursor != nil {
		cursor = *req.Params.Cursor
	}
	rows, next, err := s.store.ListAPIKeys(ctx, limit, cursor)
	if err != nil {
		return nil, err
	}
	items := make([]gen.APIKeySummary, 0, len(rows))
	for _, r := range rows {
		items = append(items, gen.APIKeySummary{
			Id: uid(r.ID), Name: r.Name, Prefix: r.Prefix, Scopes: append([]string(nil), r.Scopes...),
			Revoked: r.RevokedAt != nil, RevokedAt: r.RevokedAt,
			CreatedAt: r.CreatedAt, LastUsedAt: r.LastUsedAt,
		})
	}
	return gen.ListApiKeys200JSONResponse{Items: items, NextCursor: next}, nil
}

// CreateApiKey implements POST /api/v1/keys.
func (s *Server) CreateApiKey(ctx context.Context, req gen.CreateApiKeyRequestObject) (gen.CreateApiKeyResponseObject, error) {
	if req.Body == nil || strings.TrimSpace(req.Body.Name) == "" || len(req.Body.Scopes) == 0 {
		return gen.CreateApiKey400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "name and non-empty scopes are required")}, nil
	}
	allowed := allowedScopeSet()
	seen := make(map[string]bool, len(req.Body.Scopes))
	scopes := make([]string, 0, len(req.Body.Scopes))
	for _, sc := range req.Body.Scopes {
		sc = strings.TrimSpace(sc)
		if !allowed[sc] {
			return gen.CreateApiKey400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: prob(400, "bad_request", "Bad Request", "unknown scope: "+sc)}, nil
		}
		if !seen[sc] {
			seen[sc] = true
			scopes = append(scopes, sc)
		}
	}
	key, row, err := auth.CreateKey(ctx, s.store, strings.TrimSpace(req.Body.Name), scopes)
	if err != nil {
		return nil, err
	}
	return gen.CreateApiKey201JSONResponse(apiKeyCreated(key, row)), nil
}

// RevokeApiKey implements DELETE /api/v1/keys/{id}.
func (s *Server) RevokeApiKey(ctx context.Context, req gen.RevokeApiKeyRequestObject) (gen.RevokeApiKeyResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "api key not found")
		return gen.RevokeApiKey404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if err := s.store.RevokeAPIKey(ctx, id); err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "api key not found")
			return gen.RevokeApiKey404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.RevokeApiKey204Response{}, nil
}

// DeleteApiKey implements DELETE /api/v1/keys/{id}/permanent.
func (s *Server) DeleteApiKey(ctx context.Context, req gen.DeleteApiKeyRequestObject) (gen.DeleteApiKeyResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "api key not found")
		return gen.DeleteApiKey404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if err := s.store.DeleteRevokedAPIKey(ctx, id); err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "api key not found")
			return gen.DeleteApiKey404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		if isConflict(err) {
			return gen.DeleteApiKey409ApplicationProblemPlusJSONResponse(newProblem(409, "conflict", "Conflict", "revoke the api key before deleting it")), nil
		}
		return nil, err
	}
	return gen.DeleteApiKey204Response{}, nil
}

// ListAuditLogs implements GET /api/v1/audit-logs.
func (s *Server) ListAuditLogs(ctx context.Context, req gen.ListAuditLogsRequestObject) (gen.ListAuditLogsResponseObject, error) {
	limit := 50
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	cursor := ""
	if req.Params.Cursor != nil {
		cursor = *req.Params.Cursor
	}
	resource := ""
	if req.Params.Resource != nil {
		resource = strings.TrimSpace(*req.Params.Resource)
	}
	rows, next, err := s.store.ListAuditLogs(ctx, limit, cursor, resource, req.Params.StatusMin)
	if err != nil {
		return nil, err
	}
	items := make([]gen.AuditLog, 0, len(rows))
	for _, r := range rows {
		var keyID, userID *openapi_types.UUID
		if r.ActorKeyID != nil {
			u := uid(*r.ActorKeyID)
			keyID = &u
		}
		if r.ActorUserID != nil {
			u := uid(*r.ActorUserID)
			userID = &u
		}
		items = append(items, gen.AuditLog{
			Id: r.ID, At: r.At, ActorKeyId: keyID, ActorUserId: userID, ActorName: r.ActorName,
			Action: r.Action, ResourceType: r.Resource, ResourceId: r.ResourceID,
			RequestId: r.RequestID, Status: r.Status, Metadata: gen.JsonObject(r.Metadata),
		})
	}
	return gen.ListAuditLogs200JSONResponse{Items: items, NextCursor: next}, nil
}

// GetOverview implements GET /api/v1/overview.
func (s *Server) GetOverview(ctx context.Context, _ gen.GetOverviewRequestObject) (gen.GetOverviewResponseObject, error) {
	ov, err := s.store.GetOverview(ctx)
	if err != nil {
		return nil, err
	}
	return gen.GetOverview200JSONResponse{
		Sources: gen.OverviewSources{
			Total: ov.SourcesTotal, Active: ov.SourcesActive, Paused: ov.SourcesPaused, Archived: ov.SourcesArchived,
		},
		Consumers: gen.OverviewConsumers{
			Total: ov.ConsumersTotal, Active: ov.ConsumersActive,
		},
		Subscriptions: gen.OverviewSubscriptions{
			Total: ov.SubscriptionsTotal, Enabled: ov.SubscriptionsEnabled,
		},
		Deliveries: gen.OverviewDeliveries{
			Pending: ov.DeliveriesPending, Leased: ov.DeliveriesLeased, Retry: ov.DeliveriesRetry,
			Acknowledged: ov.DeliveriesAcked, DeadLetter: ov.DeliveriesDeadLetter,
		},
		Events24h:       ov.Events24h,
		FailingWatchers: ov.FailingWatchers,
	}, nil
}

// GetSettings implements GET /api/v1/settings. Sensitive secrets are never exposed.
func (s *Server) GetSettings(_ context.Context, _ gen.GetSettingsRequestObject) (gen.GetSettingsResponseObject, error) {
	rpID := s.cfg.WebAuthnRPID
	if rpID == "" {
		if u, err := url.Parse(s.cfg.PublicBaseURL); err == nil {
			rpID = u.Hostname()
		}
	}
	displayName := s.cfg.WebAuthnRPDisplayName
	if displayName == "" {
		displayName = "Event Center"
	}
	return gen.GetSettings200JSONResponse{
		Env:                       s.cfg.Env,
		PublicBaseUrl:             s.cfg.PublicBaseURL,
		LeaseTtlSeconds:           int(s.cfg.LeaseTTL.Seconds()),
		MaxAttempts:               s.cfg.MaxAttempts,
		RetryBaseSeconds:          int(s.cfg.RetryBase.Seconds()),
		RetryMaxSeconds:           int(s.cfg.RetryMax.Seconds()),
		ClaimDefaultWaitSeconds:   int(s.cfg.ClaimDefaultWait.Seconds()),
		ClaimMaxWaitSeconds:       int(s.cfg.ClaimMaxWait.Seconds()),
		BodyLimitBytes:            s.cfg.BodyLimitBytes,
		AcknowledgedRetentionDays: int(s.cfg.AcknowledgedRetention.Hours() / 24),
		RequestValidationEnabled:  s.cfg.RequestValidationEnabled,
		RateLimitEnabled:          s.cfg.RateLimitEnabled,
		WebauthnRpId:              rpID,
		WebauthnRpDisplayName:     displayName,
	}, nil
}
