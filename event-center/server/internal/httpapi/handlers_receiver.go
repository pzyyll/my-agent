package httpapi

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

const receiverUnauthorizedDetail = "receiver credential is invalid or revoked"

// rxProblem builds the Problem body wrapped by the generated typed error responses of receiver operations.
func rxProblem(status int, typ, title, detail string) gen.Problem {
	return newProblem(status, typ, title, detail)
}

func rxUnauthorized() gen.Problem {
	return rxProblem(401, "unauthorized", "Unauthorized", receiverUnauthorizedDetail)
}

// receiverPrincipalFrom reads the binding attached by the receiver auth middleware. auth.ReceiverFrom is the primary
// carrier; the gin context key is a fallback for middleware that only calls c.Set.
func receiverPrincipalFrom(ctx context.Context) (auth.ReceiverPrincipal, bool) {
	if p, ok := auth.ReceiverFrom(ctx); ok && p.ConnectionID != uuid.Nil && p.ConsumerID != uuid.Nil {
		return p, true
	}
	if g, ok := ctx.(interface{ Get(any) (any, bool) }); ok {
		if v, ok := g.Get("receiver"); ok {
			if p, ok := v.(auth.ReceiverPrincipal); ok && p.ConnectionID != uuid.Nil && p.ConsumerID != uuid.Nil {
				return p, true
			}
		}
	}
	return auth.ReceiverPrincipal{}, false
}

// recheckReceiver validates the connection and consumer state for one request. A false active result maps to 401;
// other errors are internal failures.
func (s *Server) recheckReceiver(ctx context.Context, p auth.ReceiverPrincipal) (store.ReceiverIdentity, bool, error) {
	id, err := s.store.ActiveReceiverConnection(ctx, p.ConnectionID)
	if err == nil {
		return id, true, nil
	}
	if errors.Is(err, store.ErrUnauthorized) {
		return store.ReceiverIdentity{}, false, nil
	}
	return store.ReceiverIdentity{}, false, err
}

// receiverDeliveryAPI maps a delivery to the safe receiver summary. Lease tokens and last_error are never copied.
func receiverDeliveryAPI(d store.DeliveryRow) gen.ReceiverDelivery {
	return gen.ReceiverDelivery{
		Id: uid(d.ID), SubscriptionId: uid(d.SubscriptionID), ConsumerId: uid(d.ConsumerID), EventId: uid(d.EventID),
		Status: gen.ReceiverDeliveryStatus(d.Status), AttemptCount: d.AttemptCount, MaxAttempts: d.MaxAttempts,
		NextAttemptAt: d.NextAttemptAt, LeaseExpiresAt: d.LeaseExpiresAt, AckedAt: d.AckedAt,
		CreatedAt: d.CreatedAt, UpdatedAt: d.UpdatedAt,
	}
}

// claimedItemsAPI maps claimed deliveries to the shared ClaimResponse items.
func claimedItemsAPI(claimed []store.Claimed) []gen.ClaimedDelivery {
	items := make([]gen.ClaimedDelivery, 0, len(claimed))
	for _, c := range claimed {
		var exp time.Time
		if c.Delivery.LeaseExpiresAt != nil {
			exp = *c.Delivery.LeaseExpiresAt
		}
		token := ""
		if c.Delivery.LeaseToken != nil {
			token = *c.Delivery.LeaseToken
		}
		subscriptionID := uid(c.Delivery.SubscriptionID)
		instructions := gen.SubscriptionInstructions(c.Instructions)
		revision := c.InstructionsRevision
		items = append(items, gen.ClaimedDelivery{
			DeliveryId: uid(c.Delivery.ID), LeaseToken: token, LeaseExpiresAt: exp, Event: eventAPI(c.Event),
			SubscriptionId: &subscriptionID, Instructions: &instructions, InstructionsRevision: &revision,
		})
	}
	return items
}

// GetReceiver implements GET /api/v1/receiver.
func (s *Server) GetReceiver(ctx context.Context, _ gen.GetReceiverRequestObject) (gen.GetReceiverResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.GetReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.GetReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	return gen.GetReceiver200JSONResponse(gen.Receiver{
		ConnectionId: uid(id.ConnectionID),
		ConsumerId:   uid(id.ConsumerID),
		Name:         id.ConsumerName,
		Status:       gen.ReceiverStatusActive,
	}), nil
}

