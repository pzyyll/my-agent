package httpapi

import (
	"context"
	"errors"
	"math"
	"math/rand/v2"
	"time"

	"github.com/google/uuid"

	"github.com/czllo/event-center/server/internal/auth"
	gen "github.com/czllo/event-center/server/internal/httpapi/generated"
	"github.com/czllo/event-center/server/internal/store"
)

func ack404() gen.AckDeliveryResponseObject {
	p := newProblem(404, "", "Not Found", "delivery not found")
	return gen.AckDelivery404ApplicationProblemPlusJSONResponse(p)
}

func ack400(detail string) gen.AckDeliveryResponseObject {
	p := newProblem(400, "bad_request", "Bad Request", detail)
	return gen.AckDelivery400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

func ack409(detail string) gen.AckDeliveryResponseObject {
	p := newProblem(409, "lease_conflict", "Lease conflict", detail)
	return gen.AckDelivery409ApplicationProblemPlusJSONResponse(p)
}

func nack404() gen.NackDeliveryResponseObject {
	p := newProblem(404, "", "Not Found", "delivery not found")
	return gen.NackDelivery404ApplicationProblemPlusJSONResponse(p)
}

func nack400(detail string) gen.NackDeliveryResponseObject {
	p := newProblem(400, "bad_request", "Bad Request", detail)
	return gen.NackDelivery400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

func nack409(detail string) gen.NackDeliveryResponseObject {
	p := newProblem(409, "lease_conflict", "Lease conflict", detail)
	return gen.NackDelivery409ApplicationProblemPlusJSONResponse(p)
}

func replay404() gen.ReplayDeliveryResponseObject {
	p := newProblem(404, "", "Not Found", "delivery not found")
	return gen.ReplayDelivery404ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(p)}
}

func replay409(detail string) gen.ReplayDeliveryResponseObject {
	p := newProblem(409, "conflict", "Conflict", detail)
	return gen.ReplayDelivery409ApplicationProblemPlusJSONResponse(p)
}

// ListDeliveries implements GET /api/v1/deliveries.
func (s *Server) ListDeliveries(ctx context.Context, req gen.ListDeliveriesRequestObject) (gen.ListDeliveriesResponseObject, error) {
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
	sub := ""
	if req.Params.SubscriptionId != nil {
		sub = uuid.UUID(*req.Params.SubscriptionId).String()
	}
	eventID := ""
	if req.Params.EventId != nil {
		eventID = uuid.UUID(*req.Params.EventId).String()
	}
	rows, next, err := s.store.ListDeliveries(ctx, limit, cursor, status, sub, eventID)
	if err != nil {
		return nil, err
	}
	out := gen.DeliveryList{Items: make([]gen.Delivery, 0, len(rows)), NextCursor: next}
	for _, r := range rows {
		out.Items = append(out.Items, deliveryAPI(r))
	}
	return gen.ListDeliveries200JSONResponse(out), nil
}

func (s *Server) checkConsumer(ctx context.Context, consumerID uuid.UUID) *gen.Problem {
	if consumerID == uuid.Nil {
		p := newProblem(400, "bad_request", "Bad Request", "consumer_id is required")
		return &p
	}
	consumer, err := s.store.GetConsumer(ctx, consumerID)
	if err != nil || consumer.Status != "active" {
		p := newProblem(403, "forbidden", "Forbidden", "consumer is disabled or missing")
		return &p
	}
	return nil
}

// ClaimDeliveries implements POST /api/v1/deliveries/claim with HTTPS long polling.
func (s *Server) ClaimDeliveries(ctx context.Context, req gen.ClaimDeliveriesRequestObject) (gen.ClaimDeliveriesResponseObject, error) {
	var consumerID uuid.UUID
	if req.Body != nil {
		consumerID = uuid.UUID(req.Body.ConsumerId)
	}
	if errProb := s.checkConsumer(ctx, consumerID); errProb != nil {
		if errProb.Status == 400 {
			return gen.ClaimDeliveries400ApplicationProblemPlusJSONResponse{ProblemApplicationProblemPlusJSONResponse: gen.ProblemApplicationProblemPlusJSONResponse(*errProb)}, nil
		}
		return gen.ClaimDeliveries403ApplicationProblemPlusJSONResponse(*errProb), nil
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
	for {
		claimed, err := s.store.ClaimDeliveries(ctx, consumerID, limit, s.cfg.LeaseTTL)
		if err != nil {
			return nil, err
		}
		if len(claimed) > 0 {
			if s.hub != nil {
				s.hub.ClearContention(consumerID)
			}
		} else if wait == 0 {
			due, derr := s.store.HasDueDelivery(ctx, consumerID)
			if derr != nil {
				return nil, derr
			}
			if due {
				// Broadcast over PostgreSQL so the instance holding the consumer's SSE stream schedules the bounded retry.
				if nerr := s.store.NotifyDeliveryContention(ctx, consumerID); nerr != nil {
					return nil, nerr
				}
			} else if s.hub != nil {
				s.hub.ClearContention(consumerID)
			}
		}
		if len(claimed) > 0 || !time.Now().Before(deadline) {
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
				items = append(items, gen.ClaimedDelivery{DeliveryId: uid(c.Delivery.ID), LeaseToken: token, LeaseExpiresAt: exp, Event: eventAPI(c.Event)})
			}
			return gen.ClaimDeliveries200JSONResponse(gen.ClaimResponse{Items: items}), nil
		}
		// Sleep briefly without holding any database transaction or connection.
		timer := time.NewTimer(150 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return gen.ClaimDeliveries200JSONResponse(gen.ClaimResponse{Items: []gen.ClaimedDelivery{}}), nil
		case <-timer.C:
		}
	}
}

// AckDelivery implements POST /api/v1/deliveries/{id}/ack.
func (s *Server) AckDelivery(ctx context.Context, req gen.AckDeliveryRequestObject) (gen.AckDeliveryResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		return ack404(), nil
	}
	if req.Body == nil || uuid.UUID(req.Body.ConsumerId) == uuid.Nil {
		return ack400("consumer_id is required"), nil
	}
	row, err := s.store.AckDelivery(ctx, id, uuid.UUID(req.Body.ConsumerId), req.Body.LeaseToken)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return ack404(), nil
		}
		if errors.Is(err, store.ErrLeaseConflict) {
			return ack409(err.Error()), nil
		}
		return nil, err
	}
	return gen.AckDelivery200JSONResponse(deliveryAPI(row)), nil
}

