package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/filter"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

// previewSampleLimit is the maximum number of source events sampled by a preview without event_id.
const previewSampleLimit = 50

// previewSubscriptionInput is the HTTP-independent input for POST /api/v1/subscriptions/preview.
type previewSubscriptionInput struct {
	SourceID       uuid.UUID
	Filter         json.RawMessage
	SubscriptionID *uuid.UUID
	UpgradeScope   bool
	EventID        *uuid.UUID
}

type previewSubscriptionItem struct {
	EventID uuid.UUID
	Type    string
	Matched bool
	Reasons []string
}

type previewSubscriptionResult struct {
	SampleSize   int
	MatchedCount int
	Items        []previewSubscriptionItem
}

// previewRequestError is a rejected preview request that maps directly to an HTTP problem response.
type previewRequestError struct {
	Status int
	Detail string
}

func (e *previewRequestError) Error() string { return e.Detail }

// PreviewSubscription implements POST /api/v1/subscriptions/preview.
func (s *Server) PreviewSubscription(ctx context.Context, req gen.PreviewSubscriptionRequestObject) (gen.PreviewSubscriptionResponseObject, error) {
	if req.Body == nil {
		return previewProblemResponse(http.StatusBadRequest, "Invalid request", "request body is required"), nil
	}
	rawFilter, err := filterJSON(&req.Body.Filter)
	if err != nil {
		return nil, err
	}
	in := previewSubscriptionInput{
		SourceID:     uuid.UUID(req.Body.SourceId),
		Filter:       rawFilter,
		UpgradeScope: req.Body.UpgradeScope != nil && *req.Body.UpgradeScope,
	}
	if req.Body.SubscriptionId != nil {
		id := uuid.UUID(*req.Body.SubscriptionId)
		in.SubscriptionID = &id
	}
	if req.Body.EventId != nil {
		id := uuid.UUID(*req.Body.EventId)
		in.EventID = &id
	}
	res, err := s.previewSubscription(ctx, in)
	if err != nil {
		var reqErr *previewRequestError
		if errors.As(err, &reqErr) {
			return previewProblemResponse(reqErr.Status, previewProblemTitle(reqErr.Status), reqErr.Detail), nil
		}
		return nil, err
	}
	items := make([]gen.SubscriptionPreviewItem, 0, len(res.Items))
	for _, it := range res.Items {
		reasons := append([]string{}, it.Reasons...)
		items = append(items, gen.SubscriptionPreviewItem{
			EventId: uid(it.EventID),
			Type:    it.Type,
			Matched: it.Matched,
			Reasons: reasons,
		})
	}
	return gen.PreviewSubscription200JSONResponse(gen.SubscriptionPreview{
		SampleSize:   res.SampleSize,
		MatchedCount: res.MatchedCount,
		Items:        items,
	}), nil
}

func previewProblemTitle(status int) string {
	switch status {
	case http.StatusBadRequest:
		return "Invalid request"
	case http.StatusForbidden:
		return "Forbidden"
	case http.StatusNotFound:
		return "Not Found"
	default:
		return "Request failed"
	}
}

func previewProblemResponse(status int, title, detail string) gen.PreviewSubscriptionResponseObject {
	p := newProblem(status, "", title, detail)
	switch status {
	case http.StatusBadRequest:
		return gen.PreviewSubscription400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
	case http.StatusUnauthorized:
		return gen.PreviewSubscription401ApplicationProblemPlusJSONResponse(p)
	case http.StatusForbidden:
		return gen.PreviewSubscription403ApplicationProblemPlusJSONResponse(p)
	default:
		return gen.PreviewSubscription404ApplicationProblemPlusJSONResponse(p)
	}
}

// previewSubscription evaluates a candidate GitHub webhook filter without side effects. It reuses the dispatch
// matcher (filter.EvaluateGitHubEvent) against the saved event summary and never reads raw event bodies.
func (s *Server) previewSubscription(ctx context.Context, in previewSubscriptionInput) (previewSubscriptionResult, error) {
	var empty previewSubscriptionResult
	principal, ok := principalFromCtx(ctx)
	if !ok || !(principal.Has("subscriptions:read") || principal.Has("subscriptions:write")) {
		return empty, &previewRequestError{Status: http.StatusForbidden, Detail: "a subscription management scope is required"}
	}

	src, err := s.store.GetSource(ctx, in.SourceID)
	if err != nil {
		if isNotFound(err) {
			return empty, &previewRequestError{Status: http.StatusNotFound, Detail: "source not found"}
		}
		return empty, err
	}
	if !isGitHubWebhookSource(src) {
		return empty, &previewRequestError{Status: http.StatusBadRequest, Detail: "preview requires a GitHub webhook source"}
	}

	rawFilter := in.Filter
	if len(rawFilter) == 0 {
		rawFilter = json.RawMessage(`{}`)
	}
	if err := filter.ValidateRaw(rawFilter); err != nil {
		return empty, &previewRequestError{Status: http.StatusBadRequest, Detail: err.Error()}
	}
	f := filter.Parse(rawFilter)
	if err := filter.ValidateGitHubTypes(f.Types); err != nil {
		return empty, &previewRequestError{Status: http.StatusBadRequest, Detail: err.Error()}
	}

	scopeMode := "current"
	if in.SubscriptionID != nil {
		sub, err := s.store.GetSubscription(ctx, *in.SubscriptionID)
		if err != nil {
			if isNotFound(err) {
				return empty, &previewRequestError{Status: http.StatusNotFound, Detail: "subscription not found"}
			}
			return empty, err
		}
		if sub.SourceID != in.SourceID {
			return empty, &previewRequestError{Status: http.StatusNotFound, Detail: "subscription not found"}
		}
		if sub.ScopeMode != "" {
			scopeMode = sub.ScopeMode
		}
	}
	if in.UpgradeScope {
		scopeMode = "current"
	}

	var events []store.EventRow
	if in.EventID != nil {
		ev, err := s.store.GetEvent(ctx, *in.EventID)
		if err != nil {
			if isNotFound(err) {
				return empty, &previewRequestError{Status: http.StatusNotFound, Detail: "event not found"}
			}
			return empty, err
		}
		if ev.SourceID != in.SourceID {
			return empty, &previewRequestError{Status: http.StatusNotFound, Detail: "event not found"}
		}
		events = []store.EventRow{ev}
	} else {
		events, _, err = s.store.ListEvents(ctx, previewSampleLimit, "", in.SourceID.String(), "")
		if err != nil {
			return empty, err
		}
	}

	out := previewSubscriptionResult{Items: make([]previewSubscriptionItem, 0, len(events))}
	for _, ev := range events {
		actor, _ := ev.Payload["actor"].(string)
		draft, _ := ev.Payload["draft"].(bool)
		decision := f.EvaluateGitHubEvent(scopeMode, ev.Type, actor, draft, ev.Payload)
		reasons := decision.Reasons
		if reasons == nil {
			reasons = []string{}
		}
		if decision.Matched {
			out.MatchedCount++
		}
		out.Items = append(out.Items, previewSubscriptionItem{
			EventID: ev.ID,
			Type:    ev.Type,
			Matched: decision.Matched,
			Reasons: reasons,
		})
	}
	out.SampleSize = len(out.Items)
	return out, nil
}