// ListReceiverSubscriptions implements GET /api/v1/receiver/subscriptions.
func (s *Server) ListReceiverSubscriptions(ctx context.Context, req gen.ListReceiverSubscriptionsRequestObject) (gen.ListReceiverSubscriptionsResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.ListReceiverSubscriptions401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.ListReceiverSubscriptions401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	limit := 50
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	cursor := ""
	if req.Params.Cursor != nil {
		cursor = *req.Params.Cursor
	}
	rows, next, err := s.store.ListReceiverSubscriptions(ctx, id.ConsumerID, limit, cursor)
	if err != nil {
		if errors.Is(err, store.ErrInvalid) {
			return gen.ListReceiverSubscriptions400ApplicationProblemPlusJSONResponse{
				ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(rxProblem(400, "bad_request", "Bad Request", "invalid cursor")),
			}, nil
		}
		return nil, err
	}
	out := gen.SubscriptionList{Items: make([]gen.Subscription, 0, len(rows)), NextCursor: next}
	for _, r := range rows {
		out.Items = append(out.Items, subscriptionAPI(r))
	}
	return gen.ListReceiverSubscriptions200JSONResponse(out), nil
}

// GetReceiverSubscription implements GET /api/v1/receiver/subscriptions/{id}.
func (s *Server) GetReceiverSubscription(ctx context.Context, req gen.GetReceiverSubscriptionRequestObject) (gen.GetReceiverSubscriptionResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.GetReceiverSubscription401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.GetReceiverSubscription401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	subID, err := pathID(req.Id)
	if err != nil {
		return gen.GetReceiverSubscription404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "subscription not found")), nil
	}
	row, err := s.store.GetReceiverSubscription(ctx, id.ConsumerID, subID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return gen.GetReceiverSubscription404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "subscription not found")), nil
		}
		return nil, err
	}
	return gen.GetReceiverSubscription200JSONResponse(subscriptionAPI(row)), nil
}

// PatchReceiverSubscription implements PATCH /api/v1/receiver/subscriptions/{id}. The body must be exactly
// {enabled} or {instructions, expected_revision}; mixed, partial or extra fields are rejected. Ownership is enforced
// by the scoped store update, which never writes filter, scope_mode, source_id or consumer_id through this path.
func (s *Server) PatchReceiverSubscription(ctx context.Context, req gen.PatchReceiverSubscriptionRequestObject) (gen.PatchReceiverSubscriptionResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.PatchReceiverSubscription401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.PatchReceiverSubscription401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	badRequest := func() gen.PatchReceiverSubscriptionResponseObject {
		return gen.PatchReceiverSubscription400ApplicationProblemPlusJSONResponse{
			ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(rxProblem(400, "invalid_request", "Invalid Request", "invalid request")),
		}
	}
	if req.Body == nil {
		return badRequest(), nil
	}
	hasEnabled := req.Body.Enabled != nil
	hasInstructions := req.Body.Instructions != nil
	hasExpected := req.Body.ExpectedRevision != nil
	if hasEnabled && (hasInstructions || hasExpected) {
		return badRequest(), nil
	}
	if !hasEnabled && (!hasInstructions || !hasExpected) {
		return badRequest(), nil
	}
	var instructions string
	var expected int64
	if hasInstructions {
		instructions = string(*req.Body.Instructions)
		if err := store.ValidateInstructions(instructions); err != nil {
			return badRequest(), nil
		}
		expected = *req.Body.ExpectedRevision
		if expected < 0 {
			return badRequest(), nil
		}
	}
	subID, err := pathID(req.Id)
	if err != nil {
		return gen.PatchReceiverSubscription404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "subscription not found")), nil
	}
	var row store.SubscriptionRow
	if hasEnabled {
		row, err = s.store.PatchReceiverSubscriptionEnabled(ctx, id.ConsumerID, subID, *req.Body.Enabled)
	} else {
		row, err = s.store.PatchReceiverSubscriptionInstructions(ctx, id.ConsumerID, subID, instructions, expected)
	}
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return gen.PatchReceiverSubscription404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "subscription not found")), nil
		}
		if errors.Is(err, store.ErrInstructionsConflict) {
			return gen.PatchReceiverSubscription409ApplicationProblemPlusJSONResponse(rxProblem(409, "instructions_conflict", "Instructions conflict", "instructions revision is not current")), nil
		}
		if errors.Is(err, store.ErrInvalid) {
			return badRequest(), nil
		}
		return nil, err
	}
	return gen.PatchReceiverSubscription200JSONResponse(subscriptionAPI(row)), nil
}

