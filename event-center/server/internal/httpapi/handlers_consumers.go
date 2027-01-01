package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/filter"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

func consumer404() gen.GetConsumerResponseObject {
	p := newProblem(404, "", "Not Found", "consumer not found")
	return gen.GetConsumer404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

// CreateConsumer implements POST /api/v1/consumers.
func (s *Server) CreateConsumer(ctx context.Context, req gen.CreateConsumerRequestObject) (gen.CreateConsumerResponseObject, error) {
	if req.Body == nil || strings.TrimSpace(req.Body.Name) == "" {
		p := newProblem(409, "", "Conflict", "name is required")
		return gen.CreateConsumer409ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	row, err := s.store.CreateConsumer(ctx, strings.TrimSpace(req.Body.Name))
	if err != nil {
		if storeConflict(err) {
			return gen.CreateConsumer409ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(newProblem(409, "", "Conflict", err.Error()))}, nil
		}
		return nil, err
	}
	return gen.CreateConsumer201JSONResponse(consumerAPI(row)), nil
}

func storeConflict(err error) bool { _, p := (&Server{}).problemFor(err); return p.Status == 409 }

// ListConsumers implements GET /api/v1/consumers.
func (s *Server) ListConsumers(ctx context.Context, req gen.ListConsumersRequestObject) (gen.ListConsumersResponseObject, error) {
	limit := 50
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	cursor := ""
	if req.Params.Cursor != nil {
		cursor = *req.Params.Cursor
	}
	rows, next, err := s.store.ListConsumers(ctx, limit, cursor)
	if err != nil {
		return nil, err
	}
	out := gen.ConsumerList{Items: make([]gen.Consumer, 0, len(rows)), NextCursor: next}
	for _, r := range rows {
		out.Items = append(out.Items, consumerAPI(r))
	}
	return gen.ListConsumers200JSONResponse(out), nil
}

// GetConsumer implements GET /api/v1/consumers/{id}.
func (s *Server) GetConsumer(ctx context.Context, req gen.GetConsumerRequestObject) (gen.GetConsumerResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		return consumer404(), nil
	}
	row, err := s.store.GetConsumer(ctx, id)
	if err != nil {
		if isNotFound(err) {
			return consumer404(), nil
		}
		return nil, err
	}
	return gen.GetConsumer200JSONResponse(consumerAPI(row)), nil
}

// PatchConsumer implements PATCH /api/v1/consumers/{id}.
func (s *Server) PatchConsumer(ctx context.Context, req gen.PatchConsumerRequestObject) (gen.PatchConsumerResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil || req.Body == nil {
		p := newProblem(404, "", "Not Found", "consumer not found")
		return gen.PatchConsumer404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	var status *string
	if req.Body.Status != nil {
		st := string(*req.Body.Status)
		status = &st
	}
	row, err := s.store.PatchConsumer(ctx, id, req.Body.Name, status)
	if err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "consumer not found")
			return gen.PatchConsumer404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.PatchConsumer200JSONResponse(consumerAPI(row)), nil
}

// DeleteConsumer implements DELETE /api/v1/consumers/{id}.
func (s *Server) DeleteConsumer(ctx context.Context, req gen.DeleteConsumerRequestObject) (gen.DeleteConsumerResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "consumer not found")
		return gen.DeleteConsumer404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if err := s.store.DeleteConsumer(ctx, id); err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "consumer not found")
			return gen.DeleteConsumer404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.DeleteConsumer204Response{}, nil
}

