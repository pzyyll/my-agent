// Package httpapi implements the generated StrictServerInterface on top of the store and services.
package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"go.uber.org/zap"

	"github.com/czllo/event-center/server/internal/buildinfo"
	"github.com/czllo/event-center/server/internal/config"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/observability"
	"github.com/czllo/event-center/server/internal/store"
	"github.com/czllo/event-center/server/internal/watcher"
	"github.com/czllo/event-center/server/internal/worker"
)

// Server implements the strict OpenAPI server interface.
type Server struct {
	cfg     config.Config
	log     *zap.Logger
	store   *store.Store
	worker  *worker.Manager
	watcher *watcher.Service
	pool    *pgxpool.Pool
	hub     *StreamHub
	ready   func(context.Context) error
	metrics *observability.Metrics
}

var _ gen.StrictServerInterface = (*Server)(nil)

// NewServer builds the strict API implementation from the application services.
func NewServer(cfg config.Config, lg *zap.Logger, st *store.Store, wk *worker.Manager, ws *watcher.Service, pool *pgxpool.Pool) *Server {
	return &Server{cfg: cfg, log: lg, store: st, worker: wk, watcher: ws, pool: pool, ready: pool.Ping, metrics: observability.New()}
}

// SetMetrics shares the worker's counters so intake, dispatch and cleanup outcomes appear in one snapshot.
func (s *Server) SetMetrics(m *observability.Metrics) {
	if s != nil && m != nil {
		s.metrics = m
	}
}

// SetStreamHub attaches the PostgreSQL-notification SSE hub for GET /api/v1/deliveries/stream.
func (s *Server) SetStreamHub(hub *StreamHub) {
	s.hub = hub
}

func (s *Server) logger() *zap.Logger {
	if s.log != nil {
		return s.log
	}
	return zap.NewNop()
}

// GetHealthz implements GET /healthz.
func (s *Server) GetHealthz(_ context.Context, _ gen.GetHealthzRequestObject) (gen.GetHealthzResponseObject, error) {
	subscriptionRules := true
	ruleFormat := gen.SingleTypeV1
	return gen.GetHealthz200JSONResponse{Status: gen.Ok, Version: buildinfo.Current(), SubscriptionRules: &subscriptionRules, SubscriptionRuleFormat: &ruleFormat}, nil
}

// GetReadyz implements GET /readyz.
func (s *Server) GetReadyz(ctx context.Context, _ gen.GetReadyzRequestObject) (gen.GetReadyzResponseObject, error) {
	check := s.ready
	if check == nil && s.pool != nil {
		check = s.pool.Ping
	}
	if check != nil {
		cctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		if err := check(cctx); err != nil {
			p := newProblem(503, "service_unavailable", "Dependency not ready", "database is not ready")
			return gen.GetReadyz503ApplicationProblemPlusJSONResponse(p), nil
		}
	}
	return gen.GetReadyz200JSONResponse{Status: gen.Ok, Version: buildinfo.Current()}, nil
}

// ---- conversions ----

func uid(id uuid.UUID) openapi_types.UUID { return openapi_types.UUID(id) }