// NackDelivery implements POST /api/v1/deliveries/{id}/nack.
func (s *Server) NackDelivery(ctx context.Context, req gen.NackDeliveryRequestObject) (gen.NackDeliveryResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		return nack404(), nil
	}
	if req.Body == nil || uuid.UUID(req.Body.ConsumerId) == uuid.Nil {
		return nack400("consumer_id is required"), nil
	}
	errText := ""
	if req.Body.Error != nil {
		errText = *req.Body.Error
	}
	row, err := s.store.NackDelivery(ctx, id, uuid.UUID(req.Body.ConsumerId), req.Body.LeaseToken, errText, s.backoff)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nack404(), nil
		}
		if errors.Is(err, store.ErrLeaseConflict) {
			return nack409(err.Error()), nil
		}
		return nil, err
	}
	return gen.NackDelivery200JSONResponse(deliveryAPI(row)), nil
}

// ReplayDelivery implements POST /api/v1/deliveries/{id}/replay.
func (s *Server) ReplayDelivery(ctx context.Context, req gen.ReplayDeliveryRequestObject) (gen.ReplayDeliveryResponseObject, error) {
	id, err := pathID(req.Id)
	if err != nil {
		return replay404(), nil
	}
	row, err := s.store.ReplayDelivery(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return replay404(), nil
		}
		if errors.Is(err, store.ErrConflict) {
			return replay409(err.Error()), nil
		}
		return nil, err
	}
	return gen.ReplayDelivery200JSONResponse(deliveryAPI(row)), nil
}

// backoff computes exponential backoff with jitter capped by RetryMax.
func (s *Server) backoff(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	base := float64(s.cfg.RetryBase)
	delay := base * math.Pow(2, float64(attempt-1))
	if max := float64(s.cfg.RetryMax); delay > max {
		delay = max
	}
	jitter := 0.8 + rand.Float64()*0.4
	d := time.Duration(delay * jitter)
	if d > s.cfg.RetryMax {
		d = s.cfg.RetryMax
	}
	return d
}

func principalFromCtx(ctx context.Context) (auth.Principal, bool) {
	if g, ok := ctx.(interface{ Get(any) (any, bool) }); ok {
		if v, ok := g.Get("principal"); ok {
			if p, ok := v.(auth.Principal); ok {
				return p, true
			}
		}
	}
	return auth.PrincipalFrom(ctx)
}