func subscription404() gen.GetSubscriptionResponseObject {
	p := newProblem(404, "", "Not Found", "subscription not found")
	return gen.GetSubscription404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

func createSubscription404() gen.CreateSubscriptionResponseObject {
	p := newProblem(404, "", "Not Found", "consumer or source not found")
	return gen.CreateSubscription404ApplicationProblemPlusJSONResponse(p)
}

func createSubscription400(detail string) gen.CreateSubscriptionResponseObject {
	p := newProblem(400, "", "Invalid request", detail)
	return gen.CreateSubscription400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

func patchSubscription400(detail string) gen.PatchSubscriptionResponseObject {
	p := newProblem(400, "", "Invalid request", detail)
	return gen.PatchSubscription400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

func isGitHubWebhookSource(src store.SourceRow) bool {
	return src.Kind == "webhook" && src.Provider == "github"
}

// subscriptionRequestError marks a subscription request rejected before any write maps to HTTP 400 / MCP invalid_request.
type subscriptionRequestError struct{ detail string }

func (e *subscriptionRequestError) Error() string { return e.detail }

func invalidSubscriptionRequest(detail string) error {
	return &subscriptionRequestError{detail: detail}
}

// validateSubscriptionFilterForSource validates a subscription filter against the shared filter rules and, for
// GitHub webhook sources, the GitHub wildcard rules.
func validateSubscriptionFilterForSource(src store.SourceRow, rawFilter json.RawMessage) error {
	if err := filter.ValidateRaw(rawFilter); err != nil {
		return invalidSubscriptionRequest(err.Error())
	}
	if isGitHubWebhookSource(src) {
		if err := filter.ValidateGitHubFilter(filter.Parse(rawFilter)); err != nil {
			return invalidSubscriptionRequest(err.Error())
		}
	}
	return nil
}

// createSubscriptionRecord validates the title, source and filter and inserts one subscription. Consumer and source
// existence is also enforced by the foreign keys in the store (ErrNotFound maps to 404 / not_found).
func (s *Server) createSubscriptionRecord(ctx context.Context, consumerID, sourceID uuid.UUID, title string, enabled bool, rawFilter json.RawMessage, instructions, updatedBy string) (store.SubscriptionRow, error) {
	normalizedTitle, err := store.NormalizeTitle(title)
	if err != nil {
		return store.SubscriptionRow{}, err
	}
	src, err := s.store.GetSource(ctx, sourceID)
	if err != nil {
		return store.SubscriptionRow{}, err
	}
	if err := validateSubscriptionFilterForSource(src, rawFilter); err != nil {
		return store.SubscriptionRow{}, err
	}
	return s.store.CreateSubscriptionWithTitle(ctx, consumerID, sourceID, normalizedTitle, enabled, rawFilter, instructions, updatedBy)
}

// patchSubscriptionRecord validates and applies a REST-style subscription patch atomically. Validation against
// the locked row happens inside the store transaction, so concurrent patches cannot overwrite each other.
func (s *Server) patchSubscriptionRecord(ctx context.Context, id uuid.UUID, title *string, enabled *bool, rawFilter json.RawMessage, upgradeScope bool, instructions *string, expectedRevision *int64, updatedBy string) (store.SubscriptionRow, error) {
	cur, err := s.store.GetSubscription(ctx, id)
	if err != nil {
		return store.SubscriptionRow{}, err
	}
	if rawFilter != nil {
		if err := filter.ValidateRaw(rawFilter); err != nil {
			return store.SubscriptionRow{}, invalidSubscriptionRequest(err.Error())
		}
	}
	if updatedBy == "" {
		updatedBy = "management"
	}
	src, err := s.store.GetSource(ctx, cur.SourceID)
	if err != nil {
		return store.SubscriptionRow{}, err
	}
	row, _, err := s.store.UpdateSubscription(ctx, id, func(locked store.SubscriptionRow) (store.SubscriptionRow, bool, error) {
		next := locked
		instructionsChanged := false
		if instructions != nil {
			if expectedRevision == nil {
				return locked, false, invalidSubscriptionRequest("instructions and expected_revision must be provided together")
			}
			changed, err := store.ApplyInstructions(&next, *instructions, *expectedRevision, updatedBy)
			if err != nil {
				return locked, false, err
			}
			instructionsChanged = changed
		}
		titleChanged := false
		if title != nil {
			changed, err := store.ApplyTitle(&next, *title)
			if err != nil {
				return locked, false, err
			}
			titleChanged = changed
		}
		if enabled != nil {
			next.Enabled = *enabled
		}
		if rawFilter != nil {
			next.Filter = rawFilter
		}
		if upgradeScope {
			next.ScopeMode = "current"
		}
		if isGitHubWebhookSource(src) && (rawFilter != nil || upgradeScope) {
			candidate := locked.Filter
			if rawFilter != nil {
				candidate = rawFilter
			}
			if err := filter.ValidateGitHubFilter(filter.Parse(candidate)); err != nil {
				return locked, false, invalidSubscriptionRequest(err.Error())
			}
		}
		otherRequested := titleChanged || enabled != nil || rawFilter != nil || upgradeScope
		if !instructionsChanged && !otherRequested {
			return locked, false, nil
		}
		return next, true, nil
	})
	return row, err
}

// CreateSubscription implements POST /api/v1/subscriptions.
func (s *Server) CreateSubscription(ctx context.Context, req gen.CreateSubscriptionRequestObject) (gen.CreateSubscriptionResponseObject, error) {
	if req.Body == nil {
		return createSubscription404(), nil
	}
	rawFilter, err := filterJSON(req.Body.Filter)
	if err != nil {
		return nil, err
	}
	enabled := true
	if req.Body.Enabled != nil {
		enabled = *req.Body.Enabled
	}
	instructions := ""
	if req.Body.Instructions != nil {
		instructions = string(*req.Body.Instructions)
	}
	row, err := s.createSubscriptionRecord(ctx, uuid.UUID(req.Body.ConsumerId), uuid.UUID(req.Body.SourceId), string(req.Body.Title), enabled, rawFilter, instructions, "management")
	if err != nil {
		var reqErr *subscriptionRequestError
		if errors.As(err, &reqErr) {
			return createSubscription400(reqErr.detail), nil
		}
		if errors.Is(err, store.ErrInvalid) {
			return createSubscription400(err.Error()), nil
		}
		status, p := s.problemFor(err)
		if status == 404 {
			return gen.CreateSubscription404ApplicationProblemPlusJSONResponse(p), nil
		}
		if status == 409 {
			return gen.CreateSubscription409ApplicationProblemPlusJSONResponse(p), nil
		}
		return nil, err
	}
	return gen.CreateSubscription201JSONResponse(subscriptionAPI(row)), nil
}

// ListSubscriptions implements GET /api/v1/subscriptions.
func (s *Server) ListSubscriptions(ctx context.Context, req gen.ListSubscriptionsRequestObject) (gen.ListSubscriptionsResponseObject, error) {
	limit := 50
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	cursor := ""
	if req.Params.Cursor != nil {
		cursor = *req.Params.Cursor
	}
	var consumerID, sourceID *uuid.UUID
	if req.Params.ConsumerId != nil {
		id := uuid.UUID(*req.Params.ConsumerId)
		consumerID = &id
	}
	if req.Params.SourceId != nil {
		id := uuid.UUID(*req.Params.SourceId)
		sourceID = &id
	}
	rows, next, err := s.store.ListSubscriptions(ctx, limit, cursor, consumerID, sourceID)
	if err != nil {
		return nil, err
	}
	out := gen.SubscriptionList{Items: make([]gen.Subscription, 0, len(rows)), NextCursor: next}
	for _, r := range rows {
		out.Items = append(out.Items, subscriptionAPI(r))
	}
	return gen.ListSubscriptions200JSONResponse(out), nil
}

// GetSubscription implements GET /api/v1/subscriptions/{id}.
func (s *Server) GetSubscription(ctx context.Context, req gen.GetSubscriptionRequestObject) (gen.GetSubscriptionResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		return subscription404(), nil
	}
	row, err := s.store.GetSubscription(ctx, id)
	if err != nil {
		if isNotFound(err) {
			return subscription404(), nil
		}
		return nil, err
	}
	return gen.GetSubscription200JSONResponse(subscriptionAPI(row)), nil
}

// PatchSubscription implements PATCH /api/v1/subscriptions/{id}.
func (s *Server) PatchSubscription(ctx context.Context, req gen.PatchSubscriptionRequestObject) (gen.PatchSubscriptionResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil || req.Body == nil {
		p := newProblem(404, "", "Not Found", "subscription not found")
		return gen.PatchSubscription404ApplicationProblemPlusJSONResponse(p), nil
	}
	var rawFilter json.RawMessage
	if req.Body.Filter != nil {
		rawFilter, err = filterJSON(req.Body.Filter)
		if err != nil {
			return nil, err
		}
	}
	upgrade := req.Body.UpgradeScope != nil && *req.Body.UpgradeScope
	var title *string
	if req.Body.Title != nil {
		normalized, err := store.NormalizeTitle(string(*req.Body.Title))
		if err != nil {
			return patchSubscription400(err.Error()), nil
		}
		title = &normalized
	}
	var instructions *string
	if req.Body.Instructions != nil {
		value := string(*req.Body.Instructions)
		instructions = &value
	}
	expectedRevision := req.Body.ExpectedRevision
	if (instructions == nil) != (expectedRevision == nil) {
		return patchSubscription400("instructions and expected_revision must be provided together"), nil
	}
	if expectedRevision != nil && *expectedRevision < 0 {
		return patchSubscription400("expected_revision must be a non-negative integer"), nil
	}
	if instructions != nil {
		if err := store.ValidateInstructions(*instructions); err != nil {
			return patchSubscription400(err.Error()), nil
		}
	}
	row, err := s.patchSubscriptionRecord(ctx, id, title, req.Body.Enabled, rawFilter, upgrade, instructions, expectedRevision, "management")
	if err != nil {
		var reqErr *subscriptionRequestError
		if errors.As(err, &reqErr) {
			return patchSubscription400(reqErr.detail), nil
		}
		if errors.Is(err, store.ErrInstructionsConflict) {
			_, p := s.problemFor(err)
			return gen.PatchSubscription409ApplicationProblemPlusJSONResponse(p), nil
		}
		if errors.Is(err, store.ErrInvalid) {
			return patchSubscription400(err.Error()), nil
		}
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "subscription not found")
			return gen.PatchSubscription404ApplicationProblemPlusJSONResponse(p), nil
		}
		return nil, err
	}
	return gen.PatchSubscription200JSONResponse(subscriptionAPI(row)), nil
}

