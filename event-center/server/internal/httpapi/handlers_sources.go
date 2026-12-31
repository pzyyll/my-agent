package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
	"github.com/czllo/event-center/server/internal/watcher"
	"go.uber.org/zap"
)

func (s *Server) sourceWithExtras(ctx context.Context, row store.SourceRow, secret *string) gen.SourceWithWebhook {
	out := gen.SourceWithWebhook{Source: sourceAPI(row), WebhookSecret: secret}
	if row.Kind == "webhook" {
		if wh, err := s.store.GetWebhookBySource(ctx, row.ID); err == nil {
			cfg := s.webhookAPI(wh)
			out.Webhook = &cfg
		}
	} else if row.Kind == "watcher" {
		if w, err := s.store.GetWatcher(ctx, row.ID); err == nil {
			st := watcherAPI(w)
			out.Watcher = &st
		}
	}
	return out
}

func badRequest400(detail string) gen.CreateSourceResponseObject {
	p := newProblem(400, "", "Invalid request", detail)
	return gen.CreateSource400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

// CreateSource implements POST /api/v1/sources.
func (s *Server) CreateSource(ctx context.Context, req gen.CreateSourceRequestObject) (gen.CreateSourceResponseObject, error) {
	if req.Body == nil {
		return badRequest400("request body is required"), nil
	}
	body := req.Body
	kind, provider := string(body.Kind), string(body.Provider)
	name := strings.TrimSpace(body.Name)
	if name == "" {
		return badRequest400("name is required"), nil
	}
	cfg := body.Config
	if cfg == nil {
		cfg = &gen.SourceConfig{}
	}
	metadata := map[string]any{}
	if body.Metadata != nil {
		metadata = map[string]any(*body.Metadata)
	}
	externalID := ""
	if body.ExternalId != nil {
		externalID = strings.TrimSpace(*body.ExternalId)
	}
	switch kind {
	case "webhook":
		verification := "hmac_sha256"
		if cfg.VerificationType != nil {
			verification = string(*cfg.VerificationType)
		}
		if provider == "github" {
			if cfg.Repository != nil && strings.TrimSpace(*cfg.Repository) != "" {
				externalID = strings.TrimSpace(*cfg.Repository)
			}
			if externalID == "" || !strings.Contains(externalID, "/") {
				return badRequest400("github webhook source needs a repository owner/name"), nil
			}
			verification = "hmac_sha256"
		} else if provider == "generic" {
			if verification != "hmac_sha256" && verification != "bearer" {
				return badRequest400("verification_type must be hmac_sha256 or bearer"), nil
			}
		} else {
			return badRequest400("unsupported provider"), nil
		}
		secret, err := auth.RandomSecret()
		if err != nil {
			return nil, err
		}
		publicID, err := auth.RandomPublicID()
		if err != nil {
			return nil, err
		}
		ciphertext, err := auth.EncryptSecret(s.cfg.MasterKey, secret)
		if err != nil {
			return nil, err
		}
		row, err := s.store.CreateSource(ctx, store.CreateSourceParams{Name: name, Kind: kind, Provider: provider, ExternalID: externalID, Metadata: metadata})
		if err != nil {
			return s.createSourceError(err), nil
		}
		wh, err := s.store.CreateWebhookEndpoint(ctx, row.ID, publicID, verification, ciphertext)
		if err != nil {
			// best effort: remove the incomplete source
			_ = s.store.DeleteSource(ctx, row.ID)
			return nil, err
		}
		cfgAPI := s.webhookAPI(wh)
		_ = s.store.SetWebhookExternalHookID // keep endpoint field documented (set by future GitHub registration)
		return gen.CreateSource201JSONResponse(gen.SourceWithWebhook{Source: sourceAPI(row), Webhook: &cfgAPI, WebhookSecret: &secret}), nil
	case "watcher":
		if provider != "github" {
			return badRequest400("watcher sources support provider github only"), nil
		}
		repo := ""
		if cfg.Repository != nil {
			repo = strings.TrimSpace(*cfg.Repository)
		}
		if repo == "" && externalID != "" {
			repo = externalID
		}
		if repo == "" || strings.Count(repo, "/") != 1 {
			return badRequest400("watcher needs repository owner/name"), nil
		}
		interval := 900
		if cfg.IntervalSeconds != nil {
			interval = *cfg.IntervalSeconds
		}
		if interval < 30 || interval > 86400 {
			return badRequest400("interval_seconds must be between 30 and 86400"), nil
		}
		include := false
		if cfg.IncludePrereleases != nil {
			include = *cfg.IncludePrereleases
		}
		if s.watcher == nil || s.watcher.Client == nil {
			return badRequest400("GitHub watcher client is not configured"), nil
		}
		releases, etag, err := s.watcher.Client.ListReleases(ctx, repo, "")
		if err != nil {
			return badRequest400("could not establish GitHub release baseline: " + err.Error()), nil
		}
		known, knownPre := watcher.BaselineKnown(releases, include)
		row, err := s.store.CreateSource(ctx, store.CreateSourceParams{Name: name, Kind: kind, Provider: "github", ExternalID: repo, Metadata: metadata})
		if err != nil {
			return s.createSourceError(err), nil
		}
		now := time.Now().UTC()
		wrow, err := s.store.CreateWatcher(ctx, row.ID, interval, store.WatcherConfig{Repository: repo, IncludePrereleases: include}, known, knownPre, now.Add(time.Duration(interval)*time.Second))
		if err != nil {
			_ = s.store.DeleteSource(ctx, row.ID)
			return nil, err
		}
		if etag != "" {
			_ = s.store.UpdateWatcherCheck(ctx, row.ID, known, knownPre, &etag, now, now.Add(time.Duration(interval)*time.Second), nil)
			if updated, err := s.store.GetWatcher(ctx, row.ID); err == nil {
				wrow = updated
			}
		}
		st := watcherAPI(wrow)
		return gen.CreateSource201JSONResponse(gen.SourceWithWebhook{Source: sourceAPI(row), Watcher: &st}), nil
	default:
		return badRequest400("kind must be webhook or watcher"), nil
	}
}

func (s *Server) createSourceError(err error) gen.CreateSourceResponseObject {
	status, p := s.problemFor(err)
	if status == 500 {
		s.logger().Error("create_source_failed", zap.Error(err))
	}
	switch status {
	case 409:
		return gen.CreateSource409ApplicationProblemPlusJSONResponse(p)
	case 401:
		return gen.CreateSource401ApplicationProblemPlusJSONResponse(p)
	case 403:
		return gen.CreateSource403ApplicationProblemPlusJSONResponse(p)
	default:
		return gen.CreateSource400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
	}
}

// ListSources implements GET /api/v1/sources.
func (s *Server) ListSources(ctx context.Context, req gen.ListSourcesRequestObject) (gen.ListSourcesResponseObject, error) {
	limit := 50
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	cursor := ""
	if req.Params.Cursor != nil {
		cursor = *req.Params.Cursor
	}
	kind, status := "", ""
	if req.Params.Kind != nil {
		kind = string(*req.Params.Kind)
	}
	if req.Params.Status != nil {
		status = string(*req.Params.Status)
	}
	rows, next, err := s.store.ListSources(ctx, limit, cursor, kind, status)
	if err != nil {
		status, p := s.problemFor(err)
		if status == 400 {
			return gen.ListSources401ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	out := gen.SourceList{Items: make([]gen.SourceWithWebhook, 0, len(rows)), NextCursor: next}
	for _, r := range rows {
		out.Items = append(out.Items, s.sourceWithExtras(ctx, r, nil))
	}
	return gen.ListSources200JSONResponse(out), nil
}

// GetSource implements GET /api/v1/sources/{id}.
func (s *Server) GetSource(ctx context.Context, req gen.GetSourceRequestObject) (gen.GetSourceResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "source not found")
		return gen.GetSource404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	row, err := s.store.GetSource(ctx, id)
	if err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "source not found")
			return gen.GetSource404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.GetSource200JSONResponse(s.sourceWithExtras(ctx, row, nil)), nil
}

// PatchSource implements PATCH /api/v1/sources/{id}.
func (s *Server) PatchSource(ctx context.Context, req gen.PatchSourceRequestObject) (gen.PatchSourceResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil || req.Body == nil {
		p := newProblem(404, "", "Not Found", "source not found")
		return gen.PatchSource404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	var status *string
	if req.Body.Status != nil {
		st := string(*req.Body.Status)
		status = &st
	}
	var metadata map[string]any
	if req.Body.Metadata != nil {
		metadata = map[string]any(*req.Body.Metadata)
	}
	row, err := s.store.PatchSource(ctx, id, req.Body.Name, status, metadata)
	if err != nil {
		if isNotFound(err) || errors.Is(err, store.ErrConflict) {
			p := newProblem(404, "", "Not Found", err.Error())
			return gen.PatchSource404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.PatchSource200JSONResponse(s.sourceWithExtras(ctx, row, nil)), nil
}

// DeleteSource implements DELETE /api/v1/sources/{id}.
func (s *Server) DeleteSource(ctx context.Context, req gen.DeleteSourceRequestObject) (gen.DeleteSourceResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "source not found")
		return gen.DeleteSource404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if err := s.store.DeleteSource(ctx, id); err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "source not found")
			return gen.DeleteSource404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.DeleteSource204Response{}, nil
}

// GetSourceWebhook implements GET /api/v1/sources/{id}/webhook.
func (s *Server) GetSourceWebhook(ctx context.Context, req gen.GetSourceWebhookRequestObject) (gen.GetSourceWebhookResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		return webhook404(), nil
	}
	wh, err := s.store.GetWebhookBySource(ctx, id)
	if err != nil {
		if isNotFound(err) {
			return webhook404(), nil
		}
		return nil, err
	}
	return gen.GetSourceWebhook200JSONResponse(s.webhookAPI(wh)), nil
}

func webhook404() gen.GetSourceWebhookResponseObject {
	p := newProblem(404, "", "Not Found", "webhook not found")
	return gen.GetSourceWebhook404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

// RotateWebhookSecret implements POST /api/v1/sources/{id}/webhook/rotate-secret.
func (s *Server) RotateWebhookSecret(ctx context.Context, req gen.RotateWebhookSecretRequestObject) (gen.RotateWebhookSecretResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "webhook not found")
		return gen.RotateWebhookSecret404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	secret, err := auth.RandomSecret()
	if err != nil {
		return nil, err
	}
	cipher, err := auth.EncryptSecret(s.cfg.MasterKey, secret)
	if err != nil {
		return nil, err
	}
	wh, err := s.store.UpdateWebhookSecret(ctx, id, cipher)
	if err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "webhook not found")
			return gen.RotateWebhookSecret404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	url := s.cfg.PublicBaseURL + "/hooks/" + wh.PublicID
	return gen.RotateWebhookSecret200JSONResponse(gen.WebhookSecretResponse{
		SourceId: uid(wh.SourceID), Secret: secret, Url: &url,
		VerificationType: gen.WebhookSecretResponseVerificationType(wh.VerificationType),
	}), nil
}