// DeleteReceiverSubscription implements DELETE /api/v1/receiver/subscriptions/{id}.
func (s *Server) DeleteReceiverSubscription(ctx context.Context, req gen.DeleteReceiverSubscriptionRequestObject) (gen.DeleteReceiverSubscriptionResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.DeleteReceiverSubscription401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.DeleteReceiverSubscription401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	subID, err := pathID(req.Id)
	if err != nil {
		return gen.DeleteReceiverSubscription404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "subscription not found")), nil
	}
	if err := s.store.DeleteReceiverSubscription(ctx, id.ConsumerID, subID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return gen.DeleteReceiverSubscription404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "subscription not found")), nil
		}
		return nil, err
	}
	return gen.DeleteReceiverSubscription204Response{}, nil
}

// GetReceiverSource implements GET /api/v1/receiver/sources/{id}.
func (s *Server) GetReceiverSource(ctx context.Context, req gen.GetReceiverSourceRequestObject) (gen.GetReceiverSourceResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.GetReceiverSource401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.GetReceiverSource401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	sourceID, err := pathID(req.Id)
	if err != nil {
		return gen.GetReceiverSource404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "source not found")), nil
	}
	row, err := s.store.GetReceiverSource(ctx, id.ConsumerID, sourceID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return gen.GetReceiverSource404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "source not found")), nil
		}
		return nil, err
	}
	summary := gen.ReceiverSourceSummary{
		Id:       uid(row.ID),
		Name:     row.Name,
		Kind:     gen.ReceiverSourceSummaryKind(row.Kind),
		Provider: gen.ReceiverSourceSummaryProvider(row.Provider),
		Status:   gen.ReceiverSourceSummaryStatus(row.Status),
	}
	if row.ExternalID != "" {
		ext := row.ExternalID
		summary.ExternalId = &ext
	}
	return gen.GetReceiverSource200JSONResponse(gen.ReceiverSourceResponse{Source: summary}), nil
}

// ListReceiverDeliveries implements GET /api/v1/receiver/deliveries.
func (s *Server) ListReceiverDeliveries(ctx context.Context, req gen.ListReceiverDeliveriesRequestObject) (gen.ListReceiverDeliveriesResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.ListReceiverDeliveries401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.ListReceiverDeliveries401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	limit := 50
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	cursor := ""
	if req.Params.Cursor != nil {
		cursor = *req.Params.Cursor
	}
	status := ""
	if req.Params.Status != nil {
		status = string(*req.Params.Status)
	}
	filter := store.ReceiverDeliveryFilter{
		SubscriptionID: uuid.UUID(req.Params.SubscriptionId),
		Limit:          limit,
		Cursor:         cursor,
		Status:         status,
	}
	if req.Params.EventId != nil {
		eventID := uuid.UUID(*req.Params.EventId)
		filter.EventID = &eventID
	}
	rows, next, err := s.store.ListReceiverDeliveries(ctx, id.ConsumerID, filter)
	if err != nil {
		if errors.Is(err, store.ErrInvalid) {
			return gen.ListReceiverDeliveries400ApplicationProblemPlusJSONResponse{
				ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(rxProblem(400, "bad_request", "Bad Request", "invalid cursor")),
			}, nil
		}
		if errors.Is(err, store.ErrNotFound) {
			return gen.ListReceiverDeliveries404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "subscription not found")), nil
		}
		return nil, err
	}
	out := gen.ReceiverDeliveryList{Items: make([]gen.ReceiverDelivery, 0, len(rows)), NextCursor: next}
	for _, r := range rows {
		out.Items = append(out.Items, receiverDeliveryAPI(r))
	}
	return gen.ListReceiverDeliveries200JSONResponse(out), nil
}