// DeleteSubscription implements DELETE /api/v1/subscriptions/{id}.
func (s *Server) DeleteSubscription(ctx context.Context, req gen.DeleteSubscriptionRequestObject) (gen.DeleteSubscriptionResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "subscription not found")
		return gen.DeleteSubscription404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	if err := s.store.DeleteSubscription(ctx, id); err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "subscription not found")
			return gen.DeleteSubscription404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.DeleteSubscription204Response{}, nil
}

// ListEvents implements GET /api/v1/events.
func (s *Server) ListEvents(ctx context.Context, req gen.ListEventsRequestObject) (gen.ListEventsResponseObject, error) {
	limit := 50
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	cursor := ""
	if req.Params.Cursor != nil {
		cursor = *req.Params.Cursor
	}
	sourceID := ""
	if req.Params.SourceId != nil {
		sourceID = uuid.UUID(*req.Params.SourceId).String()
	}
	eventType := ""
	if req.Params.Type != nil {
		eventType = *req.Params.Type
	}
	rows, next, err := s.store.ListEvents(ctx, limit, cursor, sourceID, eventType)
	if err != nil {
		return nil, err
	}
	out := gen.EventList{Items: make([]gen.Event, 0, len(rows)), NextCursor: next}
	for _, r := range rows {
		out.Items = append(out.Items, eventAPI(r))
	}
	return gen.ListEvents200JSONResponse(out), nil
}

// GetEvent implements GET /api/v1/events/{id}.
func (s *Server) GetEvent(ctx context.Context, req gen.GetEventRequestObject) (gen.GetEventResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		p := newProblem(404, "", "Not Found", "event not found")
		return gen.GetEvent404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
	}
	row, err := s.store.GetEvent(ctx, id)
	if err != nil {
		if isNotFound(err) {
			p := newProblem(404, "", "Not Found", "event not found")
			return gen.GetEvent404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}, nil
		}
		return nil, err
	}
	return gen.GetEvent200JSONResponse(eventAPI(row)), nil
}