// VerifyWebhook implements POST /api/v1/sources/{id}/webhook/verify.
func (s *Server) VerifyWebhook(ctx context.Context, req gen.VerifyWebhookRequestObject) (gen.VerifyWebhookResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "webhook not found")
		return gen.VerifyWebhook404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	wh, err := s.store.GetWebhookBySource(ctx, id)
	if err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "webhook not found")
			return gen.VerifyWebhook404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.VerifyWebhook200JSONResponse(s.webhookAPI(wh)), nil
}

// GetWatcher implements GET /api/v1/sources/{id}/watcher.
func (s *Server) GetWatcher(ctx context.Context, req gen.GetWatcherRequestObject) (gen.GetWatcherResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		return watcher404(), nil
	}
	w, err := s.store.GetWatcher(ctx, id)
	if err != nil {
		if isNotFound(err) {
			return watcher404(), nil
		}
		return nil, err
	}
	return gen.GetWatcher200JSONResponse(watcherAPI(w)), nil
}

func watcher404() gen.GetWatcherResponseObject {
	p := newProblem(404, "", "Not Found", "watcher not found")
	return gen.GetWatcher404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

// PatchWatcher implements PATCH /api/v1/sources/{id}/watcher.
func (s *Server) PatchWatcher(ctx context.Context, req gen.PatchWatcherRequestObject) (gen.PatchWatcherResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil || req.Body == nil {
		p := newProblem(404, "", "Not Found", "watcher not found")
		return gen.PatchWatcher404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if req.Body.IntervalSeconds != nil && (*req.Body.IntervalSeconds < 30 || *req.Body.IntervalSeconds > 86400) {
		p := newProblem(404, "", "Not Found", "interval_seconds must be between 30 and 86400")
		return gen.PatchWatcher404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	w, err := s.store.PatchWatcher(ctx, id, req.Body.IntervalSeconds, req.Body.IncludePrereleases)
	if err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "watcher not found")
			return gen.PatchWatcher404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.PatchWatcher200JSONResponse(watcherAPI(w)), nil
}

// CheckWatcher implements POST /api/v1/sources/{id}/watcher/check.
func (s *Server) CheckWatcher(ctx context.Context, req gen.CheckWatcherRequestObject) (gen.CheckWatcherResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "watcher not found")
		return gen.CheckWatcher404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if s.watcher == nil {
		p := newProblem(502, "bad_gateway", "Watcher unavailable", "watcher service is not configured")
		return gen.CheckWatcher502ApplicationProblemPlusJSONResponse(p), nil
	}
	res, err := s.watcher.CheckNow(ctx, id)
	if err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "watcher not found")
			return gen.CheckWatcher404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		p := newProblem(502, "bad_gateway", "GitHub check failed", err.Error())
		return gen.CheckWatcher502ApplicationProblemPlusJSONResponse(p), nil
	}
	return gen.CheckWatcher200JSONResponse(gen.WatcherCheckResult{
		CheckedAt: res.CheckedAt, NewEvents: res.NewEvents, Watcher: watcherAPI(res.Watcher),
	}), nil
}

// JSON helper for metadata round-tripping in tests.
var _ = json.Marshal