// GetReceiverEvent implements GET /api/v1/receiver/events/{id}.
func (s *Server) GetReceiverEvent(ctx context.Context, req gen.GetReceiverEventRequestObject) (gen.GetReceiverEventResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.GetReceiverEvent401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.GetReceiverEvent401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	eventID, err := pathID(req.Id)
	if err != nil {
		return gen.GetReceiverEvent404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "event not found")), nil
	}
	row, err := s.store.GetReceiverEvent(ctx, id.ConsumerID, eventID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return gen.GetReceiverEvent404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "event not found")), nil
		}
		return nil, err
	}
	out := gen.ReceiverEventSummary{Id: uid(row.ID), Type: row.Type, OccurredAt: row.OccurredAt, ReceivedAt: row.ReceivedAt}
	if row.Subject != "" {
		subject := row.Subject
		out.Subject = &subject
	}
	return gen.GetReceiverEvent200JSONResponse(out), nil
}

// StreamReceiver implements GET /api/v1/receiver/stream.
func (s *Server) StreamReceiver(ctx context.Context, _ gen.StreamReceiverRequestObject) (gen.StreamReceiverResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.StreamReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.StreamReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	if s.hub == nil {
		return gen.StreamReceiver503ApplicationProblemPlusJSONResponse(rxProblem(503, "service_unavailable", "Service Unavailable", ErrStreamUnavailable.Error())), nil
	}
	sub, err := s.hub.Subscribe(id.ConsumerID)
	if err != nil {
		if errors.Is(err, ErrStreamLimit) {
			return gen.StreamReceiver429ApplicationProblemPlusJSONResponse(rxProblem(429, "too_many_streams", "Too Many Requests", err.Error())), nil
		}
		return gen.StreamReceiver503ApplicationProblemPlusJSONResponse(rxProblem(503, "service_unavailable", "Service Unavailable", ErrStreamUnavailable.Error())), nil
	}
	return receiverSSEStreamResponse{
		ctx:          requestContextFrom(ctx),
		connectionID: id.ConnectionID,
		sub:          sub,
		check: func(checkCtx context.Context, connectionID uuid.UUID) error {
			_, err := s.store.ActiveReceiverConnection(checkCtx, connectionID)
			return err
		},
		touch: s.touchConsumer,
	}, nil
}

// ClaimReceiver implements POST /api/v1/receiver/claim with HTTPS long polling. Each poll round re-checks the
// connection, and revocation ends an in-flight long poll with 401 instead of waiting for the deadline.
func (s *Server) ClaimReceiver(ctx context.Context, req gen.ClaimReceiverRequestObject) (gen.ClaimReceiverResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.ClaimReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	limit := s.cfg.ClaimDefaultLimit
	wait := s.cfg.ClaimDefaultWait
	if req.Body != nil {
		if req.Body.Limit != nil {
			limit = *req.Body.Limit
		}
		if req.Body.WaitSeconds != nil {
			wait = time.Duration(*req.Body.WaitSeconds) * time.Second
		}
	}
	if limit < 1 || limit > s.cfg.ClaimMaxLimit {
		limit = s.cfg.ClaimDefaultLimit
	}
	if wait > s.cfg.ClaimMaxWait {
		wait = s.cfg.ClaimMaxWait
	}
	if wait < 0 {
		wait = 0
	}
	deadline := time.Now().Add(wait)
	var touchedAt time.Time
	for {
		id, active, err := s.recheckReceiver(ctx, p)
		if err != nil {
			return nil, err
		}
		if !active {
			return gen.ClaimReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
		}
		if time.Since(touchedAt) >= presenceInterval {
			s.touchConsumer(ctx, id.ConsumerID)
			touchedAt = time.Now()
		}
		claimed, err := s.store.ClaimReceiverDeliveries(ctx, id.ConnectionID, limit, s.cfg.LeaseTTL)
		if err != nil {
			if errors.Is(err, store.ErrUnauthorized) {
				return gen.ClaimReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
			}
			return nil, err
		}
		if len(claimed) > 0 {
			if s.hub != nil {
				s.hub.ClearContention(id.ConsumerID)
			}
		} else if wait == 0 {
			due, derr := s.store.HasDueDelivery(ctx, id.ConsumerID)
			if derr != nil {
				return nil, derr
			}
			if due {
				// Broadcast over PostgreSQL so the instance holding the consumer's SSE stream schedules the bounded retry.
				if nerr := s.store.NotifyDeliveryContention(ctx, id.ConsumerID); nerr != nil {
					return nil, nerr
				}
			} else if s.hub != nil {
				s.hub.ClearContention(id.ConsumerID)
			}
		}
		if len(claimed) > 0 || !time.Now().Before(deadline) {
			return gen.ClaimReceiver200JSONResponse(gen.ClaimResponse{Items: claimedItemsAPI(claimed)}), nil
		}
		// Sleep briefly without holding any database transaction or connection.
		timer := time.NewTimer(150 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return gen.ClaimReceiver200JSONResponse(gen.ClaimResponse{Items: []gen.ClaimedDelivery{}}), nil
		case <-timer.C:
		}
	}
}