func sourceAPI(r store.SourceRow) gen.Source {
	s := gen.Source{Id: uid(r.ID), Name: r.Name, Kind: gen.SourceKind(r.Kind), Provider: gen.SourceProvider(r.Provider), Status: gen.SourceStatus(r.Status), CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
	if r.ExternalID != "" {
		ext := r.ExternalID
		s.ExternalId = &ext
	}
	if len(r.Metadata) > 0 {
		m := gen.JsonObject(r.Metadata)
		s.Metadata = &m
	}
	return s
}

func (s *Server) webhookAPI(w store.WebhookRow) gen.WebhookConfig {
	return gen.WebhookConfig{
		SourceId: uid(w.SourceID), Url: s.cfg.PublicBaseURL + "/hooks/" + w.PublicID,
		VerificationType: gen.WebhookConfigVerificationType(w.VerificationType),
		ExternalHookId:   w.ExternalHookID, VerifiedAt: w.VerifiedAt, LastReceivedAt: w.LastReceivedAt,
	}
}

func watcherAPI(w store.WatcherRow) gen.WatcherStatus {
	known := len(w.KnownIDs) + len(w.KnownPrereleaseIDs)
	return gen.WatcherStatus{
		SourceId: uid(w.SourceID), IntervalSeconds: w.IntervalSeconds,
		Config:        gen.WatcherConfig{Repository: w.Config.Repository, IntervalSeconds: w.IntervalSeconds, IncludePrereleases: w.Config.IncludePrereleases},
		LastCheckedAt: w.LastCheckedAt, NextCheckAt: w.NextCheckAt, LastError: w.LastError, KnownCount: &known,
	}
}

func consumerAPI(c store.ConsumerRow) gen.Consumer {
	return gen.Consumer{Id: uid(c.ID), Name: c.Name, Status: gen.ConsumerStatus(c.Status), CreatedAt: c.CreatedAt, UpdatedAt: c.UpdatedAt, LastSeenAt: c.LastSeenAt, Online: c.Online}
}

func subscriptionAPI(r store.SubscriptionRow) gen.Subscription {
	var filter gen.SubscriptionFilter
	_ = json.Unmarshal(r.Filter, &filter)
	// Empty arrays stay omitted in API responses, matching legacy stored filters.
	if filter.Types != nil && len(*filter.Types) == 0 {
		filter.Types = nil
	}
	if filter.ExcludeActors != nil && len(*filter.ExcludeActors) == 0 {
		filter.ExcludeActors = nil
	}
	if filter.Conditions != nil && len(*filter.Conditions) == 0 {
		filter.Conditions = nil
	}
	if filter.Rules != nil {
		for i := range *filter.Rules {
			if (*filter.Rules)[i].Conditions != nil && len(*(*filter.Rules)[i].Conditions) == 0 {
				(*filter.Rules)[i].Conditions = nil
			}
		}
	}
	scopeMode := r.ScopeMode
	if scopeMode == "" {
		scopeMode = "current"
	}
	instructions := gen.SubscriptionInstructions(r.Instructions)
	revision := r.InstructionsRevision
	updatedAt := r.InstructionsUpdatedAt
	if updatedAt.IsZero() {
		updatedAt = r.CreatedAt
	}
	updatedBy := gen.SubscriptionInstructionsUpdatedBy(r.InstructionsUpdatedBy)
	if updatedBy == "" {
		updatedBy = gen.SubscriptionInstructionsUpdatedByLegacy
	}
	return gen.Subscription{
		Id: uid(r.ID), ConsumerId: uid(r.ConsumerID), SourceId: uid(r.SourceID), Title: r.Title, Enabled: r.Enabled, Filter: filter,
		ScopeMode: gen.SubscriptionScopeMode(scopeMode), CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		Instructions: &instructions, InstructionsRevision: &revision, InstructionsUpdatedAt: &updatedAt, InstructionsUpdatedBy: &updatedBy,
	}
}

func eventAPI(e store.EventRow) gen.Event {
	payload := gen.JsonObject(e.Payload)
	var subject *string
	if e.Subject != "" {
		sub := e.Subject
		subject = &sub
	}
	ce := gen.CloudEvent{
		Specversion: "1.0", Id: e.ID.String(), Source: e.SourceURI, Type: e.Type, Subject: subject,
		Time: e.OccurredAt, Datacontenttype: "application/json", Data: payload,
	}
	var duplicateCount *int
	if e.DuplicateCount != nil {
		v := int(*e.DuplicateCount)
		duplicateCount = &v
	}
	return gen.Event{Id: uid(e.ID), SourceId: uid(e.SourceID), ExternalId: e.ExternalID, Type: e.Type, Subject: subject, Payload: payload, OccurredAt: e.OccurredAt, ReceivedAt: e.ReceivedAt, Cloudevent: ce, DuplicateCount: duplicateCount}
}

func deliveryAPI(d store.DeliveryRow) gen.Delivery {
	return gen.Delivery{
		Id: uid(d.ID), SubscriptionId: uid(d.SubscriptionID), ConsumerId: uid(d.ConsumerID), EventId: uid(d.EventID),
		Status: gen.DeliveryStatus(d.Status), AttemptCount: d.AttemptCount, MaxAttempts: d.MaxAttempts,
		NextAttemptAt: d.NextAttemptAt, LeaseExpiresAt: d.LeaseExpiresAt, AckedAt: d.AckedAt, LastError: d.LastError,
		CreatedAt: d.CreatedAt, UpdatedAt: d.UpdatedAt,
	}
}

// apiKeyCreated maps a newly issued key to its one-time API response.
func apiKeyCreated(key string, row store.APIKey) gen.APIKeyCreated {
	return gen.APIKeyCreated{Id: uid(row.ID), Name: row.Name, Prefix: row.Prefix, Key: key, Scopes: append([]string(nil), row.Scopes...)}
}

func filterJSON(f *gen.SubscriptionFilter) (json.RawMessage, error) {
	if f == nil {
		return json.RawMessage(`{}`), nil
	}
	b, err := json.Marshal(f)
	if err != nil {
		return nil, err
	}
	return b, nil
}

func strPtr(v string) *string {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	return &v
}

func isNotFound(err error) bool { return errors.Is(err, store.ErrNotFound) }

func isConflict(err error) bool { return errors.Is(err, store.ErrConflict) }

func pathID(v gen.PathId) (uuid.UUID, error) { return uuid.UUID(v), nil }