// AckReceiver implements POST /api/v1/receiver/deliveries/{id}/ack. The consumer comes only from the binding;
// a delivery owned by another consumer behaves like a missing delivery.
func (s *Server) AckReceiver(ctx context.Context, req gen.AckReceiverRequestObject) (gen.AckReceiverResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.AckReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.AckReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	deliveryID, err := pathID(req.Id)
	if err != nil {
		return gen.AckReceiver404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "delivery not found")), nil
	}
	if req.Body == nil || strings.TrimSpace(req.Body.LeaseToken) == "" {
		return gen.AckReceiver400ApplicationProblemPlusJSONResponse{
			ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(rxProblem(400, "bad_request", "Bad Request", "lease_token is required")),
		}, nil
	}
	row, err := s.store.AckDelivery(ctx, deliveryID, id.ConsumerID, req.Body.LeaseToken)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return gen.AckReceiver404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "delivery not found")), nil
		}
		if errors.Is(err, store.ErrLeaseConflict) {
			return gen.AckReceiver409ApplicationProblemPlusJSONResponse(rxProblem(409, "lease_conflict", "Lease conflict", "lease token is not current or has expired")), nil
		}
		return nil, err
	}
	return gen.AckReceiver200JSONResponse(receiverDeliveryAPI(row)), nil
}

// NackReceiver implements POST /api/v1/receiver/deliveries/{id}/nack.
func (s *Server) NackReceiver(ctx context.Context, req gen.NackReceiverRequestObject) (gen.NackReceiverResponseObject, error) {
	p, ok := receiverPrincipalFrom(ctx)
	if !ok {
		return gen.NackReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	id, active, err := s.recheckReceiver(ctx, p)
	if err != nil {
		return nil, err
	}
	if !active {
		return gen.NackReceiver401ApplicationProblemPlusJSONResponse(rxUnauthorized()), nil
	}
	deliveryID, err := pathID(req.Id)
	if err != nil {
		return gen.NackReceiver404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "delivery not found")), nil
	}
	if req.Body == nil || strings.TrimSpace(req.Body.LeaseToken) == "" {
		return gen.NackReceiver400ApplicationProblemPlusJSONResponse{
			ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(rxProblem(400, "bad_request", "Bad Request", "lease_token is required")),
		}, nil
	}
	errText := ""
	if req.Body.Error != nil {
		errText = *req.Body.Error
	}
	row, err := s.store.NackDelivery(ctx, deliveryID, id.ConsumerID, req.Body.LeaseToken, errText, s.backoff)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return gen.NackReceiver404ApplicationProblemPlusJSONResponse(rxProblem(404, "", "Not Found", "delivery not found")), nil
		}
		if errors.Is(err, store.ErrLeaseConflict) {
			return gen.NackReceiver409ApplicationProblemPlusJSONResponse(rxProblem(409, "lease_conflict", "Lease conflict", "lease token is not current or has expired")), nil
		}
		return nil, err
	}
	return gen.NackReceiver200JSONResponse(receiverDeliveryAPI(row)), nil
}
